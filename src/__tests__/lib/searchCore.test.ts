/**
 * searchCore — 增量倒排索引 / 标签共现图谱 / 增量 RAG / 差量同步 单元测试
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { pinyin } from 'pinyin-pro'
import { HybridSearchIndex } from '../../lib/searchCore/hybridIndex.js'
import { TagCooccurrenceGraph } from '../../lib/searchCore/tagGraph.js'
import { DeferredRag, RagCore } from '../../lib/searchCore/ragIndex.js'
import { SlimDiffer, buildSlimContext } from '../../lib/searchCore/slim.js'
import { buildPinyinField, type PinyinArrayFn } from '../../lib/searchCore/text.js'
import type { DataPatch, SlimBookmark, SlimGroup } from '../../lib/searchCore/types.js'
import type { Bookmark, SiblingGroup, CustomAttribute } from '../../types.js'
import { largeScaleSearch, setLargeScaleThreshold, getLargeScaleThreshold } from '../../lib/searchClient.js'
import { searchBookmarkIds, searchGroupIds, searchWithHighlights, preloadSearchLibs, clearSearchCache } from '../../lib/search.js'

const py = pinyin as unknown as PinyinArrayFn

function bm(id: string, title: string, extra: Partial<SlimBookmark> = {}): SlimBookmark {
  return { id, title, url: '', notes: '', username: '', attrNames: [], categoryId: '', categoryName: '', parentId: '', useCount: 0, ...extra }
}
function grp(id: string, name: string, bookmarkIds: string[], extra: Partial<SlimGroup> = {}): SlimGroup {
  return { id, name, notes: '', attrNames: [], categoryId: '', categoryName: '', bookmarkIds, useCount: 0, ...extra }
}
const ids = (hits: Array<{ id: string }>) => hits.map(h => h.id).sort()

describe('text.buildPinyinField', () => {
  it('全拼 / 首字母 / 回映射表与原文下标对齐（多音字取上下文读音）', () => {
    const f = buildPinyinField('重庆 App 开发', py)
    expect(f.full).toBe('chongqingappkaifa')
    expect(f.ini).toBe('cqappkf')
    // 'kaifa' 的首字符 k 来自原文第 8 个字符「开」
    expect(f.fullMap[f.full.indexOf('kaifa')]).toBe('重庆 App 开发'.indexOf('开'))
    expect(f.iniMap[f.ini.indexOf('kf')]).toBe('重庆 App 开发'.indexOf('开'))
  })
  it('无汉字或无拼音库时返回空', () => {
    expect(buildPinyinField('react hooks', py).full).toBe('')
    expect(buildPinyinField('开发', null).full).toBe('')
  })
})

it('恢复倒排后，按需生成的拼音、排序和高亮与冷建一致，增量修改后也一致', () => {
  const cold = new HybridSearchIndex(py)
  const warm = new HybridSearchIndex(py)
  const patch = { reset: true, bookmarks: [bm('1', '重庆 App', { notes: '前端工具' }), bm('2', '重庆')],
    groups: [grp('3', '开发 笔记', ['1'], { notes: '<p>正文</p>' })] }
  cold.applyPatch(patch)
  warm.restore(patch, structuredClone(cold.postingLists))
  for (const index of [cold, warm]) index.compact()
  const compare = () => {
    for (const q of ['重庆', 'cq', 'chongqingapp', '前端', 'gongju', '开发笔记', 'kf', '正文', '杭州'])
      expect(warm.search(q, { kinds: 'both' })).toEqual(cold.search(q, { kinds: 'both' }))
  }
  compare()
  for (const index of [cold, warm]) index.applyPatch({ bookmarks: [bm('1', '杭州')] })
  compare()
})

describe('HybridSearchIndex', () => {
  let idx: HybridSearchIndex
  beforeAll(() => { idx = new HybridSearchIndex(py) })

  it('原文子串 / 网址 / 属性名 / 拼音全拼 / 首字母均可命中', () => {
    idx.applyPatch({
      reset: true,
      bookmarks: [
        bm('1', '前端开发工具箱', { url: 'https://tools.dev', attrNames: ['常用'] }),
        bm('2', 'React 官方文档', { url: 'https://react.dev' }),
        bm('3', '视频剪辑', { notes: '用于开发者教程' }),
      ],
    })
    expect(ids(idx.search('开发', { kinds: 'bm' }))).toEqual(['1', '3'])
    expect(ids(idx.search('react.dev', { kinds: 'bm' }))).toEqual(['2'])
    expect(ids(idx.search('常用', { kinds: 'bm' }))).toEqual(['1'])
    expect(ids(idx.search('kaifagongju', { kinds: 'bm' }))).toEqual(['1'])
    expect(ids(idx.search('kfgj', { kinds: 'bm' }))).toEqual(['1'])
  })

  it('多词 AND；标题命中排在备注命中之前', () => {
    const hits = idx.search('开发', { kinds: 'bm' })
    expect(hits[0].id).toBe('1')
    expect(ids(idx.search('开发 工具', { kinds: 'bm' }))).toEqual(['1'])
    expect(idx.search('开发 不存在的词', { kinds: 'bm' })).toEqual([])
  })

  it('拼音命中的高亮回映射到原文汉字', () => {
    const [hit] = idx.search('kfgj', { kinds: 'bm', highlights: true })
    expect(hit.texts?.title).toBe('前端开发工具箱')
    expect(hit.highlights?.title).toEqual([[2, 5]])
  })

  it('增量 upsert：改名后旧词不再命中、新词命中；remove 后消失', () => {
    idx.applyPatch({ bookmarks: [bm('2', 'Vue 官方文档', { url: 'https://vuejs.org' })] })
    expect(idx.search('react', { kinds: 'bm' })).toEqual([])
    expect(ids(idx.search('vue', { kinds: 'bm' }))).toEqual(['2'])
    idx.applyPatch({ removedBookmarks: ['2'] })
    expect(idx.search('vue', { kinds: 'bm' })).toEqual([])
  })

  it('组的成员标题随书签改名自动重建', () => {
    idx.applyPatch({ groups: [grp('g1', '工具合集', ['1', '3'])] })
    expect(ids(idx.search('视频', { kinds: 'grp' }))).toEqual(['g1'])
    idx.applyPatch({ bookmarks: [bm('3', '音频处理')] })
    expect(idx.search('视频', { kinds: 'grp' })).toEqual([])
    expect(ids(idx.search('音频', { kinds: 'grp' }))).toEqual(['g1'])
  })

  it('标题/组名去空白匹配：「开发工具」命中「开发 工具」，高亮落回原文且跳过空格', () => {
    const i5 = new HybridSearchIndex(py)
    i5.applyPatch({ reset: true, bookmarks: [bm('s1', 'API 开发 工具 箱')], groups: [grp('sg', '前端 开发', ['s1'])] })
    const [hit] = i5.search('开发工具', { kinds: 'bm', highlights: true })
    expect(hit?.id).toBe('s1')
    expect(hit.highlights?.title).toEqual([[4, 8]])
    expect(ids(i5.search('前端开发', { kinds: 'grp' }))).toEqual(['sg'])
  })

  it('错别字容错：精确子串全部落空时按 bigram 重合率兜底', () => {
    const i2 = new HybridSearchIndex(null)
    i2.applyPatch({ reset: true, bookmarks: [bm('a', 'documentation portal'), bm('b', 'random')] })
    expect(ids(i2.search('documantation', { kinds: 'bm' }))).toEqual(['a'])
  })

  it('大量更新触发压实后结果不变', () => {
    const i3 = new HybridSearchIndex(null)
    const base = Array.from({ length: 800 }, (_, i) => bm(`x${i}`, `item ${i} alpha`))
    i3.applyPatch({ reset: true, bookmarks: base })
    for (let r = 0; r < 3; r++) {
      i3.applyPatch({ bookmarks: base.map(b => ({ ...b, title: `${b.title} r${r}` })) })
    }
    const s = i3.stats()
    expect(s.dead).toBeLessThan(s.slots * 0.3 + 1)
    expect(i3.search('alpha', { kinds: 'bm' })).toHaveLength(800)
    expect(ids(i3.search('item 42 ', { kinds: 'bm' }))).toContain('x42')
  })

  it('标签图谱：激活标签的共现邻居参与混合打分，expandGraph 可召回', () => {
    const i4 = new HybridSearchIndex(null)
    i4.applyPatch({
      reset: true,
      bookmarks: [
        bm('p', 'Figma', { attrNames: ['设计', '协作'] }),
        bm('q', 'Sketch', { attrNames: ['设计', '协作'] }),
        bm('r', 'Notion', { attrNames: ['协作'] }),
        bm('s', '设计规范汇总', {}),
      ],
    })
    // 「设计」激活后，「协作」是强共现邻居：只带协作的 Notion 不是关键词命中，但 expandGraph 可召回
    const plain = i4.search('设计', { kinds: 'bm' })
    expect(ids(plain)).toEqual(['p', 'q', 's'])
    expect(plain.find(h => h.id === 'p')!.graph).toBeGreaterThan(0)
    const expanded = i4.search('设计', { kinds: 'bm', expandGraph: true })
    expect(ids(expanded)).toContain('r')
    const r = expanded.find(h => h.id === 'r')!
    expect(r.kw).toBe(0)
    expect(r.score).toBeLessThan(expanded.find(h => h.id === 'p')!.score)
  })
})

describe('TagCooccurrenceGraph', () => {
  it('增删严格对称：全部移除后图谱为空', () => {
    const g = new TagCooccurrenceGraph()
    g.set('d1', [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }])
    g.set('d2', [{ key: 'a', label: 'A' }, { key: 'c', label: 'C' }])
    expect(g.neighbors(new Set(['a'])).size).toBe(2)
    g.set('d1', [{ key: 'a', label: 'A' }])
    expect([...g.neighbors(new Set(['a'])).keys()]).toEqual(['c'])
    g.remove('d1'); g.remove('d2')
    expect(g.size).toBe(0)
  })
})

describe('RagCore 增量一致性', () => {
  it('短列表与全量排序截断一致，包含同分和组提权', () => {
    const rag = new RagCore()
    rag.applyPatch({
      bookmarks: Array.from({ length: 160 }, (_, i) => bm('b' + i, '设计工具' + i)),
      groups: Array.from({ length: 30 }, (_, i) => grp('g' + i, '设计工具', [])),
    })
    const all = rag.query('设计工具', 500)
    expect(all.length).toBeGreaterThan(128)
    for (const n of [1, 5, 10, 32]) expect(rag.query('设计工具', n)).toEqual(all.slice(0, n))
  })

  it('同分时仅前五个来源提权，重复查询不会污染原始切片', () => {
    const rag = new RagCore()
    rag.applyPatch({ groups: ['z', 'y', 'x', 'w', 'v', 'a'].map(id =>
      grp(id, '相同内容检索', [], { notes: '完全相同的摘要' })) })
    const hits = rag.query('相同内容检索', 6)
    expect(hits.map(h => h.sourceId)).toEqual(['v', 'w', 'x', 'y', 'z', 'a'])
    expect(new Set(hits.map(h => h.score)).size).toBe(1)
    hits[0].title = '改动返回值'
    expect(rag.query('相同内容检索', 1)[0].title).not.toBe('改动返回值')
  })
  const bookmarks: SlimBookmark[] = [
    bm('v', 'Vue.js 渐进式前端框架', { url: 'https://vuejs.org', notes: '<p>界面渲染框架</p>', categoryName: '开发' }),
    bm('p', 'Pinia 状态管理库', { url: 'https://pinia.vuejs.org', notes: '状态树管理工具' }),
    bm('c', 'Pinia 插件', { parentId: 'p', url: 'https://pinia.vuejs.org/plugins' }),
  ]
  const groups: SlimGroup[] = [grp('g', '前端工程化', ['v', 'p'], { notes: 'Vue 与 Pinia 协同最佳实践' })]

  it('逐条增量应用与一次性全量构建结果一致', () => {
    const full = new RagCore()
    full.applyPatch({ reset: true, bookmarks, groups })
    const inc = new RagCore()
    inc.applyPatch({ reset: true })
    for (const b of bookmarks) inc.applyPatch({ bookmarks: [b] })
    inc.applyPatch({ groups })
    for (const q of ['状态管理', 'Pinia 插件', '前端 框架']) {
      expect(inc.query(q).map(c => [c.id, c.score])).toEqual(full.query(q).map(c => [c.id, c.score]))
    }
  })

  it('父书签改名同步刷新子书签的「从属父站点」与组的「关联工具」摘要', () => {
    const rag = new RagCore()
    rag.applyPatch({ reset: true, bookmarks, groups })
    rag.applyPatch({ bookmarks: [{ ...bookmarks[1], title: 'Zustand 状态库' }] })
    const child = rag.query('插件').find(c => c.id === 'bm-c')!
    expect(child.content).toContain('Zustand')
    const g = rag.query('协同').find(c => c.sourceId === 'g')!
    expect(g.content).toContain('Zustand')
  })
})

describe('SlimDiffer 差量', () => {
  const attrs: CustomAttribute[] = [{ id: 'a1', name: '常用', type: 'boolean' } as CustomAttribute]
  const mk = (id: string, title: string, extra: Partial<Bookmark> = {}) =>
    ({ id, title, url: '', notes: '', username: '', attributes: {}, updatedAt: 1, ...extra }) as unknown as Bookmark

  it('首次全量带 reset；之后只发变化项；软删除视同删除；锁定态密文不入库', () => {
    const d = new SlimDiffer()
    const ctx = buildSlimContext(attrs)
    const list = [mk('1', 'A'), mk('2', 'B', { attributes: { a1: true } })]
    const p1: DataPatch = {}
    d.diffBookmarks(list, ctx, p1)
    expect(p1.reset).toBe(true)
    expect(p1.bookmarks?.map(b => b.id)).toEqual(['1', '2'])
    expect(p1.bookmarks?.[1].attrNames).toEqual(['常用'])

    const p2: DataPatch = {}
    d.diffBookmarks([mk('1', 'A'), mk('2', 'B2', { attributes: { a1: true } })], ctx, p2)
    expect(p2.reset).toBeUndefined()
    expect(p2.bookmarks?.map(b => b.id)).toEqual(['2'])

    const p3: DataPatch = {}
    d.diffBookmarks([mk('1', 'A', { deletedAt: 5 } as Partial<Bookmark>), mk('2', 'B2', { attributes: { a1: true } })], ctx, p3)
    expect(p3.removedBookmarks).toEqual(['1'])

    // 真密文形态：salt 44 字符 . iv 16 字符 . data ≥24 且 4 的倍数（见 crypto.isThreePartCipher）
    const cipher = `${'A'.repeat(43)}=.${'B'.repeat(16)}.${'C'.repeat(24)}`
    const p4: DataPatch = {}
    d.diffBookmarks([mk('2', cipher)], ctx, p4)
    expect(p4.bookmarks?.[0].title).toBe('')
  })
})

describe('search.ts 大规模路由（本地引擎，无 Worker）', () => {
  const prev = getLargeScaleThreshold()
  afterEach(() => { setLargeScaleThreshold(prev); largeScaleSearch._resetForTest(); clearSearchCache() })

  it('超过阈值时 searchBookmarkIds / searchGroupIds / searchWithHighlights 走增量引擎（含拼音与高亮）', async () => {
    await preloadSearchLibs()
    setLargeScaleThreshold(1)
    largeScaleSearch._resetForTest()
    const bookmarks = [
      { id: 'b1', title: '前端开发工具', url: 'https://a.dev', notes: '', username: '', attributes: {}, updatedAt: 1 },
      { id: 'b2', title: '旅行攻略', url: 'https://b.com', notes: '', username: '', attributes: {}, updatedAt: 1 },
    ] as unknown as Bookmark[]
    const groups = [{ id: 'g1', name: '收藏', bookmarkIds: ['b1'], attributes: {}, updatedAt: 1 }] as unknown as SiblingGroup[]
    const map = Object.fromEntries(bookmarks.map(b => [b.id, b]))
    // 本地引擎与拼音库懒加载：加载期间走 includes 降级（不建 Fuse），就绪后结果自动切换
    expect([...searchBookmarkIds(bookmarks, '开发', [], 1, false, false)!]).toEqual(['b1'])
    expect([...searchBookmarkIds(bookmarks, 'kfgj', [], 1, false, false)!]).toEqual([])
    await largeScaleSearch.whenReady()

    expect([...searchBookmarkIds(bookmarks, 'kfgj', [], 1, false, false)!]).toEqual(['b1'])
    expect([...searchGroupIds(groups, '开发', map, [], 1, false, false)!]).toEqual(['g1'])
    const items = searchWithHighlights(bookmarks, groups, 'kaifa', map, [], 8, 1, false, false)
    const b1 = items.find(i => i.id === 'b1')!
    expect(b1._highlights.title.filter(s => s.highlight).map(s => s.text)).toEqual(['开发'])
    expect(largeScaleSearch.getStats().engine).toBe('local')
  })
})

describe('searchClient Worker 桥接（异步假 Worker + Vue computed）', () => {
  const prev = getLargeScaleThreshold()
  const RealWorker = (globalThis as { Worker?: unknown }).Worker
  afterEach(() => {
    setLargeScaleThreshold(prev)
    ;(globalThis as { Worker?: unknown }).Worker = RealWorker
    largeScaleSearch._resetForTest()
    clearSearchCache()
  })

  it('换库后清空尚在构建的查询，迟到的结果不会作为下一次查询的过渡内容', async () => {
    const messages: Array<{ type: string; reqId?: number; epoch?: number }> = []
    let reply: (data: unknown) => void = () => {}
    class DelayedWorker {
      onmessage: ((e: { data: unknown }) => void) | null = null
      constructor() { reply = data => this.onmessage?.({ data }) }
      postMessage(m: typeof messages[number]) { messages.push(m) }
      terminate() {}
    }
    ;(globalThis as { Worker?: unknown }).Worker = DelayedWorker
    largeScaleSearch._resetForTest()
    largeScaleSearch.sync({ bookmarks: [{ id: 'old', title: 'old' } as Bookmark], customAttributes: [] })
    const q = largeScaleSearch.queryAsync('old', { kinds: 'bm' })
    const rag = largeScaleSearch.ragQuery('old', 1, [])
    expect(messages.some(m => m.type === 'rag')).toBe(true)
    largeScaleSearch.reset()
    for (const m of messages) reply({ ...m, hits: [{ id: 'old' }], chunks: [{ sourceId: 'old' }], ms: 1 })
    expect(await q).toEqual([])
    expect(await rag).toBeNull()
    expect(largeScaleSearch.query('old', { kinds: 'bm' })).toBeNull()
  })

  it('computed 先拿降级结果，Worker 回包后自动重算；改数据后先给上一版结果不闪降级', async () => {
    const { computed, nextTick } = await import('vue')
    // 假 Worker：与 search.worker.ts 同协议，异步（宏任务）回包
    class FakeWorker {
      onmessage: ((e: { data: unknown }) => void) | null = null
      onerror: unknown = null
      private idx = new HybridSearchIndex(py)
      postMessage(req: { type: string; reqId?: number; epoch?: number; patch?: DataPatch; query?: string; opts?: never }) {
        setTimeout(() => {
          if (req.type === 'patch') { this.idx.applyPatch(req.patch!); this.onmessage?.({ data: { type: 'patched', epoch: req.epoch, ms: 0, docs: 0 } }) }
          if (req.type === 'search') this.onmessage?.({ data: { type: 'search', reqId: req.reqId, epoch: req.epoch, hits: this.idx.search(req.query!, req.opts!), ms: 0 } })
        }, 0)
      }
      terminate() {}
    }
    ;(globalThis as { Worker?: unknown }).Worker = FakeWorker
    setLargeScaleThreshold(1)
    largeScaleSearch._resetForTest()

    let bookmarks = [
      { id: 'b1', title: '前端开发工具', url: '', notes: '', username: '', attributes: {}, updatedAt: 1 },
      { id: 'b2', title: '旅行', url: '', notes: '', username: '', attributes: {}, updatedAt: 1 },
    ] as unknown as Bookmark[]
    let version = 1
    const result = computed(() => [...(searchBookmarkIds(bookmarks, 'kfgj', [], version, false, false) || [])])

    // 首次：Worker 未回包 → includes 降级（拼音查询无命中）
    expect(result.value).toEqual([])
    await new Promise(r => setTimeout(r, 10))
    await nextTick()
    expect(result.value).toEqual(['b1'])
    expect(largeScaleSearch.getStats().engine).toBe('worker')

    // 改数据（版本递增）：同查询先返回上一版结果（stale），回包后切到新结果
    bookmarks = [...bookmarks, { id: 'b3', title: '开发工具集', url: '', notes: '', username: '', attributes: {}, updatedAt: 2 } as unknown as Bookmark]
    version = 2
    const r2 = [...(searchBookmarkIds(bookmarks, 'kfgj', [], version, false, false) || [])]
    expect(r2).toEqual(['b1'])
    await new Promise(r => setTimeout(r, 10))
    expect([...(searchBookmarkIds(bookmarks, 'kfgj', [], version, false, false) || [])].sort()).toEqual(['b1', 'b3'])
  })
})

describe('大库冷启动', () => {
  it('重复字符和 UTF-16 边界在改名、删除与压实后保持一致', () => {
    const index = new HybridSearchIndex()
    const rows = [bm('x', 'aa 哈哈'), bm('y', '🍐🍐'), bm('z', 'a\uffff\uffffb')]
    index.applyPatch({ bookmarks: rows })
    index.applyPatch({ removedBookmarks: ['x'], bookmarks: [bm('y', '🍐新标题🍐')] })
    const clean = new HybridSearchIndex()
    clean.applyPatch(index.snapshot())
    index.compact()
    expect(index.stats()).toEqual(clean.stats())
    for (const q of ['aa', '🍐', '🍐新', '🍐🍐', '\uffff\uffff', '标题']) {
      expect(index.search(q, { kinds: 'bm' })).toEqual(clean.search(q, { kinds: 'bm' }))
    }
    expect(ids(index.search('\uffff\uffff', { kinds: 'bm' }))).toEqual(['z'])
    expect(ids(index.search('🍐新', { kinds: 'bm' }))).toEqual(['y'])
  })
  it('首次召回之前的删除、之后的增量及换库均不残留旧记录', () => {
    const index = new HybridSearchIndex()
    const rag = new DeferredRag(() => index.snapshot())
    function apply(patch: DataPatch) { index.applyPatch(patch); rag.applyPatch(patch) }
    apply({ bookmarks: [bm('a', 'pineapple'), bm('b', 'banana')] })
    apply({ removedBookmarks: ['a'] })
    expect(rag.size).toBe(0)
    expect(rag.query('pineapple')).toEqual([])
    expect(rag.query('banana')[0].sourceId).toBe('b')
    apply({ bookmarks: [bm('b', 'kiwifruit')] })
    expect(rag.query('kiwifruit')[0].sourceId).toBe('b')
    apply({ reset: true, bookmarks: [bm('c', 'peach')] })
    expect(rag.size).toBe(0)
    expect(rag.query('kiwifruit')).toEqual([])
    expect(rag.query('peach')[0].sourceId).toBe('c')
  })
})

describe('全拼只从某个字的开头命中（两套引擎同口径）', () => {
  const rows = [
    ['steam', 'Steam', '游戏平台'], ['tuan', '团队', ''], ['aihao', '爱好收藏', ''],
    ['ai', 'AI 对话', ''], ['cq', '重庆旅游', ''], ['mail', 'QQ邮箱', ''], ['mix', '平台爱好', ''],
  ] as const
  const cases: Array<[string, string[]]> = [
    ['ai', ['ai', 'aihao', 'mix']], // 不含「平台」（pingt·ai）；同一字段后面另有「爱」照样命中
    ['AI', ['ai', 'aihao', 'mix']],
    ['pingtai', ['steam', 'mix']],
    ['tai', ['steam', 'mix']],
    ['an', []], // 「团队」tu·an 不算
    ['you', ['steam', 'cq', 'mail']],
    ['youxiang', ['mail']],
    ['youxian', ['mail']], // 边打边搜：最后一个字没打完
    ['chongqing', ['cq']], // 多音字按词取音
    ['yx', ['steam', 'mail']],
  ]

  it.each(cases)('大规模引擎：搜 %s', (q, want) => {
    const idx = new HybridSearchIndex(py)
    idx.applyPatch({ reset: true, bookmarks: rows.map(([id, title, notes]) => bm(id, title, { notes })) })
    expect(ids(idx.search(q, { kinds: 'bm' }))).toEqual([...want].sort())
  })

  it.each(cases)('小库 Fuse：搜 %s', async (q, want) => {
    await preloadSearchLibs()
    clearSearchCache()
    const list = rows.map(([id, title, notes]) => ({ id, title, notes, url: '', username: '', attributes: {} })) as unknown as Bookmark[]
    const got = [...searchBookmarkIds(list, q, [], 1, true, false)!].sort()
    // Fuse 允许差一两个字母（youxian ≈ youxi 游戏），长词只要求该有的都在
    if (q === 'youxian') expect(got).toEqual(expect.arrayContaining([...want]))
    else expect(got).toEqual([...want].sort())
  })
})
