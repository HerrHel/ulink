/**
 * chatContextSlice — AI 对话「动态情境切片」的采集（自 useAiChatSubmit 拆出，纯同步读取）
 *
 * 切片同时用于请求与发送前透明摘要（「披露的即所发」），所以采集只在这里发生一次。
 * 拆成两段是为了保持原有读取时序：视图情境（聚焦组 / 当前分类 / 批量选中）在 RAG
 * 召回的 await 之前读取，库级情境（心智模型 / 习惯 / 未打标 / 回收站）在其后读取。
 */
import { buildUserMentalModel, formatMentalModelPrompt } from './mentalModel.js'
import { buildChatHabitPrompt } from './habitProfile.js'
import type { Bookmark } from '../../types.js'
import type { useDataStore } from '../../stores/data.js'
import type { useUIStore } from '../../stores/ui.js'

type DataStore = ReturnType<typeof useDataStore>
type UIStore = ReturnType<typeof useUIStore>
type TitleUrl = { title: string; url: string }

/** 按 id 取未删除的书签（悬空 id / 已软删一律剔除） */
export function liveBookmarksByIds(ds: DataStore, ids: readonly string[]): Bookmark[] {
  return ids.map((id) => ds.bookmarkMap[id]).filter((b): b is Bookmark => !!b && !b.deletedAt)
}

export interface ViewContext {
  currentCategoryName?: string
  focusedGroupName?: string
  focusedGroupBookmarks?: TitleUrl[]
  /** 截断前总数：发送摘要披露「注入 N / 总数 M」 */
  focusedGroupTotal?: number
  selectedBookmarks?: TitleUrl[]
  selectedTotal?: number
}

/** 视图情境：聚焦笔记组（前 10）、当前分类、批量选中（前 8） */
export function collectViewContext(ds: DataStore, ui: UIStore): ViewContext {
  const out: ViewContext = {}
  if (ui.focusedGroupId && ds.groupMap[ui.focusedGroupId]) {
    const grp = ds.groupMap[ui.focusedGroupId]
    out.focusedGroupName = grp.name
    const items = liveBookmarksByIds(ds, grp.bookmarkIds || [])
    out.focusedGroupTotal = items.length
    out.focusedGroupBookmarks = items.slice(0, 10).map((b) => ({ title: b.title, url: b.url }))
  }
  if (ui.curCat && ui.curCat !== 'all' && ui.curCat !== 'uncategorized') {
    const cat = ds.categories.find((c) => c.id === ui.curCat && !c.deletedAt)
    if (cat) out.currentCategoryName = cat.name
  }
  if (ui.batchMode && ui.batchSelected?.length) {
    const items = liveBookmarksByIds(ds, ui.batchSelected)
    out.selectedTotal = items.length
    out.selectedBookmarks = items.slice(0, 8).map((b) => ({ title: b.title, url: b.url }))
  }
  return out
}

export interface UntaggedStats {
  totalCount: number
  topLevelCount: number
  subCount: number
  subGroupSummary?: string
}

export interface LibraryContext {
  mentalModelPrompt?: string
  habitPrompt?: string
  untaggedBookmarks?: Array<{ id: string; title: string; url: string; category?: string }>
  untaggedStats?: UntaggedStats
  trashedBookmarks?: TitleUrl[]
}

const UNTAGGED_INTENT_RE = /(?:补打|打标|打标签|未打标|标签|补齐标签|扫描书签|盘点书签|分析书签|书签扫描)/i
const TRASH_INTENT_RE = /(?:回收站|垃圾桶)/i

/**
 * 库级情境：端侧心智模型、用户习惯，以及按提问关键词触发的未打标 / 回收站明细。
 * 各子项失败只记日志、不阻断（与拆分前一致）。
 */
export function collectLibraryContext(ds: DataStore, ui: UIStore, raw: string, isZh: boolean): LibraryContext {
  const out: LibraryContext = {}
  try {
    const mentalModel = buildUserMentalModel({
      bookmarks: ds.bookmarks,
      groups: ds.siblingGroups,
      categories: ds.categories,
      customAttributes: ds.customAttributes,
      activeGroupId: ui.focusedGroupId || undefined,
    })
    out.mentalModelPrompt = formatMentalModelPrompt(mentalModel, 260, isZh)
  } catch (mmErr) {
    console.warn('[ulink AI] mentalModel synthesis failed:', mmErr)
  }

  try {
    out.habitPrompt =
      buildChatHabitPrompt({
        bookmarks: ds.bookmarks,
        groups: ds.siblingGroups,
        categories: ds.categories,
        isZh,
      }) || undefined
  } catch (hErr) {
    console.warn('[ulink AI] habit profile failed:', hErr)
  }

  // 未打标明细：严格区分顶级独立书签与从属子书签，避免子书签占满截断配额或造成全盲
  if (UNTAGGED_INTENT_RE.test(raw)) {
    const catMap = new Map(ds.categories.map((c) => [c.id, c.name]))
    const allUntagged = ds.bookmarks.filter(
      (b) => !b.deletedAt && (!b.attributes || Object.keys(b.attributes).length === 0) && !b.id.startsWith('bm_ulink_'),
    )
    const topLevelUntagged = allUntagged.filter((b) => !b.parentId)
    const subUntagged = allUntagged.filter((b) => !!b.parentId)

    // 聚合子书签从属关系：按 parentId 统计归拢，绝不与独立顶级书签大杂烩平铺
    const subByParent = new Map<string, Array<{ id: string; title: string; url: string }>>()
    for (const sub of subUntagged) {
      if (sub.parentId) {
        const list = subByParent.get(sub.parentId) || []
        list.push({ id: sub.id, title: sub.title || '无标题', url: sub.url })
        subByParent.set(sub.parentId, list)
      }
    }
    const subSummaries: string[] = []
    for (const [parentId, subList] of subByParent.entries()) {
      const parentBm = ds.bookmarkMap[parentId] || ds.bookmarks.find((b) => b.id === parentId)
      const parentName = parentBm?.title || '未知父站点'
      subSummaries.push(`父站点「${parentName}」下挂 ${subList.length} 个子页面/子账号`)
    }

    out.untaggedStats = {
      totalCount: allUntagged.length,
      topLevelCount: topLevelUntagged.length,
      subCount: subUntagged.length,
      subGroupSummary:
        subSummaries.length > 0
          ? subSummaries.slice(0, 5).join('；') + (subSummaries.length > 5 ? ` 等共 ${subSummaries.length} 个父站点` : '')
          : undefined,
    }
    // 仅提取顶级独立书签供 AI 重点分析与打标，确保配额全部分配给独立站点
    out.untaggedBookmarks = topLevelUntagged.slice(0, 15).map((b) => ({
      id: b.id,
      title: b.title || '无标题',
      url: b.url,
      category: b.categoryId ? catMap.get(b.categoryId) : undefined,
    }))
  }

  if (TRASH_INTENT_RE.test(raw)) {
    out.trashedBookmarks = ds.bookmarks
      .filter((b) => b.deletedAt)
      .slice(0, 10)
      .map((b) => ({ title: b.title || '无标题', url: b.url }))
  }
  return out
}
