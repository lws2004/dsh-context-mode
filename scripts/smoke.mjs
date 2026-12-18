import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import Skills from '@deepseek-ai/dsh-skill'
import * as plugin from '../lib/types/index.js'
import { __spillRecordsForTests, installOutputContainment } from '../lib/types/output-containment.js'
import { classify, installPrecompactArchive, isInjectedContext, statesAConcreteValue } from '../lib/types/precompact.js'
import { heredocBody, isFloodingSegment, isSafeCurlWget, scriptRisk, stripQuotedContent } from '../lib/types/routing.js'

const storageDir = mkdtempSync(join(tmpdir(), 'dsh-context-mode-smoke-'))
const ctx = new Context()
ctx.logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined }

try {
  new SessionProjectionRegistry(ctx, {})
  new SystemPrompt(ctx, SystemPrompt.Config({}))
  new Skills(ctx, Skills.Config({}))
  new Tools(ctx, Tools.Config({}))
  ctx.tools.setRoot(new NativeToolRegistry())

  // Agent-MCP-style tools are registered by another provider; the plugin must
  // discover them by raw-name suffix, not register its own.
  const fakeTool = { name: 'mcp__magpie__context-mode__ctx_index', description: 'index', parameters: { type: 'object', properties: {} }, output: { schema: { type: 'string' }, render: () => [] }, execute: async () => ({ text: 'ok' }) }
  const unregister = ctx.tools.register(fakeTool)
  const resolveCtx = new Context()
  const warned = []
  resolveCtx.logger = { debug: () => undefined, info: () => undefined, warn: m => warned.push(String(m)), error: () => undefined }
  const resolver = plugin.createToolResolver(resolveCtx, ctx.tools)
  assert.equal(resolver.resolve('ctx_index'), 'mcp__magpie__context-mode__ctx_index', 'discovers prefixed tool by raw-name suffix')
  assert.equal(resolver.resolve('ctx_search'), undefined, 'unregistered tool resolves undefined')
  // cache reuse: unregister then resolve still returns cached name until invalidation
  unregister()
  assert.equal(resolver.resolve('ctx_index'), 'mcp__magpie__context-mode__ctx_index', 'cached across calls')
  resolver.invalidate()
  assert.equal(resolver.resolve('ctx_index'), undefined, 'invalidate rescans')
  resolver.warnMissing('ctx_index')
  resolver.warnMissing('ctx_index')
  assert.equal(warned.filter(w => w.includes('not provided')).length, 1, 'missing tool warns once (deduped)')
  resolver.dispose()
  const keepTool = ctx.tools.register(fakeTool)
  const bridgeFiber = ctx.plugin(plugin, { disabledTools: ['ctx_doctor', 'ctx_insight', 'ctx_purge', 'ctx_resume', 'ctx_stats', 'ctx_upgrade'] })

  await bridgeFiber.await()
  const routing = await ctx.get('systemPrompt').assemble({})
  const section = routing.sections.find(s => s.name === 'dsh-context-mode:routing')
  assert.ok(section?.text.includes('Route by output uncertainty'), 'routing guidance injected')
  const registeredSkills = ctx.get('skills')
  const skillNames = (await registeredSkills.list()).map(s => s.name)
  assert.deepEqual(skillNames.filter(n => n === 'context-mode' || n.startsWith('ctx-')).sort(), ['context-mode', 'ctx-index', 'ctx-search'], 'daily skills by default')

  // classification
  const archived = classify([
    { type: 'user/message', seq: 0, data: { content: '不要用 Redis' } },
    { type: 'tool/result', seq: 1, data: { name: 'ctx_execute', message: { content: [{ type: 'text', text: '87 failed' }] } } },
    { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: '让我搜索代码库' }] } } },
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: '根因是配置，上限为 5' }] } } },
  ])
  assert.deepEqual(archived.map(l => l.layer), ['constraint', 'finding', 'narrative', 'finding'])
  assert.equal(statesAConcreteValue('我需要检查一下配置文件'), false)
  assert.equal(statesAConcreteValue('根因是连接池耗尽'), true)
  assert.equal(isInjectedContext('<current_runtime_context>\nx\n</current_runtime_context>'), true)
  assert.equal(isInjectedContext('请解释一下 <active_memory> 标签'), false)

  // routing guards
  assert.equal(stripQuotedContent("gh issue list --search 'curl wget'").includes('curl'), false)
  assert.equal(scriptRisk('print(1)'), undefined)
  assert.ok(scriptRisk('import os\nos.walk(...)') === 'directory traversal')
  assert.equal(isFloodingSegment('tail -f /var/log/x', [/.*/], []), true)
  assert.equal(isSafeCurlWget('curl -s -o /tmp/x.json http://x'), true)
  assert.ok(heredocBody('python <<EOF\nprint(1)\nEOF')?.includes('print(1)'))

  // containment spill
  const spillDir = mkdtempSync(join(tmpdir(), 'dsh-cm-spill-'))
  let indexed = 0
  const cctx = new Context()
  cctx.logger = ctx.logger
  const un = installOutputContainment(cctx, { maxResultBytes: 50, spillDir, index: async () => { indexed += 1 } })
  assert.equal(typeof un, 'function')
  un()
  rmSync(spillDir, { recursive: true, force: true })

  // precompact archive via injected index callback
  const indexedPaths = []
  const pctx = new Context()
  pctx.logger = ctx.logger
  const pd = installPrecompactArchive(pctx, { enabled: true }, { index: async (p) => { indexedPaths.push(readFileSync(p, 'utf8')) } })
  const sess = { id: 'probe', seq: 7, snapshotEvents: () => [] }
  pctx.emit('session/event', sess, { type: 'user/message', seq: 7, data: { content: 'first answer' } })
  pctx.emit('session/event', sess, { type: 'compaction/start', seq: 7 })
  await new Promise(r => setTimeout(r, 30))
  pd()
  assert.ok(indexedPaths.some(t => t.includes('first answer')), 'archive reached injected index callback')

  keepTool()
  console.log('dsh-context-mode smoke passed')
} finally {
  rmSync(storageDir, { recursive: true, force: true })
}