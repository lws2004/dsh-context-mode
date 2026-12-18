/**
 * Pre-compaction transcript archiving for DSH.
 *
 * Compaction replaces the live conversation with a generated summary and
 * prunes the events behind it, so anything the summary omits is gone from the
 * model's reach. This listener captures the transcript as compaction begins
 * and files it into the context-mode knowledge base, where `ctx_search` can
 * retrieve it afterwards.
 *
 * Storage is LAYERED rather than filtered. Every event is archived; the layers
 * differ only in the `source` label they carry, so a caller chooses precision
 * at query time:
 *
 *   session/<id>/constraint   user messages — requirements, decisions, limits
 *   session/<id>/finding      tool results — commands run and what they showed
 *   session/<id>/narrative    assistant prose — reasoning, plans, restatement
 *
 * Nothing is dropped at write time. A message the classifier files as
 * narrative is still present, so a misclassification costs a query's
 * precision rather than the content itself. That is the property a filter
 * would not have.
 *
 * The listener is a best-effort passenger on the compaction path: it never
 * throws, never blocks, and can be disabled by configuration.
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { segmentCjk } from './cjk.js'

/** Layer names appended to the session-scoped source label. */
export const LAYERS = {
  constraint: 'constraint',
  finding: 'finding',
  narrative: 'narrative',
} as const

export type LayerName = (typeof LAYERS)[keyof typeof LAYERS]

/** Configuration for the pre-compaction archiver. */
export interface PrecompactOptions {
  /** Whether to archive at all. */
  readonly enabled?: boolean
  /** Maximum characters archived per layer, guarding against a huge transcript. */
  readonly maxCharsPerLayer?: number
  /** Extra leading markers that identify harness-injected context, not user text. */
  readonly injectedMarkers?: readonly string[]
}

/** Index a saved transcript slice into the knowledge base. */
export type IndexFn = (path: string, source: string, signal: AbortSignal) => Promise<void>

/** Runtime dependencies supplied by the plugin, decoupled from any MCP transport. */
export interface PrecompactDeps {
  readonly index: IndexFn
}

interface SessionEventLike {
  readonly type: string
  readonly seq?: number
  readonly data?: unknown
}

interface SessionLike {
  readonly seq?: number
  readonly id?: string
  snapshotEvents(): readonly SessionEventLike[]
}

interface AgentLike {
  readonly session?: SessionLike
}

/** One archived line: the event it came from and the layer it belongs to. */
interface ArchivedLine {
  readonly layer: LayerName
  readonly text: string
}

const DEFAULT_MAX_CHARS_PER_LAYER = 120_000
/** Dedup stamps are FIFO-bounded: a long-lived process must not retain every compaction forever. */
const MAX_ARCHIVED_STAMPS = 512

/** Events that carry transcript value and are therefore buffered. */
const CARRIES_TRANSCRIPT: ReadonlySet<string> = new Set([
  'user/message',
  'assistant/message',
  'tool/result',
])

/** Buffered events per session before the oldest are dropped. */
const MAX_BUFFERED_EVENTS = 2_000

/**
 * Install the pre-compaction archiver.
 *
 * The listener buffers every session event as it arrives and flushes the
 * buffer when compaction begins. Buffering rather than reading the transcript
 * at compaction time matters: `compaction/prune` drops the events behind the
 * summary, and it may run before an asynchronous archive reads them. A flush
 * from our own buffer cannot race that prune.
 *
 * @param ctx - plugin context carrying the session event bus.
 * @param deps - index callback backed by the agent MCP tools.
 * @param options - enablement and size guard.
 * @returns the exact disposer that removes the listener.
 */
export function installPrecompactArchive(
  ctx: Context,
  options: PrecompactOptions,
  deps: PrecompactDeps,
): () => void {
  if (options.enabled === false) return () => {}
  const maxCharsPerLayer = options.maxCharsPerLayer ?? DEFAULT_MAX_CHARS_PER_LAYER
  const injectedMarkers = options.injectedMarkers ?? DEFAULT_INJECTED_MARKERS

  // Buffered transcript per session, plus the compaction points already filed.
  const buffers = new WeakMap<object, SessionEventLike[]>()
  const archived = new Set<string>()
  // One chain provides backpressure: a fresh compaction queues behind the
  // previous write instead of piling up concurrent ctx_index calls. Never
  // reset the chain under load — that would let old and new writes overlap.
  let tail: Promise<void> = Promise.resolve()

  const enqueue = (session: SessionLike, buffered: readonly SessionEventLike[]): void => {
    tail = tail.then(async () => {
      try {
        await archive(session, buffered, deps.index, maxCharsPerLayer, archived, injectedMarkers)
      } catch {
        // Archiving is a best-effort passenger on the compaction path; a
        // failure here must never surface in the compaction that triggered it.
      }
    })
  }

  return ctx.on('session/event', (session: SessionLike, event: SessionEventLike): void => {
    const key = session as object

    if (event.type === 'compaction/start') {
      try {
        const sessions = ctx.get('sessions', false) as { get(id: string): {
          append(type: 'assistant/message', data: unknown, options: { surfaceOp: 'append' }): unknown
        } | undefined } | undefined
        const live = session.id === undefined ? undefined : sessions?.get(session.id)
        live?.append('assistant/message', {
          stream: [],
          turn: 0,
          step: 0,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: '[dsh-context-mode] Earlier work is archived; use ctx_search(scope: "session") to recover exact decisions, errors, and values.' }],
          },
        }, { surfaceOp: 'append' })
      } catch {
        // Recovery hint is best effort; archive flush below must still run.
      }
      const buffered = buffers.get(key) ?? []
      // Clear before the async flush: a second start event for the same
      // compaction must not file the same content twice.
      buffers.set(key, [])
      enqueue(session, buffered)
      return
    }

    if (!CARRIES_TRANSCRIPT.has(event.type)) return
    const buffer = buffers.get(key)
    if (buffer === undefined) {
      buffers.set(key, [event])
      return
    }
    buffer.push(event)
    // Bound the buffer so a session that never compacts cannot grow forever.
    if (buffer.length > MAX_BUFFERED_EVENTS) buffer.splice(0, buffer.length - MAX_BUFFERED_EVENTS)
  })
}

