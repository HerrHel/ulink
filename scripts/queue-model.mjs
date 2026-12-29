// 本机容量报告上的恒定服务速率模型，不访问网络，不代表真实服务端延迟。
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

const file = resolve(import.meta.dirname, '../node_modules/.cache/ulink-pg/capacity-http.json')
const report = JSON.parse(readFileSync(file, 'utf8'))
const base = report.results.find(r => r.total === 100000 && r.pass)
assert(base && base.verified === 10000 && base.tps > 0 && base.elapsedMs > base.barrierMs,
  '请先运行 npm run test:capacity -- --http')
const n = base.total
const eligible = Math.ceil(n * .95)
const rate = base.tps
console.log('历史样本 UTC', report.at, '本机全程平均请求/秒', rate)
console.table([2, 5, 10, 20, 30].map(s => ({
  '同时到达后 P95 目标秒': s,
  '从零时刻处理所需最低平均请求/秒': Math.ceil(eligible / s),
  '含原始到齐屏障所需放行后请求/秒': s * 1000 > base.barrierMs ?
    Math.ceil(eligible * 1000 / (s * 1000 - base.barrierMs)) : null,
})))
// 轮询起点按均匀分布的分位点展开，单请求模型不含认证、并行 SQL 等额外工作。
// 同时报告从最初唤醒算起的完成时间，避免仅移动排队位置就算提速。
const result = []
for (const spread of [0, 15, 30, 45, 60]) {
  let finish = 0, p95 = 0, worst = 0
  for (let i = 0; i < n; i++) {
    const arrival = i * spread / n
    const start = Math.max(arrival, finish)
    worst = Math.max(worst, start - arrival)
    finish = start + 1 / rate
    if (i + 1 === eligible) p95 = finish
  }
  assert(finish >= n / rate - .00001)
  result.push({ '错峰窗口秒': spread, '均匀到达请求/秒': spread ? Math.ceil(n / spread) : null,
    '最长服务器排队秒': +worst.toFixed(2), '从唤醒算起 P95 秒': +p95.toFixed(2) })
}
console.table(result)
