/**
 * searchCore/hybridIndex.ts — 增量倒排索引 + 端侧混合打分（纯计算，Worker / 主线程通用）
 *
 * 为什么不用 Fuse：Fuse 每次 CRUD 都要整表重建（万级书签实测 ~800ms，含拼音），
 * 单次按键对全部文档做 Bitap 近似匹配（~65–115ms），规模一上去主线程必卡。
 *
 * 设计：
 * 1. 文档 → 多字段小写串（原文 + 全拼 + 首字母）。每个文档把所有字段的 unigram/bigram
 *    去重后写入倒排表 gram → 升序槽位数组。
 * 2. 增量：upsert = 旧槽位打墓碑 + 追加新槽位（追加保证倒排表天然升序，无需插入排序），
 *    墓碑占比超过阈值时整体压实。单条增删改是 O(该文档 gram 数)，与库大小无关。
 * 3. 查询：按空白切词，各词之间 AND。每个词取其全部 bigram 的倒排表求交得到候选，
 *    再对候选做 indexOf 校验（零假阳性），最后按「字段权重 × 位置加成 × IDF」打分。
 *    词在任何文档都校验不中且 ≥4 字符时，退化为 bigram 重合率的容错匹配（兜住错别字）。
 * 4. 混合打分：关键词/拼音分 + 标签共现图谱分（tagGraph.ts）+ 使用频次先验。
 * 5. 组文档依赖成员书签标题：维护 书签 → 所属组 反向表，书签变更时只重建受影响组。
 */
import { buildPinyinField, htmlToPlainText, mergeRanges, queryGrams, type PinyinArrayFn, type PinyinField } from './text.js'
import { TagCooccurrenceGraph } from './tagGraph.js'
import type { DataPatch, HitKind, SearchHit, SearchOptions, SlimBookmark, SlimGroup } from './types.js'

interface FieldDef {
  /** 展示 / 高亮用的字段名（与 search.ts 的 BM_KEY_MAP / GRP_KEY_MAP 目标名一致） */
  label: string
  weight: number
  /** 拼音字段：回映射到哪个原文字段（下标）；原文字段为 -1 */
  pyOf: number
}

// 书签字段布局：0 title, 1 url, 2 notes, 3 username, 4 attrNames, 5 titlePy, 6 titleIni, 7 notesPy, 8 notesIni,
//              9 titleCompact（去空白标题：「开发工具」要能命中「开发 工具」，与旧 Fuse 模糊匹配口径一致）
const BM_FIELDS: FieldDef[] = [
  { label: 'title', weight: 1.0, pyOf: -1 },
  { label: 'url', weight: 0.7, pyOf: -1 },
  { label: 'notes', weight: 0.4, pyOf: -1 },
  { label: 'username', weight: 0.35, pyOf: -1 },
  { label: 'attrNames', weight: 0.45, pyOf: -1 },
  { label: 'title', weight: 0.6, pyOf: 0 },
  { label: 'title', weight: 0.55, pyOf: 0 },
  { label: 'notes', weight: 0.25, pyOf: 2 },
  { label: 'notes', weight: 0.2, pyOf: 2 },
  { label: 'title', weight: 0.9, pyOf: 0 },
]
// 组字段布局：0 name, 1 attrNames, 2 childTitle, 3 childUrl, 4 namePy, 5 nameIni, 6 childTitlePy, 7 childTitleIni,
//            8 nameCompact（去空白组名）, 9 notes（笔记正文纯文本）
const GRP_FIELDS: FieldDef[] = [
  { label: 'name', weight: 1.0, pyOf: -1 },
  { label: 'attrNames', weight: 0.45, pyOf: -1 },
  { label: 'childTitle', weight: 0.55, pyOf: -1 },
  { label: 'childUrl', weight: 0.35, pyOf: -1 },
  { label: 'name', weight: 0.6, pyOf: 0 },
  { label: 'name', weight: 0.55, pyOf: 0 },
  { label: 'childTitle', weight: 0.3, pyOf: 2 },
  { label: 'childTitle', weight: 0.25, pyOf: 2 },
  { label: 'name', weight: 0.9, pyOf: 0 },
  { label: 'notes', weight: 0.3, pyOf: -1 },
]

