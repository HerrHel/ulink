/**
 * searchFuse.ts — 小库检索的 Fuse 引擎与多词匹配（由 search.ts 用到搜索时才加载，不进首屏）
 */
import Fuse from 'fuse.js'
import { isThreePartCipher } from '../crypto.js'
import { stripTags } from '../utils.js'
import type { SiblingGroup } from '../types.js'

export { Fuse as FuseClass }

export interface FuseHit<T> {
  item: T
  matches?: ReadonlyArray<{ key?: string; value?: string; indices: ReadonlyArray<readonly [number, number]> }>
}
interface FuseLike<T> {
  search: (q: string, opts?: { limit?: number }) => FuseHit<T>[]
}

/** 逐词检索最多几个词：粘贴整段文字时不必每次按键都查几十遍 */
const MAX_TERMS = 6

// 搜索建议与卡片过滤共用同一个不可变索引。只复用原始命中，正文补充、排序与截断每次单独处理。
// 索引随数据版本、换仓或解锁重建，旧查询随旧实例回收。
const recentTerms = new WeakMap<object, Map<string, FuseHit<unknown>[]>>()
function searchTerm<T>(fuse: FuseLike<T>, term: string, accept?: (hit: FuseHit<T>, term: string) => boolean): FuseHit<T>[] {
  const cache = recentTerms.get(fuse)
  const cached = cache?.get(term)
  if (cached) return cached.slice() as FuseHit<T>[]
  const found = fuse.search(term)
  const hits = accept ? found.filter(h => accept(h, term)) : found
  if (term.length <= 128 && hits.length <= 256) {
    const terms = cache ?? new Map<string, FuseHit<unknown>[]>()
    if (!cache) recentTerms.set(fuse, terms)
    if (terms.size >= 6) terms.delete(terms.keys().next().value!)
    terms.set(term, hits.slice())
  }
  return hits
}

/**
 * Fuse 检索 + 多词 AND。
 * Fuse 把「前端 掘金」当成一个连续的词，词序不同或中间隔了字就搜不到；这里整串命中排在前面，
 * 其后补上每个词都命中的条目，与大规模引擎（searchCore/hybridIndex）的口径一致。
 * accept：剔除 Fuse 的假命中（拼音从字的中间开始），同一个 fuse 实例须始终传同一套规则。
 * literal：Fuse 索引之外的字面命中（笔记正文），返回该词命中的条目，排在 Fuse 命中之后。
 */
export function fuseSearch<T extends { id: string }>(
  fuse: FuseLike<T>,
  q: string,
  limit?: number,
  literal?: (term: string) => T[],
  accept?: (hit: FuseHit<T>, term: string) => boolean,
): FuseHit<T>[] {
  const lookup = (term: string): FuseHit<T>[] => {
    const hits = searchTerm(fuse, term, accept)
    const extra = literal?.(term) || []
    if (!extra.length) return hits
    const seen = new Set(hits.map(h => h.item.id))
    return [...hits, ...extra.filter(item => !seen.has(item.id)).map(item => ({ item }))]
  }
  const out = lookup(q)
  const terms = [...new Set(q.toLowerCase().split(/\s+/).filter(Boolean))]
  if (terms.length > 1 && terms.length <= MAX_TERMS) {
    let acc: Map<string, { hit: FuseHit<T>; rank: number }> | null = null
    for (const term of terms) {
      const next = new Map<string, { hit: FuseHit<T>; rank: number }>()
      lookup(term).forEach((r, i) => {
        const prev = acc?.get(r.item.id)
        if (acc && !prev) return
        next.set(r.item.id, {
          hit: prev ? { item: r.item, matches: [...(prev.hit.matches || []), ...(r.matches || [])] } : r,
          rank: (prev?.rank || 0) + i,
        })
      })
      acc = next
      if (!acc.size) break
    }
    const seen = new Set(out.map(r => r.item.id))
    const extra = [...(acc?.values() || [])].filter(x => !seen.has(x.hit.item.id)).sort((a, b) => a.rank - b.rank)
    out.push(...extra.map(x => x.hit))
  }
  return limit === undefined ? out : out.slice(0, limit)
}

/** 笔记正文的纯文本（小写）。按原文缓存，改一条笔记不必全部重算 */
const _noteText = new Map<string, { html: string; text: string }>()

/** 正文含该词的笔记 id；单个字母 / 数字几乎每篇都有，不查正文 */
export function noteBodyMatcher(groups: SiblingGroup[]): (term: string) => Set<string> {
  const texts = new Map<string, string>()
  for (const g of groups) {
    const html = g.notes || ''
    if (!html || isThreePartCipher(html)) continue
    let cached = _noteText.get(g.id)
    if (cached?.html !== html) {
      cached = { html, text: stripTags(html).toLowerCase() }
      _noteText.set(g.id, cached)
    }
    texts.set(g.id, cached.text)
  }
  for (const id of _noteText.keys()) if (!texts.has(id)) _noteText.delete(id)
  // 仅在同一份正文索引内复用上次命中。退格、改词时重新查全部笔记。
  let previous = ''
  let hits = new Set<string>()
  return (term) => {
    const t = term.toLowerCase()
    if (/^[\x00-\x7f]?$/.test(t)) return new Set()
    if (previous === t) return new Set(hits)
    const candidates = previous && t.startsWith(previous) ? hits : texts.keys()
    const out = new Set<string>()
    for (const id of candidates) if (texts.get(id)!.includes(t)) out.add(id)
    previous = t
    hits = out
    return new Set(out)
  }
}

/** 数据整体替换 / 离开私密空间时清掉缓存的明文 */
export function clearNoteTextCache(): void {
  _noteText.clear()
}

/** 合并重叠 / 相邻的闭区间，按起点升序（多词命中同一字段时用） */
export function mergeMatchRanges(ranges: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = []
  for (const [start, end] of ranges.slice().sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1]
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end)
    else out.push([start, end])
  }
  return out
}
