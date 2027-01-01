/**
 * dataGetters.ts — data store getters（自 data.ts 逐字迁移，逻辑零改动）
 * `this: DataStoreThis` 显式标注供跨 getter 互引（如 trashCount → trashedBookmarks）。
 */
import { CAT_ALL, CAT_UNCATEGORIZED, ATTR_IS_GROUP } from '../config/constants.js'
import { isProUser } from '../composables/domain/useEntitlement.js'
import { useUIStore } from './ui.js'
import { searchBookmarkIds, searchGroupIds } from '../lib/search.js'
import { _filterAttrs, _sortItems } from '../lib/dataQuery.js'
import { _mergeShadow, type SearchScopeCounts } from './dataShared.js'
import { readParentId } from '../lib/legacyFields.js'
import type { DataState } from './dataShared.js'
import { shadowVersion, shadowData, shadowHasAny } from './shareShadow.js'
import type { DataStoreThis } from './dataShared.js'
import type { Bookmark, SiblingGroup, Category, CustomAttribute } from '../types.js'

/**
 * 搜索索引脏标记 → 版本号递增（getter 内唯一的 state 写，见下方 AUDIT-R11 权衡记录）。
 *
 * 为什么要包一层：线上真实遥测里出现过 72 次
 * `RangeError: Maximum call stack size exceeded`，栈形如
 * `Proxy.filteredGroups → Reflective set → computed effect → trigger → filteredGroups …`，
 * 即**在 getter 求值期间写 state 触发了自身重入**。Vue 的 computed 在被写入的依赖
 * invalidate 后可能在同一次 flush 里再次求值，若此时又碰到 `_searchIndexDirty` 为真，
 * 就会形成 set → 求值 → set 的无限递归，最终栈溢出、整页掉进 ErrorBoundary。
 *
 * `_bumpInFlight` 只挡「同一调用栈内的同步重入」：正常路径下永远是 false，
 * 递增时机与 AUDIT-R11 的「首次求值立即 bump」语义完全一致；一旦发生重入，
 * 第二次直接返回（本次不 bump），递归链即被打断，最坏退化成「这一 tick 用旧索引」，
 * 远好于整页崩溃。
 */
let _bumpInFlight = false

/** 供 getter 与单测使用：脏才 bump，重入时不再 bump */
export function _bumpSearchVersionIfDirty(state: Pick<DataState, '_searchIndexDirty' | '_searchVersion'>): boolean {
  if (!state._searchIndexDirty || _bumpInFlight) return false
  _bumpInFlight = true
  try {
    state._searchVersion++
    state._searchIndexDirty = false
    return true
  } finally {
    _bumpInFlight = false
  }
}

// 按实体分别缓存。Vue 追踪增删、分类变更与软删除，切换分类无需再次遍历全库。
function byCategory<T extends Bookmark | SiblingGroup>(rows: T[]) {
  const buckets = new Map<string, T[]>()
  for (const row of rows) {
    if (row.deletedAt) continue
    const id = row.categoryId || CAT_UNCATEGORIZED
    const list = buckets.get(id)
    if (list) list.push(row)
    else buckets.set(id, [row])
  }
  return buckets
}

/** 列表当前展示的分类；搜索时默认看全部（与搜索下拉同一范围），用户选了「只看当前分类」才收窄 */
export function listScope(ui: { curCat: string; searchQuery: string; searchInCat: boolean }): string {
  return ui.searchQuery.trim() && !ui.searchInCat ? CAT_ALL : ui.curCat
}

/** 补上各级上级：子书签没有自己的卡片，靠上级卡片露出来 */
function withParents(ids: Iterable<string>, byId: Record<string, Bookmark>): Set<string> {
  const out = new Set(ids)
  for (const id of [...out]) {
    const b = byId[id]
    if (!b || b.deletedAt) continue
    const seen = new Set<string>()
    let pid = b.parentId
    while (pid && !seen.has(pid)) { seen.add(pid); out.add(pid); pid = byId[pid]?.parentId }
  }
  return out
}

