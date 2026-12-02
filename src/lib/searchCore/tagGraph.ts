/**
 * searchCore/tagGraph.ts — 增量标签共现图谱（纯内存，可在 Worker 中运行）
 *
 * 与 ai/evolvingGraph.ts 的区别：后者是「衰减式自进化」图谱（持久化到 localStorage、
 * 每次全量重挖），适合 AI 对话侧的长期偏好；这里是**精确计数**的共现图——每个文档
 * 携带一组「概念」（属性标签 / 分类 / 所属组），文档增删改时 ±1 维护节点频次与
 * 两两共现次数，O(概念数²) 增量更新，任何时刻都与当前数据严格一致，可直接参与打分。
 *
 * 相关度：cosine(a,b) = C(a,b) / sqrt(n(a)·n(b))，天然在 [0,1]，大标签不会淹没小标签。
 */

export class TagCooccurrenceGraph {
  private nodeCount = new Map<string, number>()
  private pairCount = new Map<string, Map<string, number>>()
  private docConcepts = new Map<string, string[]>()
  /** 概念 → 携带该概念的文档 key（供图谱召回） */
  private conceptDocs = new Map<string, Set<string>>()
  /** 概念展示名（小写比较用 key，展示用原名） */
  private labels = new Map<string, string>()

  get size(): number { return this.nodeCount.size }

  set(docKey: string, concepts: Array<{ key: string; label?: string }>): void {
    this.remove(docKey)
    const keys: string[] = []
    const seen = new Set<string>()
    for (const c of concepts) {
      if (!c.key || seen.has(c.key)) continue
      seen.add(c.key)
      keys.push(c.key)
      if (c.label) this.labels.set(c.key, c.label)
    }
    if (!keys.length) return
    this.docConcepts.set(docKey, keys)
    for (const k of keys) {
      this.nodeCount.set(k, (this.nodeCount.get(k) || 0) + 1)
      let docs = this.conceptDocs.get(k)
      if (!docs) { docs = new Set(); this.conceptDocs.set(k, docs) }
      docs.add(docKey)
    }
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        this.bump(keys[i], keys[j], 1)
        this.bump(keys[j], keys[i], 1)
      }
    }
  }

  remove(docKey: string): void {
    const keys = this.docConcepts.get(docKey)
    if (!keys) return
    this.docConcepts.delete(docKey)
    for (const k of keys) {
      const n = (this.nodeCount.get(k) || 0) - 1
      if (n <= 0) {
        this.nodeCount.delete(k)
        this.pairCount.delete(k)
        this.labels.delete(k)
      } else {
        this.nodeCount.set(k, n)
      }
      this.conceptDocs.get(k)?.delete(docKey)
      if (!this.conceptDocs.get(k)?.size) this.conceptDocs.delete(k)
    }
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        this.bump(keys[i], keys[j], -1)
        this.bump(keys[j], keys[i], -1)
      }
    }
  }

  clear(): void {
    this.nodeCount.clear(); this.pairCount.clear(); this.docConcepts.clear()
    this.conceptDocs.clear(); this.labels.clear()
  }

  private bump(a: string, b: string, d: number): void {
    let m = this.pairCount.get(a)
    if (!m) {
      if (d < 0 || !this.nodeCount.has(a)) return
      m = new Map(); this.pairCount.set(a, m)
    }
    const v = (m.get(b) || 0) + d
    if (v <= 0) m.delete(b)
    else m.set(b, v)
  }

  conceptsOf(docKey: string): readonly string[] {
    return this.docConcepts.get(docKey) || []
  }

  docsOf(concept: string): ReadonlySet<string> | undefined {
    return this.conceptDocs.get(concept)
  }

  /**
   * 用查询词激活概念：概念展示名包含查询词，或查询词包含概念名（概念名 ≥2 字）。
   * 只有带展示名的概念（属性 / 分类 / 组名）可被文本激活；无名概念只参与扩散。
   */
  activate(terms: string[]): Set<string> {
    const out = new Set<string>()
    if (!terms.length) return out
    for (const [key, label] of this.labels) {
      const l = label.toLowerCase()
      if (!l) continue
      for (const t of terms) {
        if (t.length < 2) continue
        if (l.includes(t) || (l.length >= 2 && t.includes(l))) { out.add(key); break }
      }
    }
    return out
  }

  /** 1 阶扩散：激活集合的邻居 → cosine 相关度（取各激活源的最大值），已激活的不返回 */
  neighbors(active: Set<string>, max = 12, minWeight = 0.08): Map<string, number> {
    const acc = new Map<string, number>()
    for (const a of active) {
      const na = this.nodeCount.get(a) || 0
      const m = this.pairCount.get(a)
      if (!na || !m) continue
      for (const [b, c] of m) {
        if (active.has(b)) continue
        const nb = this.nodeCount.get(b) || 0
        if (!nb) continue
        const w = c / Math.sqrt(na * nb)
        if (w >= minWeight && w > (acc.get(b) || 0)) acc.set(b, w)
      }
    }
    if (acc.size <= max) return acc
    return new Map([...acc.entries()].sort((x, y) => y[1] - x[1]).slice(0, max))
  }

  label(key: string): string | undefined { return this.labels.get(key) }
}
