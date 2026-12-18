/**
 * Post-execute output containment for DSH.
 *
 * The Bash routing guard stops most context-flooding commands before they run,
 * but a model can still reach one through a path the guard allows, or through
 * another tool entirely. This listener is the second line of defense: when a
 * result is oversized it keeps the head and tail, writes the full text to a
 * spill file, and tells the model how to read it back.
 *
 * The listener is cooperative: it never throws, accepts every result it does
 * not need to change, and only shrinks content larger than the configured cap.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolExecution, ToolExecutionResult, PostToolDecision } from '@deepseek-ai/dsh-tools'

/** Default cap before a result is spilled: ~40 KB of model-facing text. */
const DEFAULT_MAX_RESULT_BYTES = 40_000
/** pi parity: unbounded reads/greps are externalized above ~4 KB. */
const READ_LIKE_MAX_BYTES = 4_096
const READ_LIKE_TOOLS = new Set(['read', 'grep', 'glob', 'view'])

/** Characters kept from the head of an oversized result. */
const HEAD_CHARS = 6_000
/** Characters kept from the tail of an oversized result. */
const TAIL_CHARS = 2_000
/** Per-listener spill budget; the oldest files are pruned past this count. */
const MAX_SPILL_FILES = 20

export interface OutputContainmentOptions {
  /** Byte budget for one result's model-facing text. */
  readonly maxResultBytes?: number
  /** Directory receiving spilled payloads. */
  readonly spillDir?: string
  /** Query keywords used to order the saved excerpt around likely hits. */
  readonly queries?: readonly string[]
  /** Tool names whose results are never rewritten. */
  readonly keepTools?: readonly string[]
  /** Optional indexer; when present the spill is indexed for ctx_search. */
  readonly index?: (path: string, source: string, signal: AbortSignal, sessionId?: string) => Promise<void>
}

interface SpillRecord {
  readonly path: string
  readonly bytes: number
}

const spilled: SpillRecord[] = []

/**
 * Install the post-execute containment listener.
 *
 * @param ctx - the plugin context whose event bus carries tool dispatch.
 * @param options - optional byte cap and spill directory.
 * @returns the exact disposer that removes the listener.
 */
export function installOutputContainment(
  ctx: Context,
  options: OutputContainmentOptions = {},
): () => void {
  const maxResultBytes = options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES
  const spillDir = options.spillDir ?? join(tmpdir(), 'dsh-context-mode-spill')
  const queries = options.queries ?? []
  const keepTools = new Set(options.keepTools ?? [])

  return ctx.on('tools/post-execute', async (
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const decision = await next()
    if (decision.kind !== 'accept' || keepTools.has(exec.name)) return decision
    const content = 'content' in decision && decision.content !== undefined
      ? decision.content
      : result.content
    const text = textFromBlocks(content)
    if (text === undefined) return decision
    const budget = READ_LIKE_TOOLS.has(exec.name) ? READ_LIKE_MAX_BYTES : maxResultBytes
    if (Buffer.byteLength(text, 'utf8') <= budget) return decision

    const record = spill(text, spillDir, exec)
    const source = `output/${sanitize(exec.name)}/${Date.now().toString(36)}`
    if (options.index !== undefined) {
      try {
        const sessionId = (exec.agent as { session?: { id?: string } } | undefined)?.session?.id
        await options.index(record.path, source, new AbortController().signal, sessionId)
      } catch {
        // Keep the head/tail fallback below; indexing is best-effort.
      }
    }
    const replacement: ContentBlock[] = [{ type: 'text', text: summarize(text, record, budget, source, queries) }]
    return { kind: 'accept', content: replacement, additionalContexts: decision.additionalContexts }
  })
}

/** Concatenate text blocks, or return undefined when the result is not plain text. */
function textFromBlocks(content: readonly ContentBlock[]): string | undefined {
  const parts: string[] = []
  for (const block of content) {
    if (block.type !== 'text' || typeof block.text !== 'string') return undefined
    parts.push(block.text)
  }
  return parts.length === 0 ? undefined : parts.join('\n')
}

/** Persist one oversized payload and return its locator. */
function spill(text: string, spillDir: string, exec: Readonly<ToolExecution>): SpillRecord {
  const path = join(spillDir, `${sanitize(exec.name)}-${Date.now().toString(36)}.txt`)
  const bytes = Buffer.byteLength(text, 'utf8')
  try {
    mkdirSync(spillDir, { recursive: true })
    writeFileSync(path, text, 'utf8')
    spilled.push({ path, bytes })
    while (spilled.length > MAX_SPILL_FILES) spilled.shift()
    return { path, bytes }
  } catch {
    // A missing spill directory must not fail the tool call; the caller gets a
    // truncated result without a locator.
    return { path: '', bytes }
  }
}

/** Build the model-facing replacement: head, tail, and a read-back instruction. */
function summarize(text: string, record: SpillRecord, maxResultBytes: number, source: string, queries: readonly string[]): string {
  const excerpt = matchingExcerpt(text, queries)
  const head = excerpt ?? text.slice(0, HEAD_CHARS)
  const tail = excerpt === undefined ? text.slice(-TAIL_CHARS) : ''
  const omitted = text.length - head.length - tail.length
  const lines = [
    `[dsh-context-mode] Output was ${record.bytes} bytes (limit ${maxResultBytes}); ${omitted} characters omitted${excerpt === undefined ? ' from the middle' : ''}.`,
  ]
  if (record.path.length > 0) {
    lines.push(`Full output saved to ${record.path}.`)
    lines.push(`Indexed as source ${source}; use ctx_search for the rest.`)
    lines.push(`REQUIRED: ctx_search source "${source}" (or ctx_execute on ${record.path}). Do NOT re-run the command, do NOT cat the spill file, do NOT snap_retrieve the folded original.`)
  } else {
    lines.push('Use ctx_execute or ctx_batch next time so the raw output never enters the conversation; for repeated queries, index the source and use ctx_search.')
  }
  if (excerpt !== undefined) lines.push('', '--- matching excerpt ---', head)
  else lines.push('', '--- head ---', head, '', '--- tail ---', tail)
  return lines.join('\n')
}

/** Pick the first query-hit window; Pi prefers relevant fragments over raw head/tail. */
function matchingExcerpt(text: string, queries: readonly string[]): string | undefined {
  const needle = queries.map(query => query.trim()).find(query => query.length > 0 && text.includes(query))
  if (needle === undefined) return undefined
  const at = text.indexOf(needle)
  const start = Math.max(0, at - Math.floor(HEAD_CHARS / 2))
  const end = Math.min(text.length, start + HEAD_CHARS + TAIL_CHARS)
  return text.slice(start, end)
}

/** Keep a tool name safe for a filename. */
function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'tool'
}

/** Test-only: expose recorded spills for assertions. */
export function __spillRecordsForTests(): readonly SpillRecord[] {
  return spilled
}
