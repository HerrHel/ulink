import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareCounters, observeSync } from './sync-observer.mjs'

test('计数重置不产生伪增量，HOT 更新单独扣除', () => {
  const prev = { reset: 'a', tables: { bookmarks: [1, 2, 10, 2, 8] } }
  const now = { reset: 'a', tables: { bookmarks: [3, 5, 20, 6, 2] } }
  assert.deepEqual(compareCounters(prev, now), { bookmarks: { scanned: 2, indexScans: 3, updates: 10, nonHot: 6 } })
  assert.deepEqual(compareCounters(now, prev), {})
  assert.deepEqual(compareCounters(prev, { ...now, reset: 'b' }), {})
})

test('差量计时逐次保存，慢查询采样一小时内不重复请求', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ulink-observe-'))
  try {
    let calls = 0
    const alerts = []
    const query = sql => {
      assert.match(sql, /^SELECT /)
      calls++
      return JSON.stringify({ activeSlow: 1, tables: { a: [], b: [], c: [], d: [] } })
    }
    for (const duration of [1200, 20]) observeSync(dir, query, duration, m => alerts.push(m))
    assert.equal(calls, 1)
    assert.equal(alerts.length, 2)
    const data = JSON.parse(readFileSync(join(dir, 'sync-observations.json'), 'utf8'))
    assert.deepEqual(data.map(r => r.checkpointMs), [1200, 20])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
