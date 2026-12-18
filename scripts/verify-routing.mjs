#!/usr/bin/env node
/**
 * 路由判定回归: 汇总类放行 / 流式命令拦截 / 单文件与多文件 cat 区分 /
 * 引号路径 / curl-wget argv / Python 脚本安全判定。
 * 不依赖 DSH 运行时。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installBashRoutingGuard, isFloodingSegment, isSafeCurlWget } from '../lib/types/routing.js'

const cases = [
  ['du -sh .', false],
  ['du .', true],
  ['df -h', false],
  ['df', false],
  ['tail -f log', true],
  ['tail log', false],
  ['journalctl -u svc -f', true],
  ['journalctl -u svc -n 20', false],
  ['cat a b', true],
  ['cat package.json', false],
  ['cat', true],
  ['wc -l a b', false],
  ['find . -name x', true],
  ['git show HEAD --stat', false],
  ['git diff --numstat', false],
  ['git log --stat', true],
  ['cat "file with space.log"', false],
  ['cat "a b.log" "c d.log"', true],
  ['bat "file with space.log"', false],
  ['git commit -q -m "msg: grep -rn TODO . | head"', false],
]

let failed = 0
for (const [cmd, expect] of cases) {
  const got = isFloodingSegment(cmd)
  if (got !== expect) {
    failed += 1
    console.error('FAIL ' + cmd + ': expect ' + expect + ', got ' + got)
  }
}

const curlCases = [
  ['curl -sLo /tmp/x https://example.com', true],
  ['curl --silent --output=/tmp/x https://example.com', true],
  ['curl -s -o - https://example.com', false],
  ['curl -s -v -o /tmp/x https://example.com', false],
  ['curl -s -o "/tmp/a b" https://example.com', true],
  ['curl -s -o /dev/stdout https://example.com', false],
  ['curl -s --trace /tmp/t https://example.com', false],
  ['wget -qO /tmp/x https://example.com', true],
  ['wget -qO- https://example.com', false],
  ['git commit -m "msg: curl -o URL"', true],
]
for (const [cmd, expect] of curlCases) {
  const got = isSafeCurlWget(cmd)
  if (got !== expect) {
    failed += 1
    console.error('FAIL curl ' + cmd + ': expect ' + expect + ', got ' + got)
  }
}

const routeDir = mkdtempSync(join(tmpdir(), 'dsh-route-'))
const smallFile = join(routeDir, 'small.txt')
writeFileSync(smallFile, 'hello\n')
writeFileSync(join(routeDir, 'rel.txt'), 'hello\n')
const subDir = join(routeDir, 'sub')
mkdirSync(subDir)
writeFileSync(join(subDir, 'rel.txt'), 'hello\n')
const relativeReadScript = name => [
  "python3 - <<'PY'",
  `p = ${JSON.stringify(name)}`,
  's = open(p).read()',
  'print(s[:5])',
  'PY',
].join('\n')
const cdSmall = `cd ${JSON.stringify(routeDir)} && ${relativeReadScript('rel.txt')}`
const cdMissing = `cd ${JSON.stringify(routeDir)} && ${relativeReadScript('missing.txt')}`
const cdChainedSmall = `cd ${JSON.stringify(routeDir)} && cd sub && ${relativeReadScript('rel.txt')}`
const cdChainedMissing = `cd ${JSON.stringify(routeDir)} && cd sub && ${relativeReadScript('missing.txt')}`
const patchScript = [
  "python3 - <<'PY'",
  `p = ${JSON.stringify(smallFile)}`,
  "s = open(p, encoding='utf-8').read()",
  "s = s.replace('hi', 'hi')",
  "open(p, 'w', encoding='utf-8').write(s)",
  "print('patched')",
  'PY',
].join('\n')
const leakScript = patchScript.replace("print('patched')", 'print(s)')
const loopScript = patchScript.replace("print('patched')", 'for line in s.splitlines(): print(line)')

const scriptCases = [
  [patchScript, false],
  [leakScript, true],
  [loopScript, true],
  [cdSmall, false],
  [cdMissing, true],
  [cdChainedSmall, false],
  [cdChainedMissing, true],
  ["python3 -c 'print(open(" + JSON.stringify(smallFile) + ").read()[:200])'", false],
  ["python3 -c 'print(open(" + JSON.stringify(smallFile) + ").read())'", true],
]
for (const [cmd, expect] of scriptCases) {
  const got = isFloodingSegment(cmd)
  if (got !== expect) {
    failed += 1
    console.error('FAIL script ' + cmd + ': expect ' + expect + ', got ' + got)
  }
}

let guardHandler
installBashRoutingGuard({ guard(handler) { guardHandler = handler; return () => undefined } })
const guardCases = [
  ['git commit -q -m "msg: curl -o URL 说明"', false],
  ['echo "x; curl -s URL"', false],
  ['curl -sLo /tmp/x https://example.com', false],
  ['curl -s -o - https://example.com', true],
  ['curl -s -v -o /tmp/x https://example.com', true],
  [patchScript, false],
  [leakScript, true],
  [loopScript, true],
  [cdSmall, false],
  [cdMissing, true],
  [cdChainedSmall, false],
  [cdChainedMissing, true],
  ["python3 -c 'print(open(" + JSON.stringify(smallFile) + ").read()[:200])'", false],
  ["python3 -c 'print(open(" + JSON.stringify(smallFile) + ").read())'", true],
]
try {
  for (const [cmd, expect] of guardCases) {
    const got = guardHandler({ name: 'bash', arguments: { command: cmd } }) !== undefined
    if (got !== expect) {
      failed += 1
      console.error('FAIL guard ' + cmd + ': expect ' + expect + ', got ' + got)
    }
  }
} finally {
  rmSync(routeDir, { recursive: true, force: true })
}

assert.equal(failed, 0, failed + ' case(s) failed')
console.log('routing assertions pass (' + (cases.length + curlCases.length + scriptCases.length + guardCases.length) + ')')
