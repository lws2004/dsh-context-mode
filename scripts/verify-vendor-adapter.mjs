#!/usr/bin/env node
/** Fail fast when the vendored DSH adapter patch or tool list drifts. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const bundlePath = resolve('vendor/context-mode/server.mjs')
const source = readFileSync(bundlePath, 'utf8')

for (const marker of [
  '"opencode", "omp", "dsh"]',
  'case "dsh":',
  'resolveProjectFrom("spawn-cwd", "dsh", src)',
  'dsh: [".dsh"]',
  'id: "dsh"',
]) {
  assert.ok(source.includes(marker), `vendor adapter marker missing: ${marker}`)
}

const { McpStdioClient } = await import('../lib/types/mcp-client.js')
const client = new McpStdioClient(
  bundlePath,
  { ...process.env, CONTEXT_MODE_PLATFORM: 'dsh', CONTEXT_MODE_DATA_DIR: '/tmp/dsh-context-mode-vendor-check' },
  process.execPath,
  () => {},
  ['--agent', 'dsh'],
)
try {
  client.start()
  await client.initialize(20_000)
  const tools = await client.listTools(20_000)
  const names = tools.map(tool => tool.name).sort()
  assert.deepEqual(names, [
    'ctx_batch',
    'ctx_doctor',
    'ctx_execute',
    'ctx_index',
    'ctx_purge',
    'ctx_resume',
    'ctx_search',
    'ctx_stats',
    'ctx_upgrade',
  ], 'vendored tool list changed')
  const executeTool = tools.find(tool => tool.name === 'ctx_execute')
  assert.match(
    executeTool.inputSchema.properties.summary.description ?? '',
    /^Boolean, not a string/,
    'ctx_execute summary parameter must explain that it is a boolean',
  )
  assert.match(
    executeTool.inputSchema.properties.background.description ?? '',
    /^Boolean, not a string/,
    'ctx_execute background parameter must explain that it is a boolean',
  )
  const badCall = await client.callTool(
    'ctx_execute',
    { language: 'shell', code: 'echo vendor-check', summary: 'true' },
    new AbortController().signal,
  )
  assert.equal(badCall.isError, true, 'a quoted boolean must be rejected')
  assert.match(
    badCall.content?.[0]?.text ?? '',
    /pass a JSON boolean: true or false, not a quoted string/,
    'the error must carry the boolean fix hint',
  )
  assert.match(
    badCall.content?.[0]?.text ?? '',
    /summary:true/,
    'the corrected call must repair a quoted boolean',
  )
  const executeProps = executeTool.inputSchema.properties
  assert.match(
    executeProps.language.description ?? '',
    /^Runtime name only/,
    'ctx_execute language must say it is a runtime name only',
  )
  assert.match(
    executeProps.code.description ?? '',
    /command or script text/,
    'ctx_execute code must say it holds the command or script text',
  )
  const missingCode = await client.callTool(
    'ctx_execute',
    { language: 'shell' },
    new AbortController().signal,
  )
  assert.equal(missingCode.isError, true, 'a missing required argument must be rejected')
  const missingText = missingCode.content?.[0]?.text ?? ''
  assert.match(missingText, /code: missing/, 'missing code must be named')
  assert.match(missingText, /Example \(replace the example values with your own\)/, 'a missing argument gets an example, not a fabricated correct call')
  assert.doesNotMatch(missingText, /Correct call:/, 'missing arguments must not be presented as a corrected call')
  const misplaced = await client.callTool(
    'ctx_execute',
    { language: 'cd /tmp && git show --stat HEAD | head -5' },
    new AbortController().signal,
  )
  assert.equal(misplaced.isError, true, 'a command in language must be rejected')
  const misplacedText = misplaced.content?.[0]?.text ?? ''
  assert.match(misplacedText, /"language" must be a runtime name/, 'the swap must be explained')
  assert.ok(
    misplacedText.includes('ctx_execute({language:"shell",code:"cd /tmp && git show --stat HEAD | head -5"})'),
    'the misplaced command is moved from language into code',
  )
  const batchTool = tools.find(tool => tool.name === 'ctx_batch')
  assert.match(
    batchTool.inputSchema.properties.queries.description ?? '',
    /combined output/,
    'ctx_batch queries must explain that they are answered from the command output',
  )
  const indexTool = tools.find(tool => tool.name === 'ctx_index')
  assert.match(
    indexTool.inputSchema.properties.path.description ?? '',
    /file or folder/,
    'ctx_index path must explain what can be indexed',
  )
  const searchTool = tools.find(tool => tool.name === 'ctx_search')
  assert.match(
    searchTool.inputSchema.properties.scope.description ?? '',
    /worktree \(default\)/,
    'ctx_search scope must explain its options and default',
  )
  const purgeTool = tools.find(tool => tool.name === 'ctx_purge')
  assert.deepEqual(Object.keys(purgeTool.inputSchema.properties).sort(), ['project', 'session', 'source'], 'ctx_purge schema changed')
  assert.equal(purgeTool.inputSchema.additionalProperties, false, 'ctx_purge must reject unknown arguments')
  console.log(`vendor adapter OK: ${names.length} tools`)
} finally {
  client.shutdown()
}
