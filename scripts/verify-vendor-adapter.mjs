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
  const purgeTool = tools.find(tool => tool.name === 'ctx_purge')
  assert.deepEqual(Object.keys(purgeTool.inputSchema.properties).sort(), ['project', 'session', 'source'], 'ctx_purge schema changed')
  assert.equal(purgeTool.inputSchema.additionalProperties, false, 'ctx_purge must reject unknown arguments')
  console.log(`vendor adapter OK: ${names.length} tools`)
} finally {
  client.shutdown()
}
