#!/usr/bin/env node
/**
 * Patch vendored context-mode 2.x with a DSH adapter id.
 *
 * context-mode 2.x maps project scope by --agent. DSH is not an upstream host,
 * so we add a local `dsh` adapter that uses the same spawn-cwd source as the
 * neutral upstream adapters. This avoids impersonating Gemini while keeping
 * projectDir as the single source of truth.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const target = resolve('vendor/context-mode/server.mjs')
let text = readFileSync(target, 'utf8')

const idsOld = 'var AGENT_IDS = ["claude-code", "codex", "gemini", "qwen", "copilot-cli", "vscode", "kiro", "zcode", "pi", "opencode", "omp"];'
const idsNew = 'var AGENT_IDS = ["claude-code", "codex", "gemini", "qwen", "copilot-cli", "vscode", "kiro", "zcode", "pi", "opencode", "omp", "dsh"];'
if (!text.includes(idsOld) && !text.includes(idsNew)) {
  throw new Error('AGENT_IDS declaration not found in vendored server bundle')
}
text = text.replace(idsOld, idsNew)

const sourceOld = '    case "gemini":\n    case "qwen":\n    case "zcode":\n    case "opencode":\n      return "spawn-cwd";'
const sourceNew = '    case "gemini":\n    case "qwen":\n    case "zcode":\n    case "opencode":\n    case "dsh":\n      return "spawn-cwd";'
if (!text.includes(sourceOld) && !text.includes(sourceNew)) {
  throw new Error('sourceOf spawn-cwd cases not found in vendored server bundle')
}
text = text.replace(sourceOld, sourceNew)

const fallbackOld = 'resolveProjectFrom("spawn-cwd", "gemini", src)'
const fallbackNew = 'resolveProjectFrom("spawn-cwd", "dsh", src)'
text = text.replaceAll(fallbackOld, fallbackNew)

writeFileSync(target, text)
console.log('patched vendored context-mode with dsh adapter')
