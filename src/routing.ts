import type { ToolExecution, ToolRuntime } from '@deepseek-ai/dsh-tools'

const BLOCKED_HTTP_PATTERNS: readonly RegExp[] = [
  /\bfetch\s*\(/,
  /\brequests\.get\s*\(/,
  /\brequests\.post\s*\(/,
  /\bhttp\.get\s*\(/,
  /\bhttp\.request\s*\(/,
  /\burllib\.request/,
  /\bInvoke-WebRequest\b/,
]

/**
 * Commands whose output is small and whose effect is a mutation, so Bash stays
 * the right tool. Anything not listed here is judged by the flood rules below.
 */
const SAFE_COMMAND_PATTERNS: readonly RegExp[] = [
  // File mutations, navigation, and short directory listings.
  /^(mkdir|rmdir|mv|cp|ln|touch|chmod|chown|cd|pwd|which|command|type|rm|unlink|ls)\b/,
  // Process control.
  /^(kill|pkill|killall|jobs|fg|bg)\b/,
  // Package management (progress output, no data payload).
  /^(npm|pnpm|yarn|bun|pip|pip3|poetry|uv|gem|go|cargo|apt|apt-get|brew)\s+(install|add|remove|uninstall|publish|link|unlink|update|upgrade|ci)\b/,
  // Git writes; git reads stay routed so their output never enters context.
  /^git\s+(add|commit|push|pull|fetch|checkout|switch|branch|merge|rebase|reset|restore|stash|tag|init|clone|remote|config|rm|mv)\b/,
  // Terminal output with no data payload.
  /^(echo|printf|true|false|sleep|export|unset|set|source)\b/,
]

/**
 * Commands whose output scales with repository or host state. Search and short
 * reads are deliberately absent: an exact `rg`, `fd`, or `cat` usually returns
 * a small result and is faster as a native Bash call.
 */
const FLOOD_COMMAND_PATTERNS: readonly RegExp[] = [
  // Known test/lint/typecheck/coverage commands; build and unknown scripts stay on Bash.
  /^(npm|pnpm|yarn|bun)\s+(run\s+)?(test|lint|check|typecheck|coverage)\b/,
  /^(jest|vitest|mocha|ava|pytest|tox|nose|go\s+test|cargo\s+(test|check|clippy)|tsc|eslint|ruff|mypy|flake8)\b/,
  // Unbounded file dumps with no range or line-count cap.
  /^(cat|bat|nl|tac|xxd|od|strings)\b/,
  // wc 是聚合计数, 输出行数与参数个数线性, 不属于无界 dump。
  /^(find|tree|du)\b/,
  // df 每个挂载点一行, 体量与主机挂载数线性, 不是无界 dump。
  // Log and stream readers.
  /^(journalctl|dmesg|log\s+show|syslog)\b/,
  // Unbounded repository history.
  /^git\s+(log|diff|show|blame|shortlog|reflog|whatchanged|describe|ls-files|ls-tree|grep)\b/,
  // Data and query CLIs.
  /^(psql|mysql|sqlite3|mongosh|redis-cli|clickhouse-client)\b/,
  // Cloud, container, and orchestration listings.
  /^(gh|aws|gcloud|az|kubectl|helm|terraform|docker|docker-compose|podman|nerdctl|fly|flyctl|heroku|wrangler|vault|doctl|vercel|netlify)\b/,
  // Network inspection.
  /^(dig|nslookup|host|traceroute|netstat|ss|lsof|nmap|ping)\b/,
]

/**
 * A command already narrowed by the caller: piped into a limiter, capped with
 * a count/head/range flag, redirected to a file, or reading a single file.
 * These keep data out of context, so they stay allowed.
 */
/** 流式/跟随模式: 会一直输出或挂住进程, 收窄写法救不回来。 */
const FOLLOW_PATTERNS: readonly RegExp[] = [
  /^(tail|journalctl|dmesg)\b[^|]*\s(-f|-F|--follow|--follow-new|-w)(\s|$)/,
]

/** 汇总类命令: 输出体量与参数个数线性, 不是无界 dump。 */
const SUMMARY_PATTERNS: readonly RegExp[] = [
  /^(du|df)\s+-[a-zA-Z]*s[a-zA-Z]*(\s|$)/,
  /^(du|df)\s+--summary(\s|$)/,
  /^(du|df)\s+-[a-zA-Z]*h[a-zA-Z]*(\s|$)/,
]

/** 单文件 cat: 体量等于该文件大小且只读一次, 与多文件 dump 区分。 */
const CAT_SINGLE_FILE = /^cat\s+(?:-[a-zA-Z]+\s+)*\/?[\w.\/@-]+$/

const NARROWING_PATTERNS: readonly RegExp[] = [
  // Metadata lookups print one value (or a bounded list), not a data payload.
  /^(npm|pnpm|yarn|bun)\s+view\b/,
  /\|\s*(head|tail|less|more)\b/,
  /\|\s*wc\b[^|]*$/,
  /(^|[^>])>\s*[^\s|&]+/,
  />>\s*[^\s|&]+/,
  /^git\s+\S+(?:\s+\S+)*\s--\s+(?:\S+)?(\s|$)/,
  /(^|\s)(-n|--lines|line)\s+\d+(?::\d+)?(\s|$)/,
  /(^|\s)-\d+(?::\d+)?(\s|$)/,
  /(^|\s)(--max-count|--max-results|--limit|max_count|max_results|limit)=\d+(\s|$)/,
  /^(git\s+status|git\s+diff\s+--stat|rg|ripgrep|ag|ack|grep|egrep|fgrep|fd)\b/,
  // show/diff 的统计标志是汇总输出(单提交/工作区变更), 与 --stat 同类; git log 无数量限制时仍拦。
  /^(git\s+(show|diff)\b[^|]*\s--(stat|shortstat|numstat|summary)(\s|$))/,
  /^(bat|head|tail|sed|awk|cut|jq|yq)\b[^|]*\s+\/?[\w.\/-]+(\s|$)/,
]

/** Interpreter invocations that can run fetch/read/traversal code inline. */
const INLINE_SCRIPT = /^(python|python3|node|ruby|perl|deno|bun)\s+-[ce]\b/
/** Interpreter invocations with a heredoc body. */
const HEREDOC_SCRIPT = /^(python|python3|node|ruby|perl|deno|bun)(?:\s+-[\w-]*)*\s+<<-?\s*["']?([\w-]+)["']?/
/** Features that turn a tiny one-liner into a host- or repo-sized read. */
const BULK_OUTPUT = /(\bimport\s+(?:os|pathlib|path)\b|os\.walk|glob\s*\(|readdir|listdir|open\s*\(|requests\.|urllib|fetch\s*\(|subprocess|exec\s*\(|system\s*\()/
/** Shell wrappers that pipe a body into the conversation instead of indexing it. */
const STDOUT_WRAPPER = /(^|\s)(tee\s|bash\s+-c\s|sh\s+-c\s|xargs\s)/i


/** Return a short reason when script body is likely to emit bulk output. */
export function scriptRisk(body: string): string | undefined {
  const match = BULK_OUTPUT.exec(body)
  if (match === null) return undefined
  const token = match[0].trim()
  if (/^import\s+(?:os|pathlib|path)$/.test(token) || token === 'os.walk' || token.startsWith('glob(') || token === 'readdir' || token === 'listdir') return 'directory traversal'
  if (token.startsWith('open')) return 'file read'
  if (token.startsWith('requests.') || token === 'urllib' || token.startsWith('fetch(')) return 'network body'
  return 'subprocess output'
}

/** Whether a command routes a body straight to stdout (a subagent-style wrapper). */
export function stdoutWrapperRisk(body: string): string | undefined {
  return STDOUT_WRAPPER.test(body) ? 'stdout wrapper' : undefined
}

/** Extract a heredoc body for an interpreter command, if present. */
export function heredocBody(command: string): string | undefined {
  const match = HEREDOC_SCRIPT.exec(command)
  if (match === null) return undefined
  const delimiter = match[2]
  const body: string[] = []
  let collecting = false
  for (const line of command.split('\n')) {
    if (!collecting) {
      if (line.includes('<<') && line.includes(delimiter)) collecting = true
      continue
    }
    if (line.trim() === delimiter) break
    body.push(line)
  }
  return body.join('\n')
}

/** Install the DSH routing guard for context-flooding Bash requests. */
export type ObservedRouteReason =
  | 'inline-http'
  | 'curl-stdout'
  | 'inline-script-risk'
  | 'flood-command'

export interface RoutingPatternOverrides {
  /** Extra command prefixes that stay on Bash because their output is small. */
  readonly safeCommands?: readonly RegExp[]
  /** Extra command prefixes whose output may flood the conversation. */
  readonly floodCommands?: readonly RegExp[]
}

/** Keep the denial message to one readable line of the offending command. */
function firstLine(command: string): string {
  const clipped = command.trim().split('\n')[0] ?? ''
  return clipped.length <= 120 ? clipped : clipped.slice(0, 119) + '…'
}

export function installBashRoutingGuard(
  tools: ToolRuntime,
  onBlocked?: (reason: ObservedRouteReason) => void,
  overrides: RoutingPatternOverrides = {},
): () => void {
  const safeCommands = overrides.safeCommands ?? SAFE_COMMAND_PATTERNS
  const floodCommands = overrides.floodCommands ?? FLOOD_COMMAND_PATTERNS
  return tools.guard((execution: Readonly<ToolExecution>) => {
    if (execution.name !== 'bash') return undefined
    const args = execution.arguments
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
    const command = (args as Record<string, unknown>).command
    if (typeof command !== 'string' || command.length === 0) return undefined
    // Evaluate heredoc bodies before quote stripping removes their contents.
    const riskyHeredoc = scriptRisk(heredocBody(command) ?? '') !== undefined
    const stripped = stripQuotedContent(command)

    if (BLOCKED_HTTP_PATTERNS.some(pattern => pattern.test(stripped))) {
      onBlocked?.('inline-http')
      return 'Inline HTTP floods context. Use the sandbox tool directly: ctx_execute({language:"javascript",code:"const r = await fetch(URL); console.log(await r.text())"}) and print only the answer. For a raw file, ctx_execute({language:"shell",code:"curl -s URL -o /tmp/x && wc -c /tmp/x"}).'
    }

    const segments = stripped.split(/\s*(?:&&|\|\||;|\n)\s*/).filter(segment => segment.trim().length > 0)
    const curlWget = segments.filter(segment => /(^|\s)(curl|wget)\s/i.test(segment))
    if (curlWget.length > 0) {
      const unsafe = curlWget.some(segment => !isSafeCurlWget(segment))
      if (unsafe) {
        onBlocked?.('curl-stdout')
      return 'Inline HTTP floods context. Use the sandbox tool directly: ctx_execute({language:"javascript",code:"const r = await fetch(URL); console.log(await r.text())"}) and print only the answer. For a raw file, ctx_execute({language:"shell",code:"curl -s URL -o /tmp/x && wc -c /tmp/x"}).'
      }
    }

    const flood = segments.find(segment => isFloodingSegment(segment, safeCommands, floodCommands))
    if (flood !== undefined) {
      const inlineRisk = INLINE_SCRIPT.exec(flood.trim()) !== null || riskyHeredoc || stdoutWrapperRisk(flood) !== undefined || stdoutWrapperRisk(heredocBody(flood) ?? '') !== undefined
      if (inlineRisk) {
        onBlocked?.('inline-script-risk')
      return 'Inline script may walk directories or spawn processes and flood context. Run it in the sandbox instead: ctx_execute({language:"javascript",code:...}) or ctx_execute({language:"shell",code:"COMMAND | head -50"}); print only the answer.'
      }
      onBlocked?.('flood-command')
      return [
        'Run this through ctx_execute instead of Bash: this command is likely to produce a large output.',
        `Use language "shell" for the same command and print only the summary you need: \`${firstLine(flood)}\`.`,
        'Print only the answer: e.g. ctx_execute({language:"shell",code:"COMMAND | head -40"}) or ctx_batch for several commands.',
        'If the raw output is genuinely required, redirect it to a file and read that file: `COMMAND > /tmp/out.txt`.',
      ].join(' ')
    }
    return undefined
  })
}

/** Return whether one shell segment is read-only with repository- or host-sized output. */
export function isFloodingSegment(
  segment: string,
  safeCommands: readonly RegExp[] = SAFE_COMMAND_PATTERNS,
  floodCommands: readonly RegExp[] = FLOOD_COMMAND_PATTERNS,
): boolean {
  const value = segment.trim()
  if (value.length === 0) return false
  const heredoc = heredocBody(value)
  if (heredoc !== undefined && scriptRisk(heredoc) !== undefined) return true
  if (FOLLOW_PATTERNS.some(pattern => pattern.test(value))) return true
  if (NARROWING_PATTERNS.some(pattern => pattern.test(value))) return false
  if (SUMMARY_PATTERNS.some(pattern => pattern.test(value))) return false
  if (/^cat\s/.test(value)) return !CAT_SINGLE_FILE.test(value)
  if (safeCommands.some(pattern => pattern.test(value))) return false
  const inline = INLINE_SCRIPT.exec(value)
  if (inline !== null) {
    const bodyStart = inline.index + inline[0].length
    if (scriptRisk(value.slice(bodyStart)) !== undefined) return true
  }
  return floodCommands.some(pattern => pattern.test(value))
}

/** Remove quoted arguments before evaluating shell command routing tokens. */
export function stripQuotedContent(command: string): string {
  return command
    .replace(/'[^']*'/g, "''")
    .replace(/"[^"]*"/g, '""')
}

/** Return whether a curl or wget segment writes output away from the model. */
export function isSafeCurlWget(segment: string): boolean {
  const value = segment.trim()
  const isCurl = /\bcurl\b/i.test(value)
  const isWget = /\bwget\b/i.test(value)
  if (!isCurl && !isWget) return true

  const hasFileOutput = isCurl
    ? /\s(-o|--output)\s/.test(value) || /\s>\s*/.test(value) || /\s>>\s*/.test(value)
    : /\s(-O|--output-document)\s/.test(value) || /\s>\s*/.test(value) || /\s>>\s*/.test(value)
  if (!hasFileOutput) return false
  if (isCurl && /\s(-o|--output)\s+(-|\/dev\/stdout)(\s|$)/.test(value)) return false
  if (isWget && /\s(-O|--output-document)\s+(-|\/dev\/stdout)(\s|$)/.test(value)) return false
  if (/\s(-v|--verbose|--trace)\b/.test(value)) return false
  return isCurl ? /\s-[a-zA-Z]*s|--silent/.test(value) : /\s-[a-zA-Z]*q|--quiet/.test(value)
}