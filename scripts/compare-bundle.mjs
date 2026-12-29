/**
 * 包体增量：对比 main 上次构建与本次构建的包体报告（build/plugins/bundleBudget.ts 产出）。
 * 用法：node scripts/compare-bundle.mjs <上次报告> <本次报告>
 * 只提醒不拦：硬上限由 build/bundle-budget.json 判定。CI 里同时写进运行摘要。
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** 单次涨幅超过这些值就提醒（gzip 字节） */
export const WARN = { entry: 3 * 1024, total: 15 * 1024 }

const kb = (n) => `${(n / 1024).toFixed(1)}KB`
const diff = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${kb(Math.abs(n))}`
/** 按分包名汇总：文件名里的 hash 每次都变，同名分包可能不止一个 */
const byName = (report) => report.chunks.reduce((m, c) => m.set(c.name, (m.get(c.name) ?? 0) + c.gzip), new Map())

export function compareBundle(base, now) {
  const rows = now.entries.map((e) => {
    const old = base.entries.find((b) => b.entry === e.entry)
    return { label: `首屏 ${e.entry}`, old: old?.jsGzip ?? 0, now: e.jsGzip, limit: WARN.entry }
  })
  rows.push({ label: '全部 JS', old: base.totalJsGzip, now: now.totalJsGzip, limit: WARN.total })
  const [a, b] = [byName(base), byName(now)]
  const chunks = [...new Set([...a.keys(), ...b.keys()])]
    .map((name) => ({ name, delta: (b.get(name) ?? 0) - (a.get(name) ?? 0) }))
    .filter((c) => Math.abs(c.delta) >= 512)
    .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta))
    .slice(0, 8)
  return {
    lines: [
      '| 包体（gzip） | main | 本次 | 变化 |', '|---|---|---|---|',
      ...rows.map((r) => `| ${r.label} | ${kb(r.old)} | ${kb(r.now)} | ${diff(r.now - r.old)} |`),
      ...(chunks.length ? ['', `变化较大的分包：${chunks.map((c) => `${c.name} ${diff(c.delta)}`).join('、')}`] : []),
    ],
    warnings: rows.filter((r) => r.now - r.old > r.limit)
      .map((r) => `${r.label} 比 main 多了 ${kb(r.now - r.old)}，请确认能否改为用到才加载`),
  }
}

function main([basePath, nowPath]) {
  const now = JSON.parse(readFileSync(nowPath, 'utf8'))
  if (!basePath || !existsSync(basePath)) {
    console.log('::notice::没有取到 main 上次的包体报告，本次不对比')
    return
  }
  const { lines, warnings } = compareBundle(JSON.parse(readFileSync(basePath, 'utf8')), now)
  console.log(lines.join('\n'))
  for (const w of warnings) console.log(`::warning::${w}`)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