/** 笔记类长文本只取前 N 字算拼音（拼音是索引期最贵的一步；正文原文仍全量可搜） */
const NOTES_PINYIN_MAX = 256
/** 墓碑占比超过此值且绝对数 > COMPACT_MIN 时压实倒排表 */
const COMPACT_RATIO = 0.3
const COMPACT_MIN = 512

interface DocRec {
  key: string
  id: string
  kind: HitKind
  alive: boolean
  /** 小写检索串（按 FIELDS 布局） */
  fields: string[]
  /** 原文（仅原文字段，下标同 fields；拼音字段为 ''） */
  raw: string[]
  /** 拼音回映射表（拼音字段下标 → 原文字符下标数组） */
  pyMaps: Array<number[] | null>
  useCount: number
  title: string
  url?: string
  bookmarkIds?: string[]
}

export interface HybridIndexStats {
  docs: number
  slots: number
  dead: number
  grams: number
  postings: number
  concepts: number
}

const EMPTY: readonly number[] = []

export class HybridSearchIndex {
  private slots: DocRec[] = []
  private byKey = new Map<string, number>()
  private postings = new Map<number, number[]>()
  private dead = 0
  private alive = { bm: 0, grp: 0 }
  private py: PinyinArrayFn | null

  /** 原始数据（组文档重建时要用书签标题） */
  private bmSrc = new Map<string, SlimBookmark>()
  private grpSrc = new Map<string, SlimGroup>()
  private bmToGroups = new Map<string, Set<string>>()

  readonly graph = new TagCooccurrenceGraph()

  constructor(pinyin: PinyinArrayFn | null = null) {
    this.py = pinyin
  }

  /** 拼音库晚到时补注入：已索引文档全部重算（只发生一次） */
  setPinyin(pinyin: PinyinArrayFn | null): void {
    if (this.py === pinyin) return
    this.py = pinyin
    for (const id of this.bmSrc.keys()) this.indexBookmark(id)
    for (const id of this.grpSrc.keys()) this.indexGroup(id)
  }

  get hasPinyin(): boolean { return !!this.py }

  /** 首次 AI 检索时借用当前存活记录，避免长期保留历史补丁。 */
  snapshot(): DataPatch {
    return { reset: true, bookmarks: [...this.bmSrc.values()], groups: [...this.grpSrc.values()] }
  }

  stats(): HybridIndexStats {
    let postings = 0
    for (const p of this.postings.values()) postings += p.length
    return {
      docs: this.alive.bm + this.alive.grp,
      slots: this.slots.length,
      dead: this.dead,
      grams: this.postings.size,
      postings,
      concepts: this.graph.size,
    }
  }

  // ───────────────────────── 写入 ─────────────────────────

  private restoring = false

  /** 仅 Worker 的全量、已核对数据指纹的快照可复用倒排表。仍从当前数据生成原文和图谱。 */
  restore(patch: DataPatch, postings: Map<number, number[]>): void {
    this.restoring = true
    try { this.applyPatch(patch); this.postings = postings }
    finally { this.restoring = false }
  }

  get postingLists() { return this.postings }

