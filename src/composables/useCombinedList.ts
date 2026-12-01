/**
 * useCombinedList — 卡片列表组合逻辑
 *
 * 从 CardGrid.vue 提取，职责单一：根据当前视图模式
 * （聚焦组/自定义排序/常规过滤）组合书签和组的展示列表。
 */
import { computed, type ComputedRef } from 'vue'
import { useDataStore } from '../stores/data.js'
import { useUIStore } from '../stores/ui.js'
import { shadowData, shadowVersion } from '../stores/shareShadow.js'
import { displayText } from '../utils.js'
import { readParentId } from '../lib/legacyFields.js'
import type { CardItem, Bookmark, SiblingGroup } from '../types.js'

export type CombinedMode = 'focus' | 'custom' | 'normal' | 'share-category'

export function useCombinedList(): { combinedList: ComputedRef<CardItem[]>; mode: ComputedRef<CombinedMode> } {
  const ds = useDataStore()
  const ui = useUIStore()

  const mode = computed<CombinedMode>(() => {
    // 聚焦优先：排除已软删除的组（分类分享态下聚焦有效影子组同样走聚焦视图）
    if (ui.focusedGroupId) {
      const focusedG = ds.groupMap[ui.focusedGroupId]
      if (focusedG?.deletedAt) {
        if (ui.shareMode?.kind === 'category') return 'share-category'
        if (ds._customCardOrder != null && ui.sortMode === 'order') return 'custom'
        return 'normal'
      }
      return 'focus'
    }
    // 分类分享态：列表直接来自影子数据（filtered* 看不到影子内容）
    if (ui.shareMode?.kind === 'category') return 'share-category'
    if (ds._customCardOrder != null && ui.sortMode === 'order') return 'custom'
    return 'normal'
  })

  const combinedList = computed<CardItem[]>(() => {
    switch (mode.value) {
      case 'focus': {
        const g = ui.focusedGroupId ? ds.groupMap[ui.focusedGroupId] : null
        return g && !g.deletedAt ? [{ type: 'group' as const, data: g }] : []
      }
      case 'share-category': {
        // 显式依赖 shadowVersion，确保 shadowData 更新时触发重算
        void shadowVersion.value
        // 只读分类分享：影子组 + 影子顶层书签（shareShadow 由 share store 装载）
        const sh = shadowData()
        const groups = Object.values(sh.groups).filter((g) => !g.deletedAt)
        const topLevel = Object.values(sh.bookmarks).filter(
          (b) => !b.deletedAt && !readParentId(b),
        )
        const combined: CardItem[] = []
        for (const g of groups) combined.push({ type: 'group', data: g })
        for (const b of topLevel) combined.push({ type: 'bm', data: b })
        return combined
      }
      case 'custom': {
        // A1-002：候选集一律 filtered*，避免分类/搜索/属性被自定义顺序旁路
        // 顶层书签或其父已软删/不存在的孤儿书签均作为顶层卡片呈现，杜绝幽灵书签在主视图中消失
        const isTopOrOrphan = (b: Bookmark) => !b.parentId || !ds.bookmarkMap[b.parentId] || !!ds.bookmarkMap[b.parentId]?.deletedAt
        const filteredGs = ds.filteredGroups
        const filteredBms = ds.filteredBookmarks.filter(isTopOrOrphan)
        const gMap = Object.fromEntries(filteredGs.map(g => [g.id, g]))
        const bmMap = Object.fromEntries(filteredBms.map(b => [b.id, b]))
        const order = ds._customCardOrder!
        const usedBms = new Set<string>()
        const usedGs = new Set<string>()
        const combined: CardItem[] = []
        for (const entry of order) {
          if (entry.t === 'g') {
            const g = gMap[entry.id]
            if (g) { combined.push({ type: 'group', data: g }); usedGs.add(entry.id) }
          } else {
            const b = bmMap[entry.id]
            if (b) { combined.push({ type: 'bm', data: b }); usedBms.add(entry.id) }
          }
        }
        for (const g of filteredGs) {
          if (!usedGs.has(g.id)) combined.push({ type: 'group', data: g })
        }
        for (const b of filteredBms) {
          if (!usedBms.has(b.id)) combined.push({ type: 'bm', data: b })
        }
        // 置顶兜底：_customCardOrder 只反映拖拽序，不含置顶语义。custom 模式绕过了
        // _sortItems 的 pinned 优先比较，若不在此补 partition，置顶项会被拖拽到中间
        // 的项压住、不再浮顶。优先级：groupsOnTop（全局）> pinnedAt（单条）> order 相对序。
        //  - groupsOnTop 开：组整体置最前（即便有置顶书签也不能越过非置顶组），
        //    组/书签各自内部再按 pinned partition。
        //  - groupsOnTop 关：组与书签混排，整体按 pinned partition（保持 order 相对序）。
        if (ui.groupsOnTop) {
          combined.sort((a, b) => {
            const aG = a.type === 'group' ? 0 : 1
            const bG = b.type === 'group' ? 0 : 1
            if (aG !== bG) return aG - bG
            const aPin = (a.data as SiblingGroup | Bookmark).pinnedAt ? 1 : 0
            const bPin = (b.data as SiblingGroup | Bookmark).pinnedAt ? 1 : 0
            return bPin - aPin
          })
        } else {
          combined.sort((a, b) => {
            const aPin = (a.data as SiblingGroup | Bookmark).pinnedAt ? 1 : 0
            const bPin = (b.data as SiblingGroup | Bookmark).pinnedAt ? 1 : 0
            return bPin - aPin
          })
        }
        return combined
      }
      case 'normal': {
        const isTopOrOrphan = (b: Bookmark) => !b.parentId || !ds.bookmarkMap[b.parentId] || !!ds.bookmarkMap[b.parentId]?.deletedAt
        const groups = ds.filteredGroups
        const topLevel = ds.filteredBookmarks.filter(isTopOrOrphan)
        const combined: CardItem[] = []
        for (const g of groups) combined.push({ type: 'group', data: g })
        for (const b of topLevel) combined.push({ type: 'bm', data: b })
        if (!ui.groupsOnTop) {
          const d = ui.sortDir === 'asc' ? 1 : -1
          const sm = ui.sortMode
          combined.sort((a, b) => {
            const da = a.data as SiblingGroup | Bookmark
            const db = b.data as SiblingGroup | Bookmark
            // 置顶优先（SiblingGroup/Bookmark 均有 optional pinnedAt，联合类型可达，无需 as any）
            const aPin = da.pinnedAt ? 1 : 0
            const bPin = db.pinnedAt ? 1 : 0
            if (aPin !== bPin) return bPin - aPin
            if (sm === 'useCount') return ((da.useCount || 0) - (db.useCount || 0)) * d
            if (sm === 'title') {
              const na = displayText('name' in da ? (da.name || '') : ('title' in da ? (da.title || '') : ''))
              const nb = displayText('name' in db ? (db.name || '') : ('title' in db ? (db.title || '') : ''))
              return na.localeCompare(nb) * d
            }
            // A1-001：dateDesc/dateAsc 已在比较式内编码方向，勿再乘 sortDir
            if (sm === 'dateDesc') return (db.updatedAt || 0) - (da.updatedAt || 0)
            if (sm === 'dateAsc') return (da.updatedAt || 0) - (db.updatedAt || 0)
            return ((da.order || 0) - (db.order || 0)) * d
          })
        }
        return combined
      }
      default:
        // mode 为 CombinedMode 三态穷尽，无遗漏；default 仅为消除 computed 不返回路径的 lint 误报。
        return []
    }
  })

  return { combinedList, mode }
}
