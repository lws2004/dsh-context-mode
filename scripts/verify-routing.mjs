#!/usr/bin/env node
/**
 * 路由判定回归: 汇总类放行 / 流式命令拦截 / 单文件与多文件 cat 区分。
 * 只断言 isFloodingSegment 的判定, 不依赖 DSH 运行时。
 */
import assert from 'node:assert/strict'
import { isFloodingSegment } from '../lib/types/routing.js'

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
]

let failed = 0
for (const [cmd, expect] of cases) {
  const got = isFloodingSegment(cmd)
  if (got !== expect) {
    failed += 1
    console.error('FAIL ' + cmd + ': expect ' + expect + ', got ' + got)
  }
}
assert.equal(failed, 0, failed + ' case(s) failed')
console.log('routing assertions pass (' + cases.length + ')')
