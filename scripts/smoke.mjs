import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import Skills from '@deepseek-ai/dsh-skill'
import * as plugin from '../lib/types/index.js'
import { __spillRecordsForTests, installOutputContainment } from '../lib/types/output-containment.js'
import { classify, installPrecompactArchive, isInjectedContext, statesAConcreteValue } from '../lib/types/precompact.js'
import { heredocBody, isFloodingSegment, isSafeCurlWget, scriptRisk, stripQuotedContent } from '../lib/types/routing.js'

const storageDir = mkdtempSync(join(tmpdir(), 'dsh-context-mode-smoke-'))
const ctx = new Context()
ctx.logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: message => console.error(String(message)),
  error: message => console.error(String(message)),
}

const fibers = []
try {
  // cordis registers a Service on the ctx passed to its constructor;
  // ctx.plugin() mounts it on a child fiber that sibling plugins cannot see.
  // Config() normalises schemastery defaults; a raw {} leaves .get() missing.
  new SessionProjectionRegistry(ctx, {})
  new SystemPrompt(ctx, SystemPrompt.Config({}))
  new Skills(ctx, Skills.Config({}))
  new Tools(ctx, Tools.Config({}))
  ctx.tools.setRoot(new NativeToolRegistry())

  const bridgeFiber = ctx.plugin(plugin, {
    projectDir: process.cwd(),
    storageDir,
    handshakeTimeoutMs: 10_000,
  })
  fibers.push(bridgeFiber)
  await bridgeFiber.await()

  const tools = ctx.get('tools')
  assert.ok(tools, 'tools service is mounted')
  const definitions = tools.getAll()
  const names = definitions.map(tool => tool.name)
  assert.ok(names.includes('ctx_execute'), 'ctx_execute is registered')
  assert.ok(names.includes('ctx_search'), 'ctx_search is registered')
  assert.deepEqual(names.filter(name => name.startsWith('ctx_')).sort(), ['ctx_batch', 'ctx_execute', 'ctx_index', 'ctx_search'], 'daily context-mode tools are registered')
  for (const hidden of ['ctx_doctor', 'ctx_purge', 'ctx_resume', 'ctx_stats', 'ctx_upgrade']) {
    assert.equal(names.includes(hidden), false, `${hidden} is off by default`)
  }
  const schemas = definitions
  const executeSchema = schemas.find(tool => tool.name === 'ctx_execute')
  assert.ok(
    executeSchema?.description?.includes('prints only the answer'),
    'ctx_execute keeps the upstream think-in-code contract',
  )
  assert.match(
    executeSchema?.parameters?.properties?.summary?.description ?? '',
    /^Boolean, not a string/,
    'ctx_execute summary parameter says it is a boolean',
  )
  assert.match(
    executeSchema?.parameters?.properties?.background?.description ?? '',
    /^Boolean, not a string/,
    'ctx_execute background parameter says it is a boolean',
  )
  const batchSchema = schemas.find(tool => tool.name === 'ctx_batch')
  assert.ok(batchSchema, 'ctx_batch is registered with the upstream v2 name')
  const registeredSkills = ctx.get('skills')
  const skillNames = (await registeredSkills.list()).map(skill => skill.name)
  assert.deepEqual(
    skillNames.filter(name => name === 'context-mode' || name.startsWith('ctx-')).sort(),
    ['context-mode', 'ctx-index', 'ctx-search'],
    'only daily skills are registered by default',
  )
  const routing = await ctx.get('systemPrompt').assemble({})
  const routingSection = routing.sections.find(section => section.name === 'dsh-context-mode:routing')
  assert.ok(routingSection?.text.includes('Route by output uncertainty'), 'routing section is injected into the system prompt')

  // PTC mode: the plugin detects the runtime service and skips active routing
  // guidance. This checks the detection branch in isolation.
  const ptcCtx = new Context()
  ptcCtx.provide('ptcRuntime', {})
  assert.notEqual(ptcCtx.get('ptcRuntime', false), undefined, 'PTC runtime service is detectable')
  const schedulingSignal = new AbortController().signal
  const pipeline = new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.get('tools').get(name, scope) })
  assert.equal(pipeline.executionMode({
    callId: 'dsh-context-mode-parallel-smoke',
    name: 'ctx_execute',
    arguments: { language: 'javascript', code: 'console.log(1)' },
    signal: schedulingSignal,
  }).kind, 'parallel', 'ctx_execute permits parallel scheduling')
  assert.equal(pipeline.executionMode({
    callId: 'dsh-context-mode-exclusive-smoke',
    name: 'ctx_purge',
    arguments: {},
    signal: schedulingSignal,
  }).kind, 'exclusive', 'ctx_purge remains exclusive')

  assert.equal(stripQuotedContent("gh issue list --search 'curl wget'").includes('curl'), false, 'quoted routing text is ignored')

  assert.equal(scriptRisk('print(1)'), undefined, 'plain one-liner has no bulk risk')
  assert.equal(scriptRisk('for (let i = 0; i < 3; i++) console.log(i)'), undefined, 'plain loop has no bulk risk')
  assert.equal(scriptRisk('while (true) { x++ }'), undefined, 'loop without IO has no bulk risk')
  assert.equal(scriptRisk('for (const f of fs.readdirSync(".")) console.log(f)'), 'directory traversal', 'loop with directory reads is risky')
  assert.equal(scriptRisk('const files = fs.readdirSync("."); for (const f of files) console.log(f)'), 'directory traversal', 'bulk source outside loop is still risky')
  assert.equal(scriptRisk('for (let i = 0; i < 3; i++) { const x = i * i; console.log(x) }'), undefined, 'computation loop stays allowed')
  assert.equal(scriptRisk("import os; print(list(os.walk('.')))"), 'directory traversal', 'directory traversal is risky')
  assert.equal(scriptRisk("import os\nprint(1)"), 'directory traversal', 'import os is a filesystem-risk signal')
  assert.equal(heredocBody("python3 <<'PY'\nimport os\nprint(1)\nPY"), 'import os\nprint(1)', 'heredoc body is extracted')
  assert.equal(isFloodingSegment("python3 <<'PY'\nimport os\nprint(1)\nPY"), true, 'risky heredoc is routed before quote stripping')
  assert.equal(isFloodingSegment('git log --oneline | sort'), true, 'sort does not narrow an unbounded stream')
  assert.equal(isFloodingSegment('git log --oneline | uniq'), true, 'uniq does not narrow an unbounded stream')

  const readmeText = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  for (const stalePhrase of ['Freehand', 'concurrency parameter', 'sort/uniq']) {
    assert.equal(readmeText.includes(stalePhrase), false, `README avoids ${stalePhrase}`)
  }

  const routingText = plugin.ROUTING_TEXT
  for (const toolName of ['ctx_execute', 'ctx_batch', 'ctx_index', 'ctx_search']) {
    assert.ok(routingText.includes(toolName), `ROUTING_TEXT mentions ${toolName}`)
  }
  for (const staleName of ['ctx_execute_file', 'ctx_batch_execute', 'ctx_fetch_and_index']) {
    assert.equal(routingText.includes(staleName), false, `ROUTING_TEXT avoids ${staleName}`)
  }
  const skillText = readFileSync(new URL('../skills/context-mode/SKILL.md', import.meta.url), 'utf8')
  for (const staleName of ['ctx_execute_file', 'ctx_batch_execute', 'ctx_fetch_and_index']) {
    assert.equal(skillText.includes(staleName), false, `context-mode skill avoids ${staleName}`)
  }
  assert.equal(isSafeCurlWget('curl -s -o /tmp/context-mode.json https://example.com'), true, 'silent file curl remains available')
  assert.equal(isSafeCurlWget('curl https://example.com'), false, 'stdout curl is rejected')

  for (const command of [
    'npm test',
    'pytest -q',
    'go test ./...',
    'git log --oneline',
    'git diff HEAD~5',
    'gh pr list',
    'kubectl get pods',
    'docker ps -a',
    'aws s3 ls',
    'psql -c "select 1"',
    'node -e "console.log(require(\'fs\').readdirSync(\'.\'))"',
  ]) {
    assert.equal(isFloodingSegment(command), true, `${command} is routed through context-mode`)
  }

  for (const command of [
    'mkdir -p src/lib',
    'git commit -m "x"',
    'git push origin main',
    'npm install left-pad',
    'cd /tmp',
    'pwd',
    'ls',
    'ls -la',
    'echo hello',
    'kill 1234',
    'npm test > /tmp/test.log',
    'cat app.log | head -20',
    'pnpm run build',
    'npm run custom-task',
    'npm run unknown-script',
    'cargo build',
    'git log --oneline | tail -5',
    'npm view dsh-context-mode version',
    'git log -5 --oneline',
    'git log --max-count=5 --oneline',
    'git diff HEAD~5 -- src/index.ts',
    'git diff --stat',
    'rg TODO src',
    'rg -n TODO src',
    'rg -n --max-count 20 TODO src',
    'fd pattern src',
    'sed -n 1,80p app.log',
    'awk "NR <= 50" app.log',
    'cat package.json',
    'head -100 app.log',
    'tail -n 30 app.log',
    'git status',
    'python3 -c "print(1)"',
    'node -e "console.log(1)"',
  ]) {
    assert.equal(isFloodingSegment(command), false, `${command} stays on Bash`)
  }

  const unregisterBash = tools.register({
    name: 'bash',
    description: 'smoke-test shell',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    execute: async () => 'executed',
  })
  const blockedBatch = await tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'dsh-context-mode-routing-smoke',
      name: 'bash',
      arguments: JSON.stringify({ command: 'curl https://example.com' }),
    }],
    signal: new AbortController().signal,
  })
  const blocked = blockedBatch.results[0]?.result
  assert.equal(blocked?.isError, true, 'unsafe bash routing is blocked')
  unregisterBash()

  // Post-execute containment: an oversized result is shrunk and spilled.
  const spillDir = mkdtempSync(join(tmpdir(), 'dsh-context-mode-spill-'))
  const indexedSources = []
  const containmentDisposer = installOutputContainment(ctx, { maxResultBytes: 1_000, spillDir, queries: ['TAIL-MARKER'], keepTools: ['untouched_big'], index: async (path, source) => { indexedSources.push({ path, source }) } })
  const unregisterBig = tools.register({
    name: 'big_output',
    description: 'smoke-test oversized result',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    execute: async () => `HEAD-MARKER\n${'x'.repeat(20_000)}\nTAIL-MARKER`,
  })
  const containedBatch = await tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'dsh-context-mode-containment-smoke',
      name: 'big_output',
      arguments: '{}',
    }],
    signal: new AbortController().signal,
  })
  const contained = containedBatch.results[0]?.result
  const containedText = contained.content.map(block => block.text).join('')
  assert.equal(contained.isError, false, 'oversized results stay successful')
  assert.ok(containedText.includes('dsh-context-mode] Output was'), 'oversized output is summarized')
  assert.ok(containedText.includes('TAIL-MARKER'), 'matching excerpt includes the relevant marker')
  assert.ok(containedText.length < 12_000, 'oversized output is shrunk below the cap')
  const spills = __spillRecordsForTests()
  assert.ok(spills.length >= 1, 'oversized payload is spilled to disk')
  assert.ok(
    readFileSync(spills.at(-1).path, 'utf8').includes('TAIL-MARKER'),
    'spill file holds the complete payload',
  )
  assert.equal(indexedSources.length, 1, 'oversized output is indexed for search')
  assert.ok(containedText.includes('matching excerpt'), 'semantic matching excerpt is shown')
  assert.ok(containedText.includes('ctx_search'), 'result points to ctx_search')

  const unregisterKept = tools.register({
    name: 'untouched_big',
    description: 'smoke-test kept oversized result',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async () => 'KEEP-' + 'y'.repeat(20_000),
  })
  const keptBatch = await tools.execute({ calls: [{ type: 'tool-call', id: 'dsh-context-mode-keep-smoke', name: 'untouched_big', arguments: '{}' }], signal: new AbortController().signal })
  const keptText = keptBatch.results[0]?.result.content.map(block => block.text).join('')
  assert.ok(keptText.startsWith('KEEP-'), 'kept tools skip result rewriting')
  unregisterKept()
  unregisterBig()
  containmentDisposer()

  // Small results pass through untouched.
  const unregisterSmall = tools.register({
    name: 'small_output',
    description: 'smoke-test small result',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    execute: async () => 'small result body',
  })
  const untouchedBatch = await tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'dsh-context-mode-small-smoke',
      name: 'small_output',
      arguments: '{}',
    }],
    signal: new AbortController().signal,
  })
  const untouched = untouchedBatch.results[0]?.result
  assert.equal(
    untouched.content.map(block => block.text).join(''),
    'small result body',
    'small results are not rewritten',
  )
  unregisterSmall()
  rmSync(spillDir, { recursive: true, force: true })

  // Pre-compaction archiving: every event lands in a layer, and only prose
  // that states a concrete value is promoted out of `narrative`.
  const archived = classify([
    { type: 'user/message', seq: 0, data: { content: '不要用 Redis，我们这环境没有' } },
    { type: 'tool/result', seq: 1, data: { name: 'ctx_execute', message: { content: [{ type: 'text', text: '87 个失败是 connection pool timeout' }] } } },
    { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: '让我先搜索一下代码库，找到所有相关调用点' }] } } },
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: '根因是连接池配置，pool size 上限为 5' }] } } },
  ])
  const layers = archived.map(line => line.layer)
  assert.deepEqual(layers, ['constraint', 'finding', 'narrative', 'finding'], 'events are layered by kind and content')
  assert.ok(archived[0].text.includes('不要用 Redis'), 'user text is archived verbatim')
  assert.ok(archived[2].text.includes('搜索一下代码库'), 'assistant planning prose stays in narrative')
  assert.ok(archived[3].text.includes('上限为 5'), 'assistant prose stating a value is promoted to finding')
  assert.equal(statesAConcreteValue('我需要检查一下配置文件'), false, 'intent prose is not a finding')
  assert.equal(statesAConcreteValue('根因是连接池耗尽'), true, 'stated root cause is a finding')

  // Harness-injected blocks ride on `user/message`, so they must be dropped by
  // content rather than trusted as constraints.
  assert.equal(
    isInjectedContext('<current_runtime_context>\nworkspace-write\n</current_runtime_context>'),
    true,
    'runtime context block is recognized as injected',
  )
  assert.equal(
    isInjectedContext('<active_memory>\nuser: discard injected blocks\n</active_memory>'),
    true,
    'active memory block is recognized as injected',
  )
  assert.equal(
    isInjectedContext('  <system-reminder>\nskills changed\n</system-reminder>'),
    true,
    'system reminder block is recognized as injected',
  )
  assert.equal(
    isInjectedContext('<resume_snapshot>\nearlier turns\n</resume_snapshot>'),
    true,
    'resume snapshot block is recognized as injected',
  )
  assert.equal(
    isInjectedContext('请解释一下 <active_memory> 这个标签是干嘛的'),
    false,
    'a user quoting an injected tag mid-message is still archived',
  )
  assert.equal(isInjectedContext('不要用 Redis'), false, 'ordinary user text is not injected')

  // `textOf` reads text blocks only, so a block's opening tag can be gone by
  // the time the body reaches the classifier. The headings must still match.
  assert.equal(
    isInjectedContext('Current runtime context. This snapshot supersedes earlier runtime-context snapshots.'),
    true,
    'runtime context heading without its tag is recognized as injected',
  )
  assert.equal(
    isInjectedContext('The available skill catalog changed. This complete catalog replaces every earlier list.'),
    true,
    'skill catalog heading without its tag is recognized as injected',
  )
  assert.equal(
    isInjectedContext('We discussed the current runtime context of this session.'),
    false,
    'the heading phrase mid-sentence does not disqualify a real message',
  )

  const filtered = classify([
    { type: 'user/message', seq: 10, data: { content: '不要用 Redis' } },
    { type: 'user/message', seq: 11, data: { content: '<active_memory>\nuser: 不要用 Redis\n</active_memory>' } },
    { type: 'user/message', seq: 12, data: { content: '<current_runtime_context>\npolicy: ask\n</current_runtime_context>' } },
  ])
  assert.deepEqual(
    filtered.map(line => line.layer),
    ['constraint'],
    'injected blocks never reach the constraint layer',
  )
  assert.ok(filtered[0].text.includes('不要用 Redis'), 'the genuine user message survives filtering')
  assert.ok(
    !filtered.some(line => line.text.includes('current_runtime_context')),
    'no runtime snapshot text is archived',
  )

  const attachedInjected = classify([{
    type: 'user/message',
    seq: 13,
    data: {
      content: 'real user question',
      message: { content: [{ type: 'text', text: '<system-reminder>stale policy</system-reminder>' }] },
    },
  }])
  assert.equal(attachedInjected.length, 1, 'the real user question survives extraction')
  assert.ok(!attachedInjected[0].text.includes('stale policy'), 'harness block in message.content is not archived as a user constraint')

  // Off by default only when disabled: the listener must not subscribe.
  const disabledDisposer = installPrecompactArchive(ctx, () => undefined, { enabled: false })
  disabledDisposer()
  const archiveDisposer = installPrecompactArchive(ctx, () => undefined)
  archiveDisposer()

  // Backpressure and content-aware dedup: same seq with different text must be
  // filed once per distinct body, and indexes must not overlap concurrently.
  const indexCalls = []
  let inFlight = 0
  let maxInFlight = 0
  const fakeClient = {
    async callTool(name, args) {
      if (name !== 'ctx_index') return {}
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      indexCalls.push(args.content ?? readFileSync(args.path, 'utf8'))
      await new Promise(resolve => setTimeout(resolve, 2))
      inFlight -= 1
      return {}
    },
  }
  const fakeSession = {
    id: 'probe-session',
    seq: 7,
    snapshotEvents: () => [],
  }
  const probeCtx = new Context()
  probeCtx.logger = ctx.logger
  const probeDisposer = installPrecompactArchive(probeCtx, () => fakeClient)
  for (const body of ['first answer', 'second answer', 'second answer']) {
    probeCtx.emit('session/event', fakeSession, { type: 'user/message', seq: 7, data: { content: body } })
    probeCtx.emit('session/event', fakeSession, { type: 'compaction/start', seq: 7 })
  }
  probeDisposer()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(maxInFlight, 1, 'archive flushes are serialized')
  assert.equal(indexCalls.length, 2, 'same seq with different bodies is archived twice')
  assert.ok(indexCalls.some(text => text.includes('first answer')), 'first body is archived')
  assert.ok(indexCalls.some(text => text.includes('second answer')), 'second body is archived')

  const skills = ctx.get('skills')
  assert.ok(skills, 'skills service is mounted')
  assert.deepEqual(
    (await skills.list()).filter(skill => skill.name === 'context-mode' || skill.name.startsWith('ctx-')).map(skill => skill.name).sort(),
    ['context-mode', 'ctx-index', 'ctx-search'],
    'only daily skills are registered by default',
  )

  const resultBatch = await tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'dsh-context-mode-smoke',
      name: 'ctx_execute',
      arguments: JSON.stringify({ language: 'javascript', code: 'console.log(2 + 2)' }),
    }],
    signal: new AbortController().signal,
  })
  const result = resultBatch.results[0]?.result
  assert.equal(result.isError, false, 'ctx_execute succeeds')
  assert.ok(result.content.some(block => block.type === 'text' && block.text.includes('4')), 'ctx_execute output reaches DSH')

  const badBatch = await tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'dsh-context-mode-smoke-bad-summary',
      name: 'ctx_execute',
      arguments: JSON.stringify({ language: 'shell', code: 'echo 4', summary: 'true' }),
    }],
    signal: new AbortController().signal,
  })
  const bad = badBatch.results[0]?.result
  assert.equal(bad.isError, true, 'ctx_execute rejects a quoted boolean')
  const badText = bad.content.map(block => block.text ?? '').join('\n')
  assert.match(badText, /summary: Invalid input: expected boolean, received string/)
  assert.match(badText, /pass a JSON boolean: true or false, not a quoted string/)
  assert.match(badText, /summary:true/, 'the corrected call repairs the quoted boolean')

  await bridgeFiber.dispose()
  assert.equal(tools.get('ctx_execute'), undefined, 'disposing the plugin unregisters its tools')
  assert.equal((await skills.list()).find(skill => skill.name === 'context-mode'), undefined, 'disposing the plugin unregisters its skill')
  console.log('dsh-context-mode smoke passed')
} finally {
  for (const fiber of fibers.reverse()) {
    if (fiber.state !== 4) await fiber.dispose()
  }
  rmSync(storageDir, { recursive: true, force: true })
}