  applyPatch(patch: DataPatch): void {
    if (patch.reset) this.clear()
    const touchedGroups = new Set<string>()
    for (const id of patch.removedGroups || []) this.removeGroup(id)
    for (const id of patch.removedBookmarks || []) {
      this.removeDoc(`b:${id}`)
      this.bmSrc.delete(id)
      for (const g of this.bmToGroups.get(id) || []) touchedGroups.add(g)
    }
    for (const b of patch.bookmarks || []) {
      const prev = this.bmSrc.get(b.id)
      this.bmSrc.set(b.id, b)
      this.indexBookmark(b.id)
      // 组的 childTitle/childUrl 由成员书签派生：标题/网址变了才需要重建组
      if (!prev || prev.title !== b.title || prev.url !== b.url) {
        for (const g of this.bmToGroups.get(b.id) || []) touchedGroups.add(g)
      }
    }
    // 组成员关系影响书签的图谱概念（所属组）：新旧成员都要重算
    const memberChanged = new Set<string>()
    for (const g of patch.groups || []) {
      for (const bid of this.setGroupSource(g)) memberChanged.add(bid)
      for (const bid of g.bookmarkIds) memberChanged.add(bid)
      touchedGroups.add(g.id)
    }
    for (const gid of touchedGroups) if (this.grpSrc.has(gid)) this.indexGroup(gid)
    for (const bid of memberChanged) {
      const b = this.bmSrc.get(bid)
      if (b) this.setBookmarkConcepts(b)
    }
    this.maybeCompact()
  }

  clear(): void {
    this.slots = []
    this.byKey.clear()
    this.postings.clear()
    this.dead = 0
    this.alive = { bm: 0, grp: 0 }
    this.bmSrc.clear()
    this.grpSrc.clear()
    this.bmToGroups.clear()
    this.graph.clear()
  }

  /** 更新组源数据与 书签→组 反向表，返回旧成员 id（供调用方重算其概念） */
  private setGroupSource(g: SlimGroup): string[] {
    const prev = this.grpSrc.get(g.id)
    if (prev) for (const bid of prev.bookmarkIds) this.bmToGroups.get(bid)?.delete(g.id)
    this.grpSrc.set(g.id, g)
    for (const bid of g.bookmarkIds) {
      let s = this.bmToGroups.get(bid)
      if (!s) { s = new Set(); this.bmToGroups.set(bid, s) }
      s.add(g.id)
    }
    return prev ? prev.bookmarkIds : []
  }

  private removeGroup(id: string): void {
    const prev = this.grpSrc.get(id)
    if (prev) {
      for (const bid of prev.bookmarkIds) {
        this.bmToGroups.get(bid)?.delete(id)
        const b = this.bmSrc.get(bid)
        if (b) this.setBookmarkConcepts(b)
      }
    }
    this.grpSrc.delete(id)
    this.removeDoc(`g:${id}`)
  }

  private bookmarkConcepts(b: SlimBookmark): Array<{ key: string; label?: string }> {
    const out: Array<{ key: string; label?: string }> = []
    for (const a of b.attrNames) if (a) out.push({ key: `a:${a.toLowerCase()}`, label: a })
    if (b.categoryId) out.push({ key: `c:${b.categoryId}`, label: b.categoryName || undefined })
    for (const gid of this.bmToGroups.get(b.id) || []) {
      const g = this.grpSrc.get(gid)
      out.push({ key: `g:${gid}`, label: g?.name || undefined })
    }
    return out
  }

  private setBookmarkConcepts(b: SlimBookmark): void {
    this.graph.set(`b:${b.id}`, this.bookmarkConcepts(b))
  }

  private indexBookmark(id: string): void {
    const b = this.bmSrc.get(id)
    if (!b) return
    const title = b.title || ''
    const notes = b.notes || ''
    const attrs = b.attrNames.join(' ')
    const raw = [title, b.url || '', notes, b.username || '', attrs, '', '', '', '', '']
    this.putDoc({
      key: `b:${id}`, id, kind: 'bm', alive: true, fields: [], raw,
      pyMaps: [],
      useCount: b.useCount || 0, title, url: b.url || '',
    })
    this.setBookmarkConcepts(b)
  }