export const dataGetters = {
  bookmarksByCategory(state: DataState) { return byCategory(state.bookmarks) },
  groupsByCategory(state: DataState) { return byCategory(state.siblingGroups) },
  /** 搜索命中的书签 id（全库，含因子书签命中而带出的上级）；没在搜索或检索库未就绪时为 null。列表与范围计数共用 */
  searchBookmarkHits(this: DataStoreThis, state: DataState): Set<string> | null {
    const ui = useUIStore()
    const q = ui.searchQuery
    if (!q.trim()) return null
    // 如果搜索索引脏了，直接递增 version 触发重建（重入保护见 _bumpSearchVersionIfDirty）
    _bumpSearchVersionIfDirty(state)
    // AUDIT-R11 权衡记录：此处 getter 内写 state（state._searchVersion++）是 Vue 反模式（getter 副作用），
    // 但是「立即性」的刻意设计，非可随意消除。
    // · CRUD action（addBookmark/updateBookmark/...）末尾仅设 `_searchIndexDirty=true` 不递增 version——
    //   version 递增唯一时机即此处 getter 求值时。若改为「写 action 末尾 debounced bump(setTimeout 0)」：
    //   Vue 调度 flush effect（微任务）早于 setTimeout 0（宏任务）触发，getter 首次求值时 version 仍旧 →
    //   `version === _bmVersion` → needsRebuild=false → 走 Fuse 缓存返回旧结果（搜索框闪旧值一 tick），
    //   setTimeout 触发后才重建——「首条脏搜索拿到陈旧结果」是真实可见退化。
    // · 批量导入路径（loadFromStorage/tryLoadFromIDB/importFromData）已直接 `clearSearchCache() + _searchVersion=1`，
    //   不走本副作用，故「删 getter 副作用优化批量」论证不成立（批量本不经此）。
    // · 现状 `_searchIndexDirty` 守护确保不无限递归；首次脏搜索立即拿新 version 重建，立即性正确；
    //   副作用代价（下游 computed 同 tick 多算一次）ms 级无用户感知。
    // 结论：用可见退化换不可见净化不划算，维持现状。理由入 [[lv-optimization-candidates-board]] R11 段。
    // 在全量 bookmarks 上建/复用 Fuse 基准（引用稳定，CRUD 才变，配 version 双保险），
    // 再用 bm.filter(matchIds) 限定到当前分类——结果与「在 bm 子集上搜」一致，
    // 但 Fuse 缓存不再因每次 filter 产生的新数组引用而重建。旧实现传 bm（每次新建）
    // → ref 永远 !== _bmBaseRef → 每个键击重建 Fuse + 与 SearchSuggest 互踩缓存基准。
    // 审计 R8：删去显式 forceRebuild=true，仅依赖 version 不匹配触发重建（CRUD 时 _searchIndexDirty=true 递增 version）。
    const matchIds = searchBookmarkIds(state.bookmarks, q, state.customAttributes, state._searchVersion, false, ui.semanticSearchEnabled && isProUser())
    if (!matchIds) return null
    // 子书签没有自己的卡片：命中时把上级卡片带出来，否则下拉有结果、列表却显示「无匹配」
    return withParents(matchIds, this.bookmarkMap)
  },
  /** 搜索命中的笔记 id（全库） */
  searchGroupHits(this: DataStoreThis, state: DataState): Set<string> | null {
    const ui = useUIStore()
    const q = ui.searchQuery
    if (!q.trim()) return null
    // 如果搜索索引脏了，直接递增 version 触发重建（重入保护见 _bumpSearchVersionIfDirty）
    _bumpSearchVersionIfDirty(state)
    // AUDIT-R11：同 filteredBookmarks，此处 getter 副作用是「立即性」刻意设计，见上方完整权衡记录。
    // 同 filteredBookmarks：在全量 siblingGroups 上搜复用 Fuse 缓存（见上注释），
    // 再用 groups.filter 限定当前分类。旧实现传每次新建的 groups 子集 → ref 永变 → 重建。
    // 审计 R8：删 forceRebuild=true，仅依赖 version 不匹配触发重建（CRUD 时 _searchIndexDirty=true 递增 version）。
    const matchIds = searchGroupIds(state.siblingGroups, q, this.bookmarkMap, state.customAttributes, state._searchVersion, false, ui.semanticSearchEnabled && isProUser())
    return matchIds
  },
  /** 搜索命中且过了标签筛选的书签 id；子书签自己符合标签时，上级卡片没这个标签也留着 */
  searchShownIds(this: DataStoreThis, state: DataState): Set<string> | null {
    const ui = useUIStore()
    const hits = this.searchBookmarkHits
    if (!hits || (!ui.activeAttrs.length && !ui.excludedAttrs.length)) return hits
    const kept = _filterAttrs(state.bookmarks.filter(b => !b.deletedAt && hits.has(b.id)), ui)
    return withParents(kept.map(b => b.id), this.bookmarkMap)
  },
  /** 搜索结果张数（按卡片）：全部 / 当前分类，以及各自不计标签筛选的张数 */
  searchScopeCounts(this: DataStoreThis, state: DataState): SearchScopeCounts {
    const ui = useUIStore()
    const byId = this.bookmarkMap
    const shown = this.searchShownIds
    const count = { all: 0, cat: 0, untagged: 0, catUntagged: 0 }
    const add = (row: Bookmark | SiblingGroup, kept: boolean) => {
      const inCat = (row.categoryId || CAT_UNCATEGORIZED) === ui.curCat
      count.untagged++
      if (inCat) count.catUntagged++
      if (!kept) return
      count.all++
      if (inCat) count.cat++
    }
    const bmHits = this.searchBookmarkHits
    if (bmHits) for (const b of state.bookmarks) {
      if (b.deletedAt || !bmHits.has(b.id) || (b.parentId && byId[b.parentId] && !byId[b.parentId].deletedAt)) continue
      add(b, !!shown?.has(b.id))
    }
    const groupHits = this.searchGroupHits
    if (groupHits) for (const g of state.siblingGroups) {
      if (!g.deletedAt && groupHits.has(g.id)) add(g, _filterAttrs([g], ui).length > 0)
    }
    return count
  },
  /** 过滤后的书签列表（排除软删除） */
  filteredBookmarks(this: DataStoreThis, state: DataState): Bookmark[] {
    const ui = useUIStore()
    // _sortItems 会原地排序，始终传副本。全部分类保留原始交错顺序。
    const scope = listScope(ui)
    const category = scope === CAT_ALL ? undefined : this.bookmarksByCategory.get(scope)
    let bm = scope === CAT_ALL ? state.bookmarks.filter(b => !b.deletedAt) : category ?? []
    const q = ui.searchQuery
    const shown = q.trim() ? this.searchShownIds : null
    bm = shown ? bm.filter(b => shown.has(b.id)) : _filterAttrs(bm, ui)
    // 与 filteredGroups / useCombinedList 统一用 updatedAt：同一「新→旧」排序
    // 不能因书签网格用 createdAt 而与合并列表顺序不一致。
    if (bm === category) bm = bm.slice()
    _sortItems(bm, ui, 'title', 'updatedAt')
    return bm
  },

  /** 过滤后的组列表（排除软删除） */
  filteredGroups(this: DataStoreThis, state: DataState): SiblingGroup[] {
    const ui = useUIStore()
    const scope = listScope(ui)
    const category = scope === CAT_ALL ? undefined : this.groupsByCategory.get(scope)
    let groups = scope === CAT_ALL ? state.siblingGroups.filter(g => !g.deletedAt) : category ?? []
    const q = ui.searchQuery
    if (q.trim()) {
      const hits = this.searchGroupHits
      if (hits) groups = groups.filter(g => hits.has(g.id))
    }
    groups = _filterAttrs(groups, ui)
    if (groups === category) groups = groups.slice()
    _sortItems(groups, ui, 'name', 'updatedAt')
    return groups
  },

  /** 回收站：已软删除的书签 */
  trashedBookmarks(state: DataState): Bookmark[] {
    return state.bookmarks
      .filter(b => b.deletedAt)
      .sort((a, b) => ((b.deletedAt || 0) - (a.deletedAt || 0)))
  },
  /** 回收站：已软删除的组 */
  trashedGroups(state: DataState): SiblingGroup[] {
    return state.siblingGroups
      .filter(g => g.deletedAt)
      .sort((a, b) => ((b.deletedAt || 0) - (a.deletedAt || 0)))
  },
  /** 回收站：已软删除的分类（排除系统内置分类） */
  trashedCategories(state: DataState): Category[] {
    return state.categories
      .filter(c => c.deletedAt && c.id !== CAT_ALL && c.id !== CAT_UNCATEGORIZED)
      .sort((a, b) => ((b.deletedAt || 0) - (a.deletedAt || 0)))
  },
  /** 回收站：已软删除的自定义属性（排除系统内置属性，按删除时间倒序） */
  trashedAttributes(state: DataState): CustomAttribute[] {
    return state.customAttributes
      .filter(a => a.deletedAt && a.id !== ATTR_IS_GROUP)
      .sort((a, b) => ((b.deletedAt || 0) - (a.deletedAt || 0)))
  },
  /** 回收站总数 */
  trashCount(this: DataStoreThis): number {
    return this.trashedBookmarks.length + this.trashedGroups.length + this.trashedCategories.length + this.trashedAttributes.length
  },

  /** O(1) 书签查找 Map（含软删除——由 _syncMaps 维护，懒回退；分享态叠加影子书签） */
  bookmarkMap(state: DataState): Record<string, Bookmark> {
    // 读取 shadowVersion 作响应式依赖：shadow 变化时本 getter 必须重算
    void shadowVersion.value
    if (Object.keys(state._bmMap).length !== state.bookmarks.length) {
      const map: Record<string, Bookmark> = {}; state.bookmarks.forEach(b => { map[b.id] = b }); return _mergeShadow('bookmarks', map)
    }
    return _mergeShadow('bookmarks', state._bmMap)
  },
  groupMap(state: DataState): Record<string, SiblingGroup> {
    // 读取 shadowVersion 作响应式依赖
    void shadowVersion.value
    if (Object.keys(state._grpMap).length !== state.siblingGroups.length) {
      const map: Record<string, SiblingGroup> = {}; state.siblingGroups.forEach(g => { map[g.id] = g }); return _mergeShadow('groups', map)
    }
    return _mergeShadow('groups', state._grpMap)
  },
  /** O(1) 分类查找（含软删除——由 _syncMaps 维护，懒回退；分享态叠加影子分类） */
  categoryMap(state: DataState): Record<string, Category> {
    // 读取 shadowVersion 作响应式依赖
    void shadowVersion.value
    if (Object.keys(state._catMap).length !== state.categories.length) {
      const map: Record<string, Category> = {}; state.categories.forEach(c => { map[c.id] = c }); return _mergeShadow('categories', map)
    }
    return _mergeShadow('categories', state._catMap)
  },
  /** O(1) 属性查找（含软删除——由 _syncMaps 维护，懒回退） */
  attributeMap(state: DataState): Record<string, CustomAttribute> {
    if (Object.keys(state._attrMap).length !== state.customAttributes.length) {
      const map: Record<string, CustomAttribute> = {}; state.customAttributes.forEach(a => { map[a.id] = a }); return map
    }
    return state._attrMap
  },
  /**
   * 按显示名查属性（仅未软删）。属性数量通常很小；依赖 customAttributes 缓存。
   * 用于卡片点 tag、快速新建查重等，避免每次 .find(a => a.name === …)。
   */
  attributeByName(state: DataState): Record<string, CustomAttribute> {
    const map: Record<string, CustomAttribute> = {}
    for (const a of state.customAttributes) {
      if (!a.deletedAt) map[a.name] = a
    }
    return map
  },
  /** 预计算父→子书签映射（由 _syncMaps 维护，排除软删除；分享态叠加影子书签） */
  childrenMap(state: DataState): Record<string, Bookmark[]> {
    void shadowVersion.value
    let result: Record<string, Bookmark[]> = {}
    // 索引未构建或不同步时回退到手动计算
    if (Object.keys(state._childrenIdx).length === 0 && state.bookmarks.some(b => b.parentId)) {
      const map: Record<string, Bookmark[]> = {}
      const bmMap: Record<string, Bookmark> = {}
      for (const b of state.bookmarks) bmMap[b.id] = b
      state.bookmarks.forEach(b => {
        if (b.parentId && b.parentId !== b.id && !b.deletedAt && bmMap[b.parentId] && !bmMap[b.parentId].deletedAt) {
          if (!map[b.parentId]) map[b.parentId] = []
          map[b.parentId].push(b)
        }
      })
      result = map
    } else {
      // 按需将 ID 数组解析为 Bookmark 对象（_bmMap 权威，不再扫 bookmarks.find）
      const bmMap = state._bmMap
      for (const pid of Object.keys(state._childrenIdx)) {
        if (!bmMap[pid] || bmMap[pid].deletedAt) continue
        result[pid] = state._childrenIdx[pid]
          .map(id => bmMap[id])
          .filter((b): b is Bookmark => !!b && !b.deletedAt)
      }
    }

    // 分享态：合并影子书签中的父子关系
    let active = false
    try {
      active = !!useUIStore().shareMode
    } catch {
      active = false
    }
    if (active && shadowHasAny()) {
      const shadowBms = Object.values(shadowData().bookmarks)
      if (shadowBms.length) {
        result = { ...result }
        for (const b of shadowBms) {
          const pid = readParentId(b)
          if (pid && !b.deletedAt) {
            result[pid] = result[pid] ? [...result[pid], b] : [b]
          }
        }
      }
    }
    return result
  },
  /** 各分类的卡片计数（排除软删除） */
  cardCounts(state: DataState): Record<string, number> {
    const counts: Record<string, number> = {}; let total = 0
    state.bookmarks.forEach(b => {
      if (!b.parentId && !b.deletedAt) {
        const cid = b.categoryId || CAT_UNCATEGORIZED
        counts[cid] = (counts[cid] || 0) + 1
        total++
      }
    })
    state.siblingGroups.forEach(g => {
      if (!g.deletedAt) {
        const cid = g.categoryId || CAT_UNCATEGORIZED
        counts[cid] = (counts[cid] || 0) + 1
        total++
      }
    })
    counts[CAT_ALL] = total
    return counts
  },
  /** 可选择的分类列表（排除"全部"和软删除），按 order 升序（B-11 跨设备顺序） */
  selectableCategories(state: DataState): Category[] {
    return state.categories
      .filter(c => c.id !== CAT_ALL && !c.deletedAt)
      .slice()
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  },
  /** A2-007：可勾选/管理的属性（排除软删）；查重同名重建时亦用此列表 */
  selectableAttributes(state: DataState): CustomAttribute[] {
    return state.customAttributes.filter(a => !a.deletedAt)
  },
}
