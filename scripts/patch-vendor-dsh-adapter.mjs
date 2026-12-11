#!/usr/bin/env node
/** Add the local DSH adapter to vendored context-mode 2.x. Idempotent. */
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const file = resolve('vendor/context-mode/server.mjs')
let s = readFileSync(file, 'utf8')
const once = (label, before, after) => {
  if (s.includes(after)) return
  if (!s.includes(before)) throw new Error(`cannot patch ${label}`)
  s = s.replace(before, after)
}

once('agent id', '"opencode", "omp"]', '"opencode", "omp", "dsh"]')
once('project source', '    case "opencode":\n      return "spawn-cwd";', '    case "opencode":\n    case "dsh":\n      return "spawn-cwd";')
once('fallback', 'resolveProjectFrom("spawn-cwd", "gemini", src)', 'resolveProjectFrom("spawn-cwd", "dsh", src)')
once('home dir', '  omp: [".omp"]', '  dsh: [".dsh"],\n  omp: [".omp"]')
once(
  'adapter table',
  'var ADAPTERS = Object.freeze([\n  {',
  `var ADAPTERS = Object.freeze([\n  {
    id: "dsh",
    installMode: "in-process",
    projectSource: "spawn-cwd",
    toolNamePrefix: TOOL_NAME_PREFIX3,
    nativeTools: CLAUDE_CODE_TOOLS,
    execReadOnlyHint: false,
    eventMap: CLAUDE_EVENTS,
    compactDelivery: "sessionstart",
    compactSummary: "none",
    hookTimeoutMs: HOOK_TIMEOUT_MS,
    denyChannel: "deny-reason",
    hookChannel: { kind: "package", path: "hooks/claude-code.json" },
    skillChannel: { kind: "package", path: "skills" },
    decode: decode3,
    encode: encode3
  },
  {`,
)
writeFileSync(file, s)