  private indexGroup(id: string): void {
    const g = this.grpSrc.get(id)
    if (!g) return
    const childTitles: string[] = []
    const childUrls: string[] = []
    for (const bid of g.bookmarkIds) {
      const b = this.bmSrc.get(bid)
      if (b) { childTitles.push(b.title || ''); childUrls.push(b.url || '') }
    }
    const name = g.name || ''
    const ct = childTitles.join(' ')
    const cu = childUrls.join(' ')
    const attrs = g.attrNames.join(' ')
    const raw = [name, attrs, ct, cu, '', '', '', '', '', htmlToPlainText(g.notes)]
    this.putDoc({
      key: `g:${id}`, id, kind: 'grp', alive: true, fields: [], raw,
      pyMaps: [],
      useCount: g.useCount || 0, title: name, bookmarkIds: g.bookmarkIds,
    })
    const concepts: Array<{ key: string; label?: string }> = []
    for (const a of g.attrNames) if (a) concepts.push({ key: `a:${a.toLowerCase()}`, label: a })
    if (g.categoryId) concepts.push({ key: `c:${g.categoryId}`, label: g.categoryName || undefined })
    concepts.push({ key: `g:${id}`, label: name || undefined })
    this.graph.set(`g:${id}`, concepts)
  }

  // 恢复时已有倒排表，直到候选需要精确匹配时才生成拼音与高亮映射。
  private prepareFields(rec: DocRec): void {
    if (rec.fields.length) return
    const offset = rec.kind === 'bm' ? 5 : 4
    const primary = buildPinyinField(rec.raw[0], this.py)
    const secondary = buildPinyinField(rec.raw[2], this.py, NOTES_PINYIN_MAX)
    const compact = compactField(rec.raw[0])
    const f = rec.fields = rec.raw.map(text => text.toLowerCase())
    f[offset] = primary.full
    f[offset + 1] = primary.ini
    f[offset + 2] = secondary.full
    f[offset + 3] = secondary.ini
    f[offset + 4] = compact.text
    rec.pyMaps = pyMapsOf(10, [[offset, primary, 'full'], [offset + 1, primary, 'ini'],
      [offset + 2, secondary, 'full'], [offset + 3, secondary, 'ini']])
    rec.pyMaps[offset + 4] = compact.map
  }

  private putDoc(rec: DocRec): void {
    this.removeDoc(rec.key, false)
    const slot = this.slots.length
    this.slots.push(rec)
    this.byKey.set(rec.key, slot)
    this.alive[rec.kind]++
    if (this.restoring) return
    this.prepareFields(rec)
    // 同一文档连续写入，用倒排表末尾去重，无需为每条文档保留 gram 集合。
    for (const field of rec.fields) {
      let prev = -1
      for (let i = 0; i < field.length; i++) {
        const c = field.charCodeAt(i)
        if (c === 32 || c === 10 || c === 9) { prev = -1; continue }
        this.append(c, slot)
        if (prev >= 0) this.append(pairKey(prev, c), slot)
        prev = c
      }
    }
  }

  private append(key: number, slot: number): void {
    const list = this.postings.get(key)
    if (!list) this.postings.set(key, [slot])
    else if (list[list.length - 1] !== slot) list.push(slot)
  }

  private removeDoc(key: string, dropGraph = true): void {
    const slot = this.byKey.get(key)
    if (slot === undefined) return
    const rec = this.slots[slot]
    if (rec.alive) {
      rec.alive = false
      this.dead++
      this.alive[rec.kind]--
      // 释放大字段，墓碑只留骨架（倒排表里的残留槽位在查询时按 alive 跳过）
      rec.fields = []
      rec.raw = []
      rec.pyMaps = []
    }
    this.byKey.delete(key)
    if (dropGraph) this.graph.remove(key)
  }

  private maybeCompact(): void {
    if (this.dead < COMPACT_MIN || this.dead / Math.max(1, this.slots.length) < COMPACT_RATIO) return
    this.compact()
  }