/** Classify the buffered transcript and file each layer into the knowledge base. */
async function archive(
  session: SessionLike,
  buffered: readonly SessionEventLike[],
  index: IndexFn,
  maxCharsPerLayer: number,
  archived: Set<string>,
  injectedMarkers: readonly string[],
): Promise<void> {
  // index callback injected by the caller
  // best-effort: a missing bridge simply skips indexing

  const key = sessionId(session)
  // Fall back to the live transcript when nothing was buffered — a plugin
  // mounted mid-session has no history of its own but the log is still whole.
  const events = buffered.length > 0 ? buffered : session.snapshotEvents()
  const lines = classify(events, injectedMarkers)
  if (lines.length === 0) return

  // Same seq does not mean same content: consecutive compactions can repeat a
  // sequence number after a failed or manual cycle. Hash the classified body
  // so an identical retry is skipped but different text is filed.
  const stamp = `${key}:${session.seq ?? '*'}:${sha256Hex(lines.map(line => `${line.layer}\0${line.text}`).join('\n'))}`
  if (archived.has(stamp)) return
  archived.add(stamp)
  if (archived.size > MAX_ARCHIVED_STAMPS) {
    const oldest = archived.values().next().value
    if (oldest !== undefined) archived.delete(oldest)
  }

  const grouped = group(lines, maxCharsPerLayer)
  for (const { layer, text, part } of grouped) {
    if (text.length === 0) continue
    const dir = mkdtempSync(join(tmpdir(), 'dsh-context-archive-'))
    const file = join(dir, `${layer}.txt`)
    try {
      // Index by path: the payload stays on disk instead of riding in MCP JSON.
      // Segment before writing so FTS5 still sees one token per CJK character.
      writeFileSync(file, segmentCjk(text), 'utf8')
      await index(file, `session/${key}/${layer}${part > 1 ? `/part-${part}` : ''}`, new AbortController().signal)
    } catch {
      // Best-effort: a failed index must not break the compaction path.
    } finally {
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
    }
  }
}

/** Split archived lines into one body per layer, spilling oversized layers into parts. */
function group(lines: readonly ArchivedLine[], maxChars: number): Array<{ layer: LayerName; text: string; part: number }> {
  const out: Array<{ layer: LayerName; text: string; part: number }> = []
  const current = new Map<LayerName, string>()
  const partCount = new Map<LayerName, number>()
  for (const line of lines) {
    const prior = current.get(line.layer) ?? ''
    const candidate = prior.length === 0 ? line.text : `${prior}\n\n${line.text}`
    if (candidate.length <= maxChars) {
      current.set(line.layer, candidate)
      continue
    }
    // Emit the accumulated part instead of silently dropping the rest of the layer.
    if (prior.length > 0) {
      const part = (partCount.get(line.layer) ?? 0) + 1
      partCount.set(line.layer, part)
      out.push({ layer: line.layer, text: prior, part })
    }
    current.set(line.layer, line.text.slice(0, maxChars))
  }
  for (const [layer, text] of current) {
    if (text.length === 0) continue
    const part = (partCount.get(layer) ?? 0) + 1
    out.push({ layer, text, part })
  }
  return out
}

/**
 * Assign every transcript event to a layer.
 *
 * Classification is by event kind, not by importance scoring: a user message
 * is a constraint because of who produced it, and a tool result is a finding
 * for the same reason. Assistant prose is narrative unless it states a
 * concrete value, which is promoted to `finding` so conclusions the assistant
 * reached are searchable beside the evidence.
 */
export function classify(events: readonly SessionEventLike[], injectedMarkers: readonly string[] = DEFAULT_INJECTED_MARKERS): ArchivedLine[] {
  const isInjected = buildInjectedMatcher(injectedMarkers)
  const lines: ArchivedLine[] = []
  for (const event of events) {
    const text = textOf(event)
    if (text.length === 0) continue
    if (isInjected(text)) continue
    const layer = layerOf(event.type, text)
    if (layer === undefined) continue
    lines.push({ layer, text: `${heading(event, layer)}\n${text}` })
  }
  return lines
}

