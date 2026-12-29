import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { setTimeout as pause } from 'node:timers/promises'

const probes = [
  ['/version.json', 3000, 200, text => /^[0-9a-f]{40}$/.test(JSON.parse(text).commit)],
  ['/app', 4000, 200, text => /id=["']app["']/.test(text)],
  ['/kb-api/health', 5000, 200, text => {
    const r = JSON.parse(text)
    return r.ok === true && r.service === 'ulink-kb'
  }],
  ['/kb-api/v1/categories', 5000, 401, () => true],
]

export async function observe(fetcher = fetch, wait = pause, clock = () => performance.now()) {
  const rows = []
  for (let i = 0; i < 3; i++) {
    if (i) await wait(2500)
    const samples = await Promise.all(probes.map(async ([path, budget, status, check]) => {
      const start = clock()
      let code = 0
      let first = null
      let valid = false
      let complete = false
      try {
        const response = await fetcher('https://ulink.ren' + path, {
          redirect: 'manual', signal: AbortSignal.timeout(12000),
        })
        first = Math.round(clock() - start)
        code = response.status
        if (code === status && status === 200) {
          valid = check(await response.text())
          complete = true
        }
        else {
          await response.body?.cancel()
          valid = code === status
        }
      } catch { /* 仅记录状态和时间，不记录响应体、请求头或异常详情。 */ }
      const ms = Math.round(clock() - start)
      return { path, code, first, ms, valid, complete, slow: ms > budget, budget }
    }))
    rows.push(...samples)
  }
  const failures = []
  for (const [path] of probes) {
    const group = rows.filter(r => r.path === path)
    if (group.filter(r => !r.valid || r.slow).length >= 2 ||
        group.some(r => path === '/kb-api/v1/categories' && r.code >= 200 && r.code < 300)) failures.push(path)
  }
  return { rows, failures }
}

export function brokenEntry(rows) {
  const app = rows.filter(r => r.path === '/app')
  return app.length === 3 && app.every(r => r.code === 200 && r.complete && !r.valid)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { rows, failures } = await observe()
  const report = [
    '## 与链生产探测（毫秒）',
    '|路径|HTTP|收到响应头|总耗时|上限|结果|',
    '|---|---|---|---|---|---|',
    ...rows.map(r => `|${r.path}|${r.code || '无响应'}|${r.first ?? '-'}|${r.ms}|${r.budget}|${!r.valid ? '异常' : r.slow ? '超时' : '正常'}|`),
  ].join('\n') + '\n'
  console.log(report)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report)
  for (const path of failures) console.error('::error::生产探测异常 ' + path)
  if (process.env.GITHUB_OUTPUT && brokenEntry(rows)) appendFileSync(process.env.GITHUB_OUTPUT, 'broken=true\n')
  if (failures.length) process.exitCode = 1
}