  /** 压实：丢弃墓碑，按旧槽位顺序重新编号并重建倒排表（无需重算拼音） */
  compact(): void {
    const remap = new Int32Array(this.slots.length).fill(-1)
    let count = 0
    for (let i = 0; i < this.slots.length; i++) {
      const rec = this.slots[i]
      if (!rec.alive) continue
      this.byKey.set(rec.key, count)
      remap[i] = count
      this.slots[count++] = rec
    }
    this.slots.length = count
    this.dead = 0
    for (const [key, list] of this.postings) {
      let n = 0
      for (const old of list) {
        const slot = remap[old]
        if (slot >= 0) list[n++] = slot
      }
      if (n) list.length = n
      else this.postings.delete(key)
    }
  }

  // ───────────────────────── 查询 ─────────────────────────

  /** 候选：该词全部 gram 倒排表求交（升序归并），稀有 gram 先交以尽快缩小集合 */
  private candidates(term: string): readonly number[] {
    const grams = queryGrams(term)
    if (!grams.length) return EMPTY
    const lists: number[][] = []
    for (const g of grams) {
      const l = this.postings.get(gramKey(g))
      if (!l) return EMPTY
      lists.push(l)
    }
    lists.sort((a, b) => a.length - b.length)
    let cur: readonly number[] = lists[0]
    for (let k = 1; k < lists.length && cur.length; k++) cur = intersectSorted(cur, lists[k])
    return cur
  }

  /** 容错候选：bigram 重合率 ≥ ratio 的文档（错别字 / 少打一个字母） */
  private fuzzyCandidates(term: string, ratio = 0.7): Map<number, number> {
    const grams = queryGrams(term)
    const need = Math.max(2, Math.ceil(grams.length * ratio))
    const counter = new Map<number, number>()
    for (const g of grams) {
      for (const s of this.postings.get(gramKey(g)) || EMPTY) counter.set(s, (counter.get(s) || 0) + 1)
    }
    const out = new Map<number, number>()
    for (const [s, c] of counter) if (c >= need) out.set(s, c / grams.length)
    return out
  }

