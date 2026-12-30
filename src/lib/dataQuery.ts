/**
 * dataQuery.ts — 数据查询纯函数（从 stores/data.ts 抽取）
 *
 * 仅含「过滤 / 排序 / 下标定位」等无副作用纯函数，不依赖 Pinia / 运行时状态，
 * 便于单测直测与 stores/data.ts 瘦身（TECH_DEBT A 类：过滤排序抽纯函数）。
 * 类型仅依赖 ./ui（排序模式）与 ../types（实体类型），无运行时副作用导入。
 */
import type { SortMode, SortDir } from '../stores/ui.js'

export type SortableItem = { useCount: number; order: number; updatedAt: number; pinnedAt?: number }

/**
 * 属性过滤：按激活 / 排除属性集合过滤实体列表。
 * 纯函数，依次对 activeAttrs 求交集、对 excludedAttrs 排除，返回新数组。
 */
export function _filterAttrs<T extends { attributes?: Record<string, boolean> }>(
  items: T[],
  { activeAttrs, excludedAttrs }: { activeAttrs: string[]; excludedAttrs: string[] },
): T[] {
  if (!activeAttrs.length && !excludedAttrs.length) return items
  return items.filter(i => {
    const attrs = i.attributes
    if (!attrs) return activeAttrs.length === 0
    for (let k = 0; k < activeAttrs.length; k++) {
      if (!attrs[activeAttrs[k]]) return false
    }
    for (let k = 0; k < excludedAttrs.length; k++) {
      if (attrs[excludedAttrs[k]]) return false
    }
    return true
  })
}

/**
 * 经 id→实体 Map 定位数组下标（O(1) 查实体 + indexOf）。
 * map 与数组偶发不同步时回退 findIndex，保证 CRUD 不丢写。
 */
export function _indexOfById<T extends { id: string }>(
  arr: T[], map: Record<string, T>, id: string,
): number {
  const item = map[id]
  if (item) {
    const idx = arr.indexOf(item)
    if (idx >= 0) return idx
  }
  return arr.findIndex(x => x.id === id)
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export function _sortItems<T extends SortableItem>(items: T[], { sortMode, sortDir }: { sortMode: SortMode; sortDir: SortDir }, nameKey: keyof T, dateKey: keyof T): void {
  const d = sortDir === 'asc' ? 1 : -1
  // 大列表排序时先提取一次响应式字段，避免比较器反复读取代理对象。
  if (items.length >= 64) {
    const direction = sortMode === 'dateDesc' ? -1 : sortMode === 'dateAsc' ? 1 : d
    const ranked = items.map(item => ({
      item, pin: item.pinnedAt ? 1 : 0,
      key: sortMode === 'title' ? String(item[nameKey] ?? '')
        : sortMode === 'useCount' ? finite(item.useCount)
          : sortMode === 'dateAsc' || sortMode === 'dateDesc' ? finite(item[dateKey]) : finite(item.order),
    }))
    ranked.sort((a, b) => b.pin - a.pin || direction * (typeof a.key === 'string'
      ? a.key.localeCompare(b.key as string) : a.key - (b.key as number)))
    for (let i = 0; i < items.length; i++) items[i] = ranked[i].item
    return
  }
  items.sort((a, b) => {
    // 置顶优先：pinnedAt 存在的项排最前，置顶项之间按当前排序模式排序
    const aPin = a.pinnedAt ? 1 : 0
    const bPin = b.pinnedAt ? 1 : 0
    if (aPin !== bPin) return bPin - aPin
    // 只读取当前排序字段，避免默认排序额外订阅每行的使用次数与更新时间。
    if (sortMode === 'title') return String(a[nameKey] ?? '').localeCompare(String(b[nameKey] ?? '')) * d
    if (sortMode === 'useCount') return (finite(a.useCount) - finite(b.useCount)) * d
    if (sortMode === 'dateDesc') return finite(b[dateKey]) - finite(a[dateKey])
    if (sortMode === 'dateAsc') return finite(a[dateKey]) - finite(b[dateKey])
    return (finite(a.order) - finite(b.order)) * d
  })
}
