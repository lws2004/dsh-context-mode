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
// --- ctx_execute argument hints (2026-12-16) --------------------------------
// Pre-call: name the two required fields explicitly. The schema previously let
// any string pass as `language` with no per-field description, so a shell
// command could land in `language` while `code` stayed missing.
once(
  'ctx_execute description',
  'ctx_execute: \'Example: `ctx_execute({language:"shell",code:"git log --oneline -5"})`. Required: language, code.\\nWrite code that prints only the answer, not the raw data.',
  'ctx_execute: \'Example: `ctx_execute({language:"shell",code:"git log --oneline -5"})`. Required: language, code (language is the runtime name, e.g. "shell"; code is the command or script text).\\nWrite code that prints only the answer, not the raw data.',
)
once(
  'ctx_execute schema descriptions',
  `  language: external_exports.enum(EXEC_LANGUAGES).or(external_exports.string()),
  code: external_exports.string().min(1),`,
  `  language: external_exports.enum(EXEC_LANGUAGES).or(external_exports.string()).describe('Runtime name only: "shell", "python", "javascript", or another executable on PATH. Put the command or script text in code, not here.'),
  code: external_exports.string().min(1).describe('Required. The command or script text to run, for example "git log --oneline -5". This is not a runtime name.'),`,
)
// Post-call: never fabricate a "Correct call" by merging a possibly misplaced
// value with the example's code. Missing arguments get an explicit example
// (marked as an example); the common language<->code swap is moved to `code`.
once(
  'missing-argument hint',
  `function invalidCallLine(tool, issues, input) {
  const given = input !== null && typeof input === "object" && !Array.isArray(input) ? input : void 0;
  const parts = [];
  let onlyMissing = given !== void 0 && issues.length > 0;
  for (const issue4 of issues) {
    if (issue4.path.length !== 1 || issue4.path[0] in (given ?? {})) onlyMissing = false;
  }
  for (const issue4 of issues.slice(0, 3)) {
    const where = issue4.path.length === 0 ? "" : issue4.path.map(String).join(".") + ": ";
    let one = (where + (onlyMissing ? "missing" : issue4.message) + typeHint(issue4)).split("\\n").join(" ").trim();
    while (one.endsWith(".")) one = one.slice(0, -1);
    parts.push(one);
  }
  const detail = parts.length === 0 ? "Invalid arguments" : parts.join("; ");
  return tool.name + ": " + detail + ". Correct call: " + (given !== void 0 ? correctedCall(tool, given) : callExample(tool));
}`,
  `var RUNTIME_NAME_RE = /^[A-Za-z0-9_.+-]+$/;
function missingRequiredHint(tool, missing, given) {
  if (tool.name === "ctx_execute" && missing.length === 1 && missing[0] === "code" && given !== void 0 && typeof given.language === "string" && given.language.trim() !== "" && !RUNTIME_NAME_RE.test(given.language.trim())) {
    const args = { ...given, language: "shell", code: given.language };
    const call = tool.name + "({" + Object.entries(args).map(([k, v]) => k + ":" + JSON.stringify(v)).join(",") + "})";
    if (call.length <= CORRECTED_CALL_CAP) {
      return '"language" must be a runtime name (e.g. "shell", "python"), not the command/script text; that text goes in "code". Correct call: ' + call;
    }
  }
  return "Example (replace the example values with your own): " + callExample(tool);
}
function invalidCallLine(tool, issues, input) {
  const given = input !== null && typeof input === "object" && !Array.isArray(input) ? input : void 0;
  const parts = [];
  let onlyMissing = given !== void 0 && issues.length > 0;
  const missing = [];
  for (const issue4 of issues) {
    if (issue4.path.length !== 1 || issue4.path[0] in (given ?? {})) onlyMissing = false;
    else missing.push(issue4.path[0]);
  }
  for (const issue4 of issues.slice(0, 3)) {
    const where = issue4.path.length === 0 ? "" : issue4.path.map(String).join(".") + ": ";
    let one = (where + (onlyMissing ? "missing" : issue4.message) + typeHint(issue4)).split("\\n").join(" ").trim();
    while (one.endsWith(".")) one = one.slice(0, -1);
    parts.push(one);
  }
  const detail = parts.length === 0 ? "Invalid arguments" : parts.join("; ");
  if (onlyMissing && given !== void 0 && missing.length > 0) {
    return tool.name + ": " + detail + ". " + missingRequiredHint(tool, missing, given);
  }
  return tool.name + ": " + detail + ". Correct call: " + (given !== void 0 ? correctedCall(tool, given) : callExample(tool));
}`,
)
writeFileSync(file, s)
