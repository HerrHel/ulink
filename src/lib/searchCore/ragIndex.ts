/**
 * searchCore/ragIndex.ts — 增量 BM25 知识切片索引（端侧 RAG 内核，Worker / 主线程通用）
 *
 * 由 ai/localRAG.ts 的 VaultKnowledgeEngine 拆出纯计算部分并改造为增量 + 倒排：
 * - 旧实现：任一数据变化 → 全量重切片 + 全量 tokenize；每次查询对**全部**切片现建
 *   词频 Map 计算 BM25（万级 ~70ms/次），且同步挖掘图谱（组内成员 O(G·B) find）。
 * - 新实现：切片按来源（书签 / 组）增量替换；每个切片入库时一次性算好词频；
 *   df 直接取倒排表大小；查询只对「查询词 / 图谱邻居词 / 概念关键词」的倒排并集
 *   与「概念域名命中」的切片打分，与库大小基本无关。
 *
 * 切片口径、打分公式、理由文案与旧实现保持一致（见 localRAG.test.ts）。
 * 依赖 localStorage 的自进化图谱（evolvingGraph）不进本模块：其邻居由调用方算好传入。
 */
import { CONCEPT_ONTOLOGY } from '../ai/knowledge/conceptOntology.js'
import type { ConceptCluster } from '../ai/knowledge/types.js'
import { hostOf, htmlToPlainText, tokenizeText } from './text.js'
import type { DataPatch, RagChunk, RagNeighbor, SlimBookmark, SlimGroup } from './types.js'

interface ChunkRec {
  chunk: RagChunk
  tf: Map<string, number>
  len: number
  titleLower: string
  contentLower: string
  host: string
}

/** 笔记文本分块（长笔记按段落切为 ≤maxChunkLen 的语义单元）—— 原样迁移 */
export function chunkNoteText(text: string, maxChunkLen = 350): string[] {
  if (!text) return []
  if (text.length <= maxChunkLen) return [text]
  const paragraphs = text.split('\n').filter(p => p.trim().length > 0)
  const chunks: string[] = []
  let current = ''
  for (const para of paragraphs) {
    if (current && (current.length + para.length > maxChunkLen)) {
      chunks.push(current.trim())
      current = ''
    }
    current += (current ? '\n' : '') + para
  }
  if (current.trim()) chunks.push(current.trim())
  return chunks.length ? chunks : [text.slice(0, maxChunkLen)]
}

export class RagCore {
  private recs = new Map<string, ChunkRec>()
  private bySource = new Map<string, string[]>()
  private postings = new Map<string, Set<string>>()
  private hostIndex = new Map<string, Set<string>>()
  private totalLen = 0

  private bms = new Map<string, SlimBookmark>()
  private grps = new Map<string, SlimGroup>()
  private bmToGroups = new Map<string, Set<string>>()
  private parentToChildren = new Map<string, Set<string>>()

  get size(): number { return this.recs.size }

  clear(): void {
    this.recs.clear(); this.bySource.clear(); this.postings.clear(); this.hostIndex.clear()
    this.totalLen = 0
    this.bms.clear(); this.grps.clear(); this.bmToGroups.clear(); this.parentToChildren.clear()
  }