  search(query: string, opts: SearchOptions): SearchHit[] {
    const terms = splitTerms(query)
    if (!terms.length) return []
    const wantBm = opts.kinds !== 'grp'
    const wantGrp = opts.kinds !== 'bm'
    const kindOk = (r: DocRec) => r.alive && ((r.kind === 'bm' && wantBm) || (r.kind === 'grp' && wantGrp))

    // 1. 逐词求候选并校验；稀有词先处理，后续词只在已存活集合上校验
    const order = terms.map(t => ({ t, c: this.candidates(t) })).sort((a, b) => a.c.length - b.c.length)
    let acc: Map<number, number> | null = null
    const matchesBySlot = new Map<number, Array<{ f: number; pos: number; len: number }>>()
    const N = Math.max(1, this.alive.bm + this.alive.grp)

    for (const { t, c } of order) {
      const next = new Map<number, number>()
      const scoreTerm = (slot: number, s: number) => {
        if (acc && !acc.has(slot)) return
        next.set(slot, (acc ? acc.get(slot)! : 0) + s)
      }
      const verified: Array<[number, number]> = []
      const scan = acc ? [...acc.keys()].filter(s => binaryHas(c, s)) : c
      for (const slot of scan) {
        const rec = this.slots[slot]
        if (!kindOk(rec)) continue
        this.prepareFields(rec)
        const fields = rec.kind === 'bm' ? BM_FIELDS : GRP_FIELDS
        let best = 0
        for (let f = 0; f < rec.fields.length; f++) {
          const text = rec.fields[f]
          if (!text) continue
          let pos = text.indexOf(t)
          // 全拼须从某个字的开头命中（搜「ai」不该命中「平台」的 pingt·ai），与小库 Fuse 路径同口径
          const map = fields[f].pyOf >= 0 ? rec.pyMaps[f] : null
          if (map) while (pos > 0 && map[pos] === map[pos - 1]) pos = text.indexOf(t, pos + 1)
          if (pos < 0) continue
          const s = fields[f].weight * positionBonus(text, pos, t.length)
          if (s > best) best = s
          if (opts.highlights) {
            let arr = matchesBySlot.get(slot)
            if (!arr) { arr = []; matchesBySlot.set(slot, arr) }
            arr.push({ f, pos, len: t.length })
          }
        }
        if (best > 0) verified.push([slot, best])
      }
      if (verified.length) {
        const idf = Math.log(1 + N / (1 + verified.length))
        for (const [slot, s] of verified) scoreTerm(slot, s * idf)
      } else if (t.length >= 4) {
        // 容错：精确子串全部落空时按 bigram 重合率兜底（分数打折，不出高亮）
        const fz = this.fuzzyCandidates(t)
        const idf = Math.log(1 + N / (1 + fz.size))
        for (const [slot, r] of fz) {
          if (!kindOk(this.slots[slot])) continue
          scoreTerm(slot, 0.3 * r * idf)
        }
      }
      acc = next
      if (!acc.size) break
    }

    const kwScores = acc || new Map<number, number>()

    // 2. 标签图谱：查询词激活概念 → 1 阶共现扩散
    const active = this.graph.activate(terms)
    const neigh = active.size ? this.graph.neighbors(active) : new Map<string, number>()
    const graphScore = (key: string): number => {
      if (!active.size) return 0
      let s = 0
      for (const c of this.graph.conceptsOf(key)) {
        if (active.has(c)) s += 1
        else s += (neigh.get(c) || 0) * 0.6
      }
      return Math.min(2, s)
    }

    const scored = new Map<number, { kw: number; graph: number }>()
    for (const [slot, kw] of kwScores) scored.set(slot, { kw, graph: graphScore(this.slots[slot].key) })
    if (opts.expandGraph && active.size) {
      for (const c of [...active, ...neigh.keys()]) {
        for (const key of this.graph.docsOf(c) || []) {
          const slot = this.byKey.get(key)
          if (slot === undefined || scored.has(slot) || !kindOk(this.slots[slot])) continue
          scored.set(slot, { kw: 0, graph: graphScore(key) })
        }
      }
    }

    // 3. 混合打分与截断
    const bm: SearchHit[] = []
    const grp: SearchHit[] = []
    for (const [slot, { kw, graph }] of scored) {
      const rec = this.slots[slot]
      const score = kw + (kw > 0 ? 0.35 : 0.2) * graph + 0.05 * Math.log1p(rec.useCount)
      const hit: SearchHit = { id: rec.id, kind: rec.kind, score, kw, graph, title: rec.title }
      if (rec.kind === 'bm') { hit.url = rec.url; bm.push(hit) } else { hit.bookmarkIds = rec.bookmarkIds; grp.push(hit) }
    }
    const byScore = (a: SearchHit, b: SearchHit) => b.score - a.score || (a.id < b.id ? -1 : 1)
    bm.sort(byScore)
    grp.sort(byScore)
    const bmOut = opts.limit !== undefined ? bm.slice(0, opts.limit) : bm
    const grpLimit = opts.groupLimit ?? opts.limit
    const grpOut = grpLimit !== undefined ? grp.slice(0, grpLimit) : grp
    if (opts.highlights) {
      for (const h of [...grpOut, ...bmOut]) {
        const slot = this.byKey.get(`${h.kind === 'bm' ? 'b' : 'g'}:${h.id}`)
        if (slot !== undefined) this.attachHighlights(h, this.slots[slot], matchesBySlot.get(slot) || [])
      }
    }
    return [...grpOut, ...bmOut]
  }

