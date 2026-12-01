/**
 * 包体硬预算（build/bundleBudget.ts）单测：首屏闭包、三类预算判定、预警与失效覆盖项。
 * 另校验仓库里真实的 build/bundle-budget.json 结构合法，防手改出错导致 CI 构建直接挂。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { evaluateBudget, formatViolation, initialSetOf, type BundleBudget, type ChunkStat } from '../../../build/bundleBudget'

const chunk = (fileName: string, over: Partial<ChunkStat> = {}): ChunkStat => ({
  fileName,
  name: fileName.replace(/^assets\//, '').replace(/-\w+\.js$/, ''),
  isEntry: false,
  imports: [],
  css: [],
  gzip: 1000,
  raw: 3000,
  ...over,
})

// app 入口 → vendor（静态）→ shared（静态）；lazy 只被动态 import，不进首屏
const chunks = [
  chunk('assets/app-A.js', { isEntry: true, imports: ['assets/vendor-B.js'], css: ['assets/app-A.css'], gzip: 5000 }),
  chunk('assets/vendor-B.js', { imports: ['assets/shared-C.js'], gzip: 20000 }),
  chunk('assets/shared-C.js', { imports: ['assets/vendor-B.js'], gzip: 2000 }), // 环引用不应死循环
  chunk('assets/lazy-D.js', { css: ['assets/lazy-D.css'], gzip: 90000 }),
]
const assets = [
  { fileName: 'assets/app-A.css', gzip: 3000, raw: 9000 },
  { fileName: 'assets/lazy-D.css', gzip: 500, raw: 1500 },
]
const budget: BundleBudget = {
  entries: { app: { jsGzip: 30000, cssGzip: 4000, requests: 4 } },
  chunkGzipMax: 50000,
  chunkGzipOverrides: { lazy: 100000 },
  totalJsGzip: 200000,
}

describe('initialSetOf', () => {
  it('只沿静态 import 走，懒加载 chunk 与其 CSS 不计入首屏', () => {
    const byFile = new Map(chunks.map((c) => [c.fileName, c]))
    const set = initialSetOf(chunks[0], byFile)
    expect(set.chunks.map((c) => c.fileName).sort()).toEqual(['assets/app-A.js', 'assets/shared-C.js', 'assets/vendor-B.js'])
    expect(set.css).toEqual(['assets/app-A.css'])
  })
})

describe('evaluateBudget', () => {
  it('全部在预算内 → 无违规', () => {
    const r = evaluateBudget(chunks, assets, budget)
    expect(r.violations).toEqual([])
    expect(r.entries[0]).toMatchObject({ entry: 'app', jsGzip: 27000, cssGzip: 3000, requests: 4 })
    expect(r.totalJsGzip).toBe(117000)
  })

  it('首屏 JS / CSS / 请求数超预算分别报出', () => {
    const r = evaluateBudget(chunks, assets, {
      ...budget,
      entries: { app: { jsGzip: 26000, cssGzip: 2000, requests: 3 } },
    })
    expect(r.violations.map((v) => v.kind).sort()).toEqual(['entry-css', 'entry-js', 'entry-requests'])
  })

  it('单 chunk 默认上限与 overrides', () => {
    const noOverride = evaluateBudget(chunks, assets, { ...budget, chunkGzipOverrides: {} })
    expect(noOverride.violations).toHaveLength(1)
    expect(noOverride.violations[0]).toMatchObject({ kind: 'chunk', actual: 90000, budget: 50000 })
    expect(evaluateBudget(chunks, assets, budget).violations).toEqual([])
  })

  it('JS 总量超预算', () => {
    const r = evaluateBudget(chunks, assets, { ...budget, totalJsGzip: 100000 })
    expect(r.violations.map((v) => v.kind)).toEqual(['total-js'])
  })

  it('入口在产物中不存在 → 违规（防入口改名后预算静默失效）', () => {
    const r = evaluateBudget(chunks, assets, {
      ...budget,
      entries: { ...budget.entries, landing: { jsGzip: 1, cssGzip: 1, requests: 1 } },
    })
    expect(r.violations.map((v) => v.kind)).toEqual(['missing-entry'])
    expect(formatViolation(r.violations[0])).toContain('landing')
  })

  it('用到 95% 以上进入预警，失效的覆盖项被列出', () => {
    const r = evaluateBudget(chunks, assets, {
      ...budget,
      entries: { app: { jsGzip: 27500, cssGzip: 4000, requests: 5 } },
      chunkGzipOverrides: { lazy: 100000, renamed: 1 },
    })
    expect(r.violations).toEqual([])
    expect(r.nearLimit.map((v) => v.kind)).toContain('entry-js')
    expect(r.staleOverrides).toEqual(['renamed'])
  })
})

describe('仓库预算文件 build/bundle-budget.json', () => {
  it('结构合法：首屏三项、单 chunk 上限、总量均为正数', () => {
    const b = JSON.parse(readFileSync(resolve(process.cwd(), 'build/bundle-budget.json'), 'utf8')) as BundleBudget
    expect(Object.keys(b.entries)).toContain('app')
    for (const e of Object.values(b.entries)) {
      expect(e.jsGzip).toBeGreaterThan(0)
      expect(e.cssGzip).toBeGreaterThan(0)
      expect(Number.isInteger(e.requests) && e.requests > 0).toBe(true)
    }
    expect(b.chunkGzipMax).toBeGreaterThan(0)
    expect(b.totalJsGzip).toBeGreaterThan(b.entries.app.jsGzip)
    for (const v of Object.values(b.chunkGzipOverrides ?? {})) expect(v).toBeGreaterThan(0)
  })
})
