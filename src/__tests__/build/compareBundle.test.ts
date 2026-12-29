/** 包体增量对比：预算留了余量，靠它看住每次涨了多少。 */
import { describe, expect, it } from 'vitest'
// @ts-expect-error CI 脚本是纯 JS，无类型声明
import { compareBundle } from '../../../scripts/compare-bundle.mjs'

const KB = 1024
const report = (entry: number, total: number, chunks: Record<string, number>) => ({
  entries: [{ entry: 'app', jsGzip: entry * KB }],
  totalJsGzip: total * KB,
  chunks: Object.entries(chunks).map(([name, gzip]) => ({ name, gzip: gzip * KB })),
})

describe('compareBundle', () => {
  it('小幅变化只列出，不提醒', () => {
    const r = compareBundle(report(275, 1117, { app: 60, old: 2 }), report(276, 1116, { app: 61 }))
    expect(r.warnings).toEqual([])
    expect(r.lines.join('\n')).toContain('| 首屏 app | 275.0KB | 276.0KB | +1.0KB |')
    expect(r.lines.join('\n')).toContain('| 全部 JS | 1117.0KB | 1116.0KB | −1.0KB |')
    expect(r.lines.at(-1)).toBe('变化较大的分包：old −2.0KB、app +1.0KB')
  })

  it('单次涨得多：首屏与总量各自提醒', () => {
    const r = compareBundle(report(275, 1117, {}), report(279, 1140, {}))
    expect(r.warnings).toHaveLength(2)
    expect(r.warnings[0]).toContain('首屏 app 比 main 多了 4.0KB')
  })
})
