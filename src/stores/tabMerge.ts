/**
 * tabMerge.ts — 多标签页保存时的合并
 *
 * 每次保存写的是整份快照。标签页没跟上别人的改动时（被浏览器冻结、正忙着同步、两边同时保存），
 * 直接写会把对方刚存的内容整份盖掉。发现数据库在本页读到之后被别人写过，就改为合并：
 * - 两边都有：取较新的；一样新取库里的
 * - 只在一边有：本页读到时就有 = 另一边彻底删除了 → 去掉；否则 = 新增 → 保留
 */
import { safeJsonParse } from '../lib/storageSafe.js'
import type { AppData } from '../types.js'
import type { DirtyShape } from './dirtyPersist.js'

type Item = { id: string; updatedAt?: number }
export const TABLES = ['bookmarks', 'siblingGroups', 'categories', 'customAttributes'] as const
export type Items = Record<(typeof TABLES)[number], Item[]>

const rows = (d: unknown, t: (typeof TABLES)[number]): Item[] => {
  const v = (d as Partial<Items> | null)?.[t]
  return Array.isArray(v) ? v : []
}

/** 一份数据里的全部条目，用作「本页读到时有哪些」的基准 */
export function idsOf(d: unknown): Set<string> {
  return new Set(TABLES.flatMap(t => rows(d, t).map(i => t + ':' + i.id)))
}

export function mergeTabs(mine: AppData, theirs: unknown, baseIds: Set<string>): AppData {
  const out = { ...mine } as AppData & Items
  for (const t of TABLES) {
    const left = new Map(rows(mine, t).map(i => [i.id, i]))
    const list: Item[] = []
    for (const item of rows(theirs, t)) {
      const own = left.get(item.id)
      left.delete(item.id)
      if (own) list.push((own.updatedAt || 0) > (item.updatedAt || 0) ? own : item)
      else if (!baseIds.has(t + ':' + item.id)) list.push(item)
    }
    for (const item of left.values()) if (!baseIds.has(t + ':' + item.id)) list.push(item)
    ;(out as Items)[t] = list
  }
  return out
}

/**
 * 合并两份待同步标记。不带版本号：任一方的「已入队」确认都只代表自己那部分，
 * 不能借此清掉另一方的标记（多推一次无害，漏推会丢修改）。
 */
export function mergeMarks(a: string | undefined, b: string | undefined): string {
  const [x, y] = [a, b].map(raw => safeJsonParse<Partial<DirtyShape>>(raw ?? null, {}))
  return JSON.stringify({
    dirty: [...new Set([...(x.dirty || []), ...(y.dirty || [])])],
    added: [...new Set([...(x.added || []), ...(y.added || [])])],
    deleted: [...(x.deleted || []), ...(y.deleted || [])],
    fields: [...(x.fields || []), ...(y.fields || [])],
  } satisfies DirtyShape)
}
