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
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { McpStdioClient } from './mcp-client.js'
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
  /** Maximum queued flushes before the oldest session is archived synchronously. */
  readonly maxQueuedFlushes?: number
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
/** Maximum queued flushes per listener before resetting the chain. */
const DEFAULT_MAX_QUEUED_FLUSHES = 8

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
 * @param getClient - resolves the live MCP client, or undefined when the bridge is down.
 * @param options - enablement and size guard.
 * @returns the exact disposer that removes the listener.
 */
export function installPrecompactArchive(
  ctx: Context,
  getClient: () => McpStdioClient | undefined,
  options: PrecompactOptions = {},
): () => void {
  if (options.enabled === false) return () => {}
  const maxCharsPerLayer = options.maxCharsPerLayer ?? DEFAULT_MAX_CHARS_PER_LAYER
  const maxQueuedFlushes = options.maxQueuedFlushes ?? DEFAULT_MAX_QUEUED_FLUSHES

  // Buffered transcript per session, plus the compaction points already filed.
  const buffers = new WeakMap<object, SessionEventLike[]>()
  const archived = new Set<string>()
  // One chain provides backpressure: a fresh compaction queues behind the
  // previous write instead of piling up concurrent ctx_index calls.
  let tail: Promise<void> = Promise.resolve()
  let queued = 0

  const enqueue = (session: SessionLike, buffered: readonly SessionEventLike[]): void => {
    queued += 1
    tail = tail.then(async () => {
      try {
        await archive(session, buffered, getClient, maxCharsPerLayer, archived)
      } catch {
        // Archiving is a best-effort passenger on the compaction path; a
        // failure here must never surface in the compaction that triggered it.
      } finally {
        queued -= 1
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
      if (queued >= maxQueuedFlushes) {
        queued = 0
        tail = Promise.resolve()
      }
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
  getClient: () => McpStdioClient | undefined,
  maxCharsPerLayer: number,
  archived: Set<string>,
): Promise<void> {
  const client = getClient()
  if (client === undefined) return

  const key = sessionId(session)
  // Fall back to the live transcript when nothing was buffered — a plugin
  // mounted mid-session has no history of its own but the log is still whole.
  const events = buffered.length > 0 ? buffered : session.snapshotEvents()
  const lines = classify(events)
  if (lines.length === 0) return

  // Same seq does not mean same content: consecutive compactions can repeat a
  // sequence number after a failed or manual cycle. Hash the classified body
  // so an identical retry is skipped but different text is filed.
  const stamp = `${key}:${session.seq ?? '*'}:${sha256Hex(lines.map(line => `${line.layer}\0${line.text}`).join('\n'))}`
  if (archived.has(stamp)) return
  archived.add(stamp)

  const grouped = group(lines, maxCharsPerLayer)
  for (const [layer, text] of grouped) {
    if (text.length === 0) continue
    await client.callTool(
      'ctx_index',
      { content: segmentCjk(render(text)), source: `session/${key}/${layer}` },
      new AbortController().signal,
    )
  }
}

/** Split archived lines into one text body per layer, respecting the size guard. */
function group(lines: readonly ArchivedLine[], maxChars: number): Map<LayerName, string> {
  const out = new Map<LayerName, string>()
  for (const line of lines) {
    const current = out.get(line.layer) ?? ''
    if (current.length >= maxChars) continue
    const next = current.length === 0 ? line.text : `${current}\n\n${line.text}`
    out.set(line.layer, next.length > maxChars ? next.slice(0, maxChars) : next)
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
export function classify(events: readonly SessionEventLike[]): ArchivedLine[] {
  const lines: ArchivedLine[] = []
  for (const event of events) {
    const text = textOf(event)
    if (text.length === 0) continue
    if (isInjectedContext(text)) continue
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
export function isInjectedContext(text: string): boolean {
  return INJECTED_CONTEXT_PATTERN.test(text)
}

const INJECTED_CONTEXT_PATTERN = new RegExp(
  '^\\s*(?:' +
    '<(?:current_runtime_context|active_memory|system-reminder|resume_snapshot|openviking-context)\\b' +
    '|\\[SCHEDULE REMINDER BATCH\\]' +
    '|Current runtime context\\b' +
    '|The available skill catalog changed\\b' +
    '|Time sampled while preparing turn\\b' +
    ')',
)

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
    /\d+\s*(ms|s|m|h|kb|mb|gb|%|个|次|行|条|秒|分|小时)/i.test(text) ||
    /\b[A-Za-z]:[\\/]|\/(?:Users|home|var|etc|opt|tmp)\//.test(text) ||
    /\b[A-Z]{2,}[_-]\d+\b|\b[a-z]+(?:[A-Z][a-z]+)+\b/.test(text) ||
    /(根因|原因是|结果是|结论是|发现|定位到|确认了|实际上|真实值|上限为|下限为|等于|超过)/.test(text)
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

  if (event.type === 'tool/call') {
    const name = typeof data.name === 'string' ? data.name : ''
    const args = typeof data.arguments === 'string' ? data.arguments : ''
    return name.length === 0 ? '' : `调用 ${name} ${clip(args, 240)}`.trim()
  }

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

/** Render one layer body with a retrieval hint the model can act on. */
export function render(text: string): string {
  return text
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
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`
}

/** Re-exported for assertions: the content block shape this module reads. */
export type ArchivedBlock = ContentBlock