  applyPatch(patch: DataPatch): void {
    if (patch.reset) this.clear()
    const dirtyBms = new Set<string>()
    const dirtyGrps = new Set<string>()

    for (const id of patch.removedGroups || []) {
      const g = this.grps.get(id)
      if (g) for (const bid of g.bookmarkIds) this.bmToGroups.get(bid)?.delete(id)
      this.grps.delete(id)
      this.dropSource(`g:${id}`)
    }
    for (const id of patch.removedBookmarks || []) {
      const b = this.bms.get(id)
      if (b?.parentId) this.parentToChildren.get(b.parentId)?.delete(id)
      this.bms.delete(id)
      this.dropSource(`b:${id}`)
      for (const g of this.bmToGroups.get(id) || []) dirtyGrps.add(g)
      for (const c of this.parentToChildren.get(id) || []) dirtyBms.add(c)
    }
    for (const b of patch.bookmarks || []) {
      const prev = this.bms.get(b.id)
      if (prev?.parentId && prev.parentId !== b.parentId) this.parentToChildren.get(prev.parentId)?.delete(b.id)
      if (b.parentId) {
        let s = this.parentToChildren.get(b.parentId)
        if (!s) { s = new Set(); this.parentToChildren.set(b.parentId, s) }
        s.add(b.id)
      }
      this.bms.set(b.id, b)
      dirtyBms.add(b.id)
      // 标题/网址变化影响：子书签的「从属父站点」与所属组的「关联工具」摘要
      if (!prev || prev.title !== b.title || prev.url !== b.url) {
        for (const c of this.parentToChildren.get(b.id) || []) dirtyBms.add(c)
        for (const g of this.bmToGroups.get(b.id) || []) dirtyGrps.add(g)
      }
    }
    for (const g of patch.groups || []) {
      const prev = this.grps.get(g.id)
      if (prev) for (const bid of prev.bookmarkIds) this.bmToGroups.get(bid)?.delete(g.id)
      for (const bid of g.bookmarkIds) {
        let s = this.bmToGroups.get(bid)
        if (!s) { s = new Set(); this.bmToGroups.set(bid, s) }
        s.add(g.id)
      }
      this.grps.set(g.id, g)
      dirtyGrps.add(g.id)
    }
    for (const id of dirtyBms) if (this.bms.has(id)) this.chunkBookmark(this.bms.get(id)!)
    for (const id of dirtyGrps) if (this.grps.has(id)) this.chunkGroup(this.grps.get(id)!)
  }

  private chunkBookmark(b: SlimBookmark): void {
    const title = b.title || ''
    const url = b.url || ''
    if (!title && !url) { this.dropSource(`b:${b.id}`); return }
    const notes = htmlToPlainText(b.notes)
    const parent = b.parentId ? this.bms.get(b.parentId) : undefined
    const hierarchy = parent ? `从属父站点: ${parent.title || ''}; ` : ''
    this.setSource(`b:${b.id}`, [{
      id: `bm-${b.id}`,
      sourceType: 'bookmark',
      sourceId: b.id,
      title,
      url,
      content: `${hierarchy}${notes ? `简介/笔记: ${notes}` : `域名: ${hostOf(url)}`}`,
      tags: b.attrNames.slice(),
      category: b.categoryName || '未分类',
    }])
  }

  private chunkGroup(g: SlimGroup): void {
    const name = g.name || ''
    const plainNotes = htmlToPlainText(g.notes)
    if (!name && !plainNotes) { this.dropSource(`g:${g.id}`); return }
    const category = g.categoryName || '未分类'
    const tags = g.attrNames.slice()
    const members: string[] = []
    for (const id of g.bookmarkIds) {
      const b = this.bms.get(id)
      if (!b) continue
      members.push(`${b.title || ''} (${hostOf(b.url || '')})`)
      if (members.length === 8) break
    }
    const memberSummary = members.join('、')
    const noteChunks = chunkNoteText(plainNotes)
    const out: RagChunk[] = []
    if (noteChunks.length === 0) {
      out.push({
        id: `grp-${g.id}-summary`, sourceType: 'group_note', sourceId: g.id,
        title: `笔记组: ${name}`,
        content: memberSummary ? `包含工具: ${memberSummary}` : '暂无详细描述',
        tags, category,
      })
    } else {
      noteChunks.forEach((chunkText, idx) => {
        out.push({
          id: `grp-${g.id}-p${idx}`, sourceType: 'group_note', sourceId: g.id,
          title: `笔记组: ${name}${noteChunks.length > 1 ? ` (段落 ${idx + 1})` : ''}`,
          content: memberSummary ? `${chunkText}\n关联工具: ${memberSummary}` : chunkText,
          tags, category,
        })
      })
    }
    this.setSource(`g:${g.id}`, out)
  }

