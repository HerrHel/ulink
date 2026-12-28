// Node 24+。直接运行客户端调度器，所有远端返回和延迟均由本机合成。
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import { createSyncTraffic } from '../src/composables/domain/syncTraffic.ts'

const seconds = Number(process.env.LV_TRAFFIC_SECONDS || 88200)
assert(Number.isInteger(seconds) && seconds > 0 && seconds <= 172800 && globalThis.gc)
const gate = createSyncTraffic()
const kinds = ['inventory', 'pull', 'confirm', 'write']
let activeMs = 0, cycles = 0, busy = 0, peak = 0, skips = 0
let previous = performance.now(), sampleAt = 0, running = 0
const heap = []
while (activeMs < seconds * 1000) {
  const overload = cycles % 300 === 0
  const batch = Array.from({ length: 32 }, (_, i) => gate.run(kinds[i % 4], async () => {
    peak = Math.max(peak, ++running)
    await delay(2 + i % 5)
    running--
    return { error: overload && i === 0 ? { code: '429' } : null }
  }))
  const results = await Promise.allSettled(batch)
  for (const r of results) {
    if (r.status === 'rejected') {
      assert(overload && r.reason.message === '503 sync busy')
      skips++
    } else if (r.value.error) {
      assert(overload && r.value.error.code === '429')
      busy++
    }
  }
  const { active, waiting, limit } = gate.snapshot()
  assert(active === 0 && waiting === 0 && running === 0 && peak <= 8 && limit >= 1 && limit <= 8)
  cycles++
  await delay(100)
  const now = performance.now()
  if (now - previous < 5000) activeMs += now - previous
  previous = now
  if (activeMs >= sampleAt || activeMs >= seconds * 1000) {
    globalThis.gc()
    const mem = process.memoryUsage()
    const heapMiB = Math.round(mem.heapUsed / 104857.6) / 10
    heap.push(heapMiB)
    console.log(JSON.stringify({ activeMs, cycles, busy, skips, peak, heapMiB, rssMiB: Math.round(mem.rss / 1048576) }))
    sampleAt = activeMs + 60000
  }
}
const median = a => a.sort((a,b) => a-b)[Math.floor(a.length/2)]
const drift = heap.length > 12 ? median(heap.slice(-5)) - median(heap.slice(2,7)) : null
assert(drift == null || drift < 8)
assert(busy > 0 && skips > 0)
console.log(JSON.stringify({ passed: true, activeMs, attempts: cycles * 32, busy, skips, peak, drift }))