  private attachHighlights(hit: SearchHit, rec: DocRec, matches: Array<{ f: number; pos: number; len: number }>): void {
    const fields = rec.kind === 'bm' ? BM_FIELDS : GRP_FIELDS
    const ranges: Record<string, Array<[number, number]>> = {}
    const texts: Record<string, string> = {}
    for (const m of matches) {
      const def = fields[m.f]
      let srcField = m.f
      let start = m.pos
      let end = m.pos + m.len - 1
      if (def.pyOf >= 0) {
        const map = rec.pyMaps[m.f]
        if (!map || !map.length) continue
        srcField = def.pyOf
        start = map[m.pos]
        end = map[Math.min(map.length - 1, m.pos + m.len - 1)]
        if (start === undefined || end === undefined) continue
      }
      const raw = rec.raw[srcField]
      // 小写化改变长度的罕见字符（如 İ）会让下标错位：此时放弃该字段高亮
      if (!raw || raw.length !== rec.fields[srcField].length) continue
      const label = fields[srcField].label
      texts[label] = raw
      ;(ranges[label] ||= []).push([start, end])
    }
    for (const k of Object.keys(ranges)) ranges[k] = mergeRanges(ranges[k])
    hit.highlights = ranges
    hit.texts = texts
  }
}

// ───────────────────────── 工具函数 ─────────────────────────

function pyMapsOf(n: number, defs: Array<[number, PinyinField, 'full' | 'ini']>): Array<number[] | null> {
  const out: Array<number[] | null> = new Array(n).fill(null)
  for (const [i, f, which] of defs) out[i] = which === 'full' ? f.fullMap : f.iniMap
  return out
}

/**
 * 去空白副本（小写）+ 回映射表。原文不含空白时返回空串（与原字段相同，不重复索引）。
 * 只用于标题 / 组名这类短字段：备注、成员标题拼接串去空白会制造跨词假命中。
 */
function compactField(text: string): { text: string; map: number[] | null } {
  if (!text || !/\s/.test(text)) return { text: '', map: null }
  let out = ''
  const map: number[] = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (/\s/.test(ch)) continue
    const lc = ch.toLowerCase()
    if (lc.length !== 1) return { text: '', map: null }
    out += lc
    map.push(i)
  }
  return { text: out, map }
}

/** 查询切词：小写、按空白切分、去重；整串为空返回 [] */
export function splitTerms(q: string): string[] {
  const parts = q.toLowerCase().trim().split(/\s+/).filter(Boolean)
  return [...new Set(parts)]
}

/** 位置加成：字段开头 ×1.5，词边界 ×1.2；短字段里命中占比越大越相关 */
function positionBonus(text: string, pos: number, len: number): number {
  let b = 1
  if (pos === 0) b = 1.5
  else {
    const prev = text[pos - 1]
    if (prev === ' ' || prev === '/' || prev === '.' || prev === '-' || prev === '_') b = 1.2
  }
  const coverage = len / Math.max(len, text.length)
  return b * (0.75 + 0.25 * coverage)
}

function intersectSorted(a: readonly number[], b: readonly number[]): number[] {
  const out: number[] = []
  // 长度悬殊时对长表二分，否则双指针归并
  if (b.length > a.length * 16) {
    for (const x of a) if (binaryHas(b, x)) out.push(x)
    return out
  }
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    const x = a[i]
    const y = b[j]
    if (x === y) { out.push(x); i++; j++ } else if (x < y) i++
    else j++
  }
  return out
}

function binaryHas(arr: readonly number[], x: number): boolean {
  let lo = 0
  let hi = arr.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const v = arr[mid]
    if (v === x) return true
    if (v < x) lo = mid + 1
    else hi = mid - 1
  }
  return false
}

// 与 queryGrams 的 UTF-16 切片一致，单字和双字使用不相交的区间。
function pairKey(a: number, b: number): number { return (a + 1) * 65536 + b }
function gramKey(g: string): number {
  return g.length === 1 ? g.charCodeAt(0) : pairKey(g.charCodeAt(0), g.charCodeAt(1))
}