  private setSource(key: string, chunks: RagChunk[]): void {
    this.dropSource(key)
    const ids: string[] = []
    for (const c of chunks) {
      const tokens = tokenizeText(`${c.title} ${c.content} ${c.category} ${c.tags.join(' ')} ${c.url || ''}`)
      const tf = new Map<string, number>()
      for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1)
      const host = c.url ? hostOf(c.url).toLowerCase() : ''
      this.recs.set(c.id, {
        chunk: c, tf, len: tokens.length,
        titleLower: c.title.toLowerCase(), contentLower: c.content.toLowerCase(), host,
      })
      this.totalLen += tokens.length
      for (const t of tf.keys()) {
        let s = this.postings.get(t)
        if (!s) { s = new Set(); this.postings.set(t, s) }
        s.add(c.id)
      }
      if (host) {
        let s = this.hostIndex.get(host)
        if (!s) { s = new Set(); this.hostIndex.set(host, s) }
        s.add(c.id)
      }
      ids.push(c.id)
    }
    if (ids.length) this.bySource.set(key, ids)
  }

  private dropSource(key: string): void {
    const ids = this.bySource.get(key)
    if (!ids) return
    this.bySource.delete(key)
    for (const id of ids) {
      const rec = this.recs.get(id)
      if (!rec) continue
      this.recs.delete(id)
      this.totalLen -= rec.len
      for (const t of rec.tf.keys()) {
        const s = this.postings.get(t)
        if (!s) continue
        s.delete(id)
        if (!s.size) this.postings.delete(t)
      }
      if (rec.host) {
        const s = this.hostIndex.get(rec.host)
        s?.delete(id)
        if (s && !s.size) this.hostIndex.delete(rec.host)
      }
    }
  }

  private bm25(queryTokens: string[], rec: ChunkRec, k1 = 1.2, b = 0.75): number {
    if (rec.len === 0) return 0
    const N = this.recs.size
    const avg = N > 0 ? this.totalLen / N : 1
    let score = 0
    for (const q of queryTokens) {
      const tf = rec.tf.get(q) || 0
      if (tf === 0) continue
      const df = this.postings.get(q)?.size || 0
      const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1)
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (rec.len / avg))))
    }
    return score
  }

  /** 若干词的倒排并集 */
  private union(tokens: string[], into: Set<string>): void {
    for (const t of tokens) for (const id of this.postings.get(t) || []) into.add(id)
  }

  /**
   * 混合多路召回：BM25 + 自进化图谱邻居（调用方传入）+ 概念本体 + 关系提权。
   * 打分公式与理由文案沿用旧 VaultKnowledgeEngine.queryRelevantContext。
   */
  query(userQuery: string, maxChunks = 10, graphNeighbors: RagNeighbor[] = []): RagChunk[] {
    if (this.recs.size === 0) return []
    const raw = userQuery.trim()
    if (!raw) return []
    const queryTokens = tokenizeText(raw)
    if (queryTokens.length === 0) return []

    const matchedClusters: ConceptCluster[] = []
    const qLower = raw.toLowerCase()
    const qNormalized = qLower.replace(/\s+/g, '')
    for (const cluster of CONCEPT_ONTOLOGY) {
      const hit = (s: string) => {
        const k = s.toLowerCase()
        return qLower.includes(k) || qNormalized.includes(k.replace(/\s+/g, ''))
      }
      if (cluster.keywords.some(hit) || cluster.relatedTerms.some(hit)) matchedClusters.push(cluster)
    }

    // 候选集：查询词倒排 ∪ 图谱邻居词倒排 ∪ 概念关键词倒排 ∪ 概念域名命中
    const cand = new Set<string>()
    this.union(queryTokens, cand)
    const neighborLower = graphNeighbors.map(n => ({ ...n, lower: n.name.toLowerCase() }))
    for (const n of neighborLower) this.union(tokenizeText(n.name), cand)
    const clusterKwLower = matchedClusters.map(c => c.keywords.map(k => k.toLowerCase()))
    for (const kws of clusterKwLower) for (const kw of kws) this.union(tokenizeText(kw), cand)
    if (matchedClusters.length) {
      for (const [host, ids] of this.hostIndex) {
        if (matchedClusters.some(c => c.domains.some(d => host === d || host.includes(d)))) {
          for (const id of ids) cand.add(id)
        }
      }
    }

    const graphMaxWeight = graphNeighbors.reduce((m, n) => Math.max(m, n.weight), 0)
    // 关系提权只需要前五名。同分时沿用候选遍历顺序，与原先稳定排序一致。
    const top: Array<{ sourceId: string; score: number }> = []
    const scored: Array<{ chunk: RagChunk; score: number; reasons: string[]; rank: number }> = []
    for (const id of cand) {
      const rec = this.recs.get(id)!
      let score = this.bm25(queryTokens, rec)
      const reasons: string[] = []
      if (score > 0) reasons.push('关键词文本吻合')
      if (queryTokens.some(qt => rec.titleLower.includes(qt))) {
        score += 3.0
        reasons.push('标题精准匹配')
      }
      for (const gn of neighborLower) {
        if (rec.titleLower.includes(gn.lower) || rec.contentLower.includes(gn.lower)) {
          const rel = graphMaxWeight > 0 ? gn.weight / graphMaxWeight : 0
          score += Math.min(3.0, rel * 3.0)
          reasons.push(`动态图谱关联「${gn.name}」`)
        }
      }
      for (let ci = 0; ci < matchedClusters.length; ci++) {
        const cluster = matchedClusters[ci]
        if (rec.host && cluster.domains.some(d => rec.host === d || rec.host.includes(d))) {
          score += 5.0
          reasons.push(`核心技术概念「${cluster.name}」同源站点`)
        } else if (clusterKwLower[ci].some(kw => rec.titleLower.includes(kw) || rec.contentLower.includes(kw))) {
          score += 2.5
          reasons.push(`命中意图概念「${cluster.name}」`)
        }
      }
      if (score > 0.5) {
        scored.push({ chunk: rec.chunk, score, reasons, rank: score })
        if (top.length < 5 || score > top[4].score) {
          let pos = top.length
          while (pos && score > top[pos - 1].score) pos--
          top.splice(pos, 0, { sourceId: rec.chunk.sourceId, score })
          if (top.length > 5) top.pop()
        }
      }
    }
    if (!scored.length) return []

    // 关系提权：排名前 5 的来源若是笔记组，其各段落一并提权（组笔记是高密度上下文）
    const topSourceIds = new Set(top.map(s => s.sourceId))
    for (const s of scored) {
      if (s.chunk.sourceType === 'group_note' && topSourceIds.has(s.chunk.sourceId)) s.rank += 2.0
    }
    type Hit = typeof scored[number]
    const compare = (a: Hit, b: Hit) => b.rank - a.rank || (a.chunk.id < b.chunk.id ? -1 : 1)
    // 对话通常只取前十条。大结果集只维护有序前缀，避免整表排序和排序临时数组。
    if (Number.isInteger(maxChunks) && maxChunks > 0 && maxChunks <= 32 && scored.length > maxChunks * 4) {
      const best: Hit[] = []
      for (const hit of scored) {
        if (best.length === maxChunks && compare(hit, best[maxChunks - 1]) >= 0) continue
        let i = best.length
        while (i && compare(hit, best[i - 1]) < 0) i--
        best.splice(i, 0, hit)
        if (best.length > maxChunks) best.pop()
      }
      scored.length = 0
      scored.push(...best)
    } else scored.sort(compare)
    // 只复制最终命中的切片并生成理由，展示分数仍为提权前的原分。
    return scored.slice(0, maxChunks).map(s => ({
      ...s.chunk, score: Math.round(s.score * 10) / 10, matchedReason: s.reasons.join(' · '),
    }))
  }
}

/** 普通搜索只需倒排索引。第一次 AI 查询才从最新数据建切片，此后沿用增量更新。 */
export class DeferredRag {
  private core: RagCore | undefined
  constructor(private readonly snapshot: () => DataPatch) {}

  get size(): number { return this.core?.size ?? 0 }

  applyPatch(patch: DataPatch): void {
    if (patch.reset) this.core = undefined
    else if (this.core) {
      try { this.core.applyPatch(patch) }
      catch (err) { this.core = undefined; throw err }
    }
  }

  query(...args: Parameters<RagCore['query']>): RagChunk[] {
    if (!this.core) {
      const core = new RagCore()
      core.applyPatch(this.snapshot())
      this.core = core
    }
    return this.core.query(...args)
  }
}