/**
 * Whether a message body is harness-injected context rather than transcript.
 *
 * DSH attaches `<current_runtime_context>`, `<active_memory>`,
 * `<system-reminder>`, and `<resume_snapshot>` blocks to user messages, so
 * they arrive with the same `user/message` type as a genuine user turn. They
 * are per-turn runtime noise, not requirements or decisions: filing them under
 * `constraint` both dilutes that layer and returns stale policy snapshots for
 * policy-shaped queries. `<active_memory>` is also a second-hand summary of
 * events that are archived directly, so keeping it would store the same facts
 * twice.
 *
 * The check has to cover two shapes. The tag form is what the model sees when
 * a block is inlined whole, but `textOf` reads only the text blocks of a
 * message, so a block's opening tag can be stripped before this point and the
 * body then begins with the injected block's own heading — the transcripts
 * this was written against start with "Current runtime context." rather than
 * with a tag. Matching the headings as well keeps those from being filed.
 *
 * A body qualifies only when an injected marker *starts* the message, so a
 * user who quotes one of these tags mid-sentence is still archived.
 */
export const DEFAULT_INJECTED_MARKERS = [
  '<current_runtime_context', '<active_memory', '<system-reminder', '<resume_snapshot',
  '<openviking-context', '[SCHEDULE REMINDER BATCH]', 'Current runtime context',
  'The available skill catalog changed', 'Time sampled while preparing turn',
] as const

/** Leading-marker matcher: only a marker at the very start counts as injected. */
function buildInjectedMatcher(markers: readonly string[]): (text: string) => boolean {
  return (text: string): boolean => {
    const trimmed = text.trimStart()
    return markers.some(marker => trimmed.startsWith(marker))
  }
}

/** Backward-compatible single-shot check used by callers and smoke tests. */
export function isInjectedContext(text: string, markers: readonly string[] = DEFAULT_INJECTED_MARKERS): boolean {
  return buildInjectedMatcher(markers)(text)
}

/** Return the layer for one event, or undefined when it carries no transcript value. */
function layerOf(type: string, text: string): LayerName | undefined {
  if (type === 'user/message') return LAYERS.constraint
  if (type === 'tool/result') return LAYERS.finding
  if (type === 'assistant/message') {
    return statesAConcreteValue(text) ? LAYERS.finding : LAYERS.narrative
  }
  return undefined
}

/**
 * Whether assistant prose states a value worth retrieving on its own.
 *
 * The check targets the shapes that carry an answer: a number with a unit or
 * identifier, a filesystem path, an error identifier, or an explicit finding
 * verb. Prose that merely describes intended work does not qualify, which is
 * what keeps "I need to check the config" out of the findings layer.
 */
export function statesAConcreteValue(text: string): boolean {
  return (
    /\b\d+(?:\.\d+)?\s*(ms|sec|kb|mb|gb|%|个|次|行|条|秒|分钟|小时)\b/i.test(text) ||
    /\b[A-Za-z]:[\\/]|\/(?:Users|home|var|etc|opt|tmp)\//.test(text) ||
    /\b[A-Z]{2,}[_-]\d+\b|\b[A-Z][a-z]+(?:[A-Z][a-z]+)+\b/.test(text) ||
    /(根因是|原因是|结论是|实际上是|上限为|下限为|等于)/.test(text)
  )
}

/** Build the model-facing heading that names the event and its layer. */
function heading(event: SessionEventLike, layer: LayerName): string {
  const data = asRecord(event.data)
  if (layer === LAYERS.constraint) return `## [约束] 用户 (seq ${event.seq ?? '?'})`
  if (event.type === 'tool/result') {
    const name = typeof data?.name === 'string' ? data.name : 'tool'
    const failed = data?.isError === true ? ' (失败)' : ''
    return `## [结论] ${name}${failed} (seq ${event.seq ?? '?'})`
  }
  return `## [发现] 助手 (seq ${event.seq ?? '?'})`
}

/** Extract the plain text of one event, ignoring reasoning and non-text blocks. */
export function textOf(event: SessionEventLike): string {
  const data = asRecord(event.data)
  if (data === undefined) return ''


  const content = data.content ?? asRecord(data.message)?.content
  if (typeof content === 'string') return clip(content, 4_000)
  if (!Array.isArray(content)) return ''

  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    // Reasoning is the model's scratch space, not a transcript fact.
    if (record.type !== 'text' || typeof record.text !== 'string') continue
    parts.push(record.text)
  }
  return clip(parts.join('\n'), 4_000)
}

/** Stable session identity used in the source label. */
function sessionId(session: SessionLike): string {
  if (typeof session.id === 'string' && session.id.length > 0) return session.id
  const events = session.snapshotEvents()
  const first = events[0]?.seq ?? 0
  const last = events.at(-1)?.seq ?? 0
  return `seq${first}-${last}`
}


function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function clip(value: string, max: number): string {
  // Keep line structure: code blocks and JSON lose their meaning when flattened.
  const normalized = value.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`
}

/** Re-exported for assertions: the content block shape this module reads. */
export type ArchivedBlock = ContentBlock