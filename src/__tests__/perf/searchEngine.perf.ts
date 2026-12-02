/**
 * 万级书签检索性能对比：旧路径（Fuse 全量重建 / 旧 RAG 全表扫描）vs 新增量引擎。
 * 运行：npm run bench:search（LV_BENCH_N=50000 可测更大规模）。只输出数字，不设门槛。
 */
import { describe, it } from 'vitest'
import { pinyin } from 'pinyin-pro'
import type { Bookmark, SiblingGroup, Category, CustomAttribute } from '../../types.js'
import { searchBookmarkIds, preloadSearchLibs, clearSearchCache } from '../../lib/search.js'
import { setLargeScaleThreshold } from '../../lib/searchClient.js'
import { HybridSearchIndex } from '../../lib/searchCore/hybridIndex.js'
import { RagCore } from '../../lib/searchCore/ragIndex.js'
import { SlimDiffer, buildSlimContext } from '../../lib/searchCore/slim.js'
import type { DataPatch } from '../../lib/searchCore/types.js'
import type { PinyinArrayFn } from '../../lib/searchCore/text.js'

const N = Number(process.env.LV_BENCH_N || 10000)
const WORDS = ['开发', '工具', '设计', '前端', '后端', '数据库', '机器学习', '流程图', '笔记', '视频', '音乐', '翻译', '文档', '图片', '压缩', '部署', '监控', '日志', 'react', 'vue', 'docker', 'python', 'rust', 'api', 'cloud']
let seed = 42
const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n }
const words = (k: number) => Array.from({ length: k }, () => WORDS[rnd(WORDS.length)]).join(' ')

function makeData(n: number) {
  const bookmarks = Array.from({ length: n }, (_, i) => ({
    id: `b${i}`, title: `${words(3)} ${i}`, url: `https://site${i % 3000}.example.com/${WORDS[rnd(WORDS.length)]}`,
    notes: words(12), username: '', categoryId: `c${i % 20}`, attributes: { a1: i % 3 === 0, a2: i % 5 === 0 },
    order: i, createdAt: 1, updatedAt: 1 + i, useCount: i % 7,
  })) as unknown as Bookmark[]
  const groups = Array.from({ length: Math.floor(n / 10) }, (_, g) => ({
    id: `g${g}`, name: `组 ${words(2)}`, categoryId: `c${g % 20}`, attributes: {},
    bookmarkIds: Array.from({ length: 8 }, () => `b${rnd(n)}`), notes: `<p>${words(40)}</p>`, order: g, updatedAt: g,
  })) as unknown as SiblingGroup[]
  const categories = Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, name: `分类${i}` })) as unknown as Category[]
  const attrs = [{ id: 'a1', name: '常用', type: 'boolean' }, { id: 'a2', name: '工作', type: 'boolean' }] as unknown as CustomAttribute[]
  return { bookmarks, groups, categories, attrs }
}

const rows: Array<[string, number]> = []
function time<T>(label: string, fn: () => T, reps = 1): T {
  let out!: T
  const t0 = performance.now()
  for (let r = 0; r < reps; r++) out = fn()
  rows.push([label, (performance.now() - t0) / reps])
  return out
}

describe(`检索引擎性能对比 N=${N}`, () => {
  it('measure', async () => {
    await preloadSearchLibs()
    const d = makeData(N)
    const QUERIES = ['开发工具', 'react', 'kfgj', 'docker 部署', 'site42']

    // ── 旧：Fuse ──
    setLargeScaleThreshold(Number.MAX_SAFE_INTEGER)
    clearSearchCache()
    time('[旧] Fuse 冷建 + 首查', () => searchBookmarkIds(d.bookmarks, '开发工具', d.attrs, 1, false, false))
    for (const q of QUERIES) time(`[旧] Fuse 热查 "${q}"`, () => searchBookmarkIds(d.bookmarks, q, d.attrs, 1, false, false), 5)
    d.bookmarks[0] = { ...d.bookmarks[0], title: '改名后的书签' }
    time('[旧] 改 1 条 → 重建 + 查', () => searchBookmarkIds(d.bookmarks, 'react', d.attrs, 2, false, false))

    // ── 新：增量倒排（同进程测纯计算；浏览器里这些都在 Worker 线程）──
    const ctx = buildSlimContext(d.attrs, d.categories)
    const differ = new SlimDiffer()
    const idx = new HybridSearchIndex(pinyin as unknown as PinyinArrayFn)
    const rag = new RagCore()
    const patch: DataPatch = {}
    time('[新·主线程] 首次指纹差量（全量脱水）', () => {
      differ.diffBookmarks(d.bookmarks, ctx, patch)
      const live = new Set(d.bookmarks.map(b => b.id))
      differ.diffGroups(d.groups, ctx, id => live.has(id), patch)
    })
    time('[新·Worker] 全量建倒排（含拼音）', () => idx.applyPatch(patch))
    time('[新·Worker] 全量建 RAG 切片', () => rag.applyPatch(patch))
    for (const q of QUERIES) time(`[新·Worker] 查 "${q}"`, () => idx.search(q, { kinds: 'bm' }), 20)
    time('[新·Worker] 建议列表 Top8 + 高亮 "kaifa"', () => idx.search('kaifa', { kinds: 'both', limit: 8, groupLimit: 4, highlights: true }), 20)

    d.bookmarks[1] = { ...d.bookmarks[1], title: '再改一条', updatedAt: 9e12 }
    const p2: DataPatch = {}
    time('[新·主线程] 改 1 条后指纹差量', () => {
      differ.diffBookmarks(d.bookmarks, ctx, p2)
      const live = new Set(d.bookmarks.map(b => b.id))
      differ.diffGroups(d.groups, ctx, id => live.has(id), p2)
    })
    time('[新·Worker] 应用 1 条增量（倒排 + 受影响组 + RAG）', () => { idx.applyPatch(p2); rag.applyPatch(p2) })
    // JIT 预热后的稳态：无变化时的一次完整比对（每次 CRUD 后主线程的真实开销）
    time('[新·主线程] 稳态指纹比对（无变化，预热后均值）', () => {
      const p: DataPatch = {}
      differ.diffBookmarks(d.bookmarks, ctx, p)
      const live = new Set(d.bookmarks.map(b => b.id))
      differ.diffGroups(d.groups, ctx, id => live.has(id), p)
    }, 20)

    const bulk: DataPatch = { bookmarks: Array.from({ length: 500 }, (_, i) => ({ ...p2.bookmarks![0], id: `b${i + 100}`, title: `批量 ${i}` })) }
    time('[新·Worker] 应用 500 条批量增量', () => { idx.applyPatch(bulk); rag.applyPatch(bulk) })

    for (const q of ['有没有前端开发的部署工具', 'docker 监控日志']) {
      time(`[新·Worker] RAG 召回 "${q}"`, () => rag.query(q, 10, []), 10)
    }
    const s = idx.stats()
    rows.push([`索引规模: docs=${s.docs} grams=${s.grams} postings=${s.postings} concepts=${s.concepts}`, 0])

    process.stderr.write(`\n===== 检索引擎性能 N=${N} =====\n`)
    for (const [k, ms] of rows) process.stderr.write(ms ? `${ms.toFixed(2).padStart(9)} ms  ${k}\n` : `             ${k}\n`)
  })
})
