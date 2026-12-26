/**
 * draftDiff.ts — 虚拟演练草稿层 (Draft Diff Sandbox)
 * 职责：
 * 1. 在执行批量移动、归类、查重合并等知识治理操作前，生成结构化虚拟差异草稿 (Draft Diff)；
 * 2. 精确标记变更类型：新增(+)、修改(~)、嵌套(↳)、移除(-)；
 * 3. 支持用户单项勾选 (Cherry-pick) 与全选切换；
 * 4. 仅应用用户确认勾选的差异项，并自动向 siteUndoStack 注册可撤销事务。
 */

import type { Bookmark, Category, SiblingGroup } from '../../types.js'
import type { DuplicateCluster } from './localClustering.js'
import { pushUndoAction, type UndoableAction } from './siteUndoStack.js'
import { trackFunnel } from '../funnel.js'
import { t, tN } from '../../i18n/index.js'
import { createBookmarkMerger, preparePasswordCompare, previewMerge, revertNote } from './mergeBookmarks.js'
import { isNewCategoryId, createNewCategoryResolver } from './inboxNewCategory.js'
import type { useDataStore } from '../../stores/data.js'
import type { useAppStore } from '../../stores/app.js'

/** 参与采纳统计的草稿：只报「出了方案 / 应用 / 撤销」这几个动作名 */
const STAT_KIND: Record<string, 'organize' | 'enrich' | undefined> = {
  apply_inbox_zero_diff: 'organize',
  apply_enrich_diff: 'enrich',
}

export type DiffChangeType = 'add' | 'modify' | 'remove' | 'nest'

export interface DraftDiffItem {
  id: string
  itemType: 'bookmark' | 'group' | 'category'
  changeType: DiffChangeType
  title: string
  url?: string
  detail?: string
  before?: {
    categoryId?: string
    categoryName?: string
    parentId?: string | null
    parentTitle?: string
    /** 补齐项：这条原来就有备注，应用会替换掉（只记有无，原文不进会话记录） */
    hasNotes?: boolean
  }
  after?: {
    categoryId?: string
    categoryName?: string
    parentId?: string | null
    parentTitle?: string
    /** 补齐项（id 前缀 diff-enrich-）要写入的备注与标签名 */
    notes?: string
    tags?: string[]
  }
  selected: boolean
  /** remove 项的合并目标（保留项）：应用时把本条内容并入该条再软删，见 mergeBookmarks.ts */
  mergeIntoId?: string
}

export interface DraftDiffStats {
  total: number
  toModify: number
  toNest: number
  toRemove: number
  toAdd: number
}

export interface DraftDiffPayload {
  diffId: string
  actionName: string
  title: string
  summary: string
  items: DraftDiffItem[]
  stats: DraftDiffStats
  applied?: boolean
  /** 这次没轮到的部分，应用后接着做的说法（见 diffFollowUp.ts） */
  nextReplies?: string[]
}

/**
 * 计算草稿统计信息
 */
export function calculateDiffStats(items: DraftDiffItem[]): DraftDiffStats {
  let toModify = 0
  let toNest = 0
  let toRemove = 0
  let toAdd = 0

  for (const item of items) {
    if (item.changeType === 'modify') toModify++
    else if (item.changeType === 'nest') toNest++
    else if (item.changeType === 'remove') toRemove++
    else if (item.changeType === 'add') toAdd++
  }

  return {
    total: items.length,
    toModify,
    toNest,
    toRemove,
    toAdd,
  }
}

/**
 * 为收件箱清零 (Inbox Zero) 生成虚拟演练草稿
 */
export function createInboxZeroDraftDiff(params: {
  assignableClusters: Array<{
    suggestedCategoryId?: string
    suggestedCategoryName?: string
    bookmarks: Bookmark[]
  }>
  relations: Array<{ parentId: string; childId: string }>
  /** 未分类笔记组的归类建议（id 前缀 diff-gmove-，应用时改组的 categoryId） */
  groupMoves?: Array<{ group: SiblingGroup; categoryId: string; categoryName?: string }>
  bookmarkMap?: Record<string, Bookmark>
  categoryMap?: Record<string, Category>
}): DraftDiffPayload {
  const { assignableClusters, relations, groupMoves = [], bookmarkMap = {}, categoryMap = {} } = params
  const items: DraftDiffItem[] = []
  // 建议新建的分类（哨兵 id newcat:<名称>）在草稿里标「新建分类」，确认应用时才真正建
  const withNewTag = (catId: string | undefined, name: string | undefined) =>
    name && isNewCategoryId(catId) ? name + t('aiCmd.inboxNewCatTag') : name

  // 0. 笔记组分类调整项 (modify, itemType: group)
  for (const { group: g, categoryId, categoryName } of groupMoves) {
    if (!g || g.deletedAt || !categoryId) continue
    items.push({
      id: `diff-gmove-${g.id}`,
      itemType: 'group',
      changeType: 'modify',
      title: (g.name || '').trim() || t('cards.unnamedGroup'),
      before: { categoryId: g.categoryId, categoryName: t('cat.uncategorized') },
      after: { categoryId, categoryName: withNewTag(categoryId, categoryName || categoryMap[categoryId]?.name) },
      selected: true,
    })
  }

  // 1. 分类调整项 (modify)
  for (const cluster of assignableClusters) {
    const targetCatId = cluster.suggestedCategoryId
    const targetCatName = cluster.suggestedCategoryName || (targetCatId ? categoryMap[targetCatId]?.name : undefined)

    for (const bm of cluster.bookmarks) {
      if (!bm || !bm.id || bm.deletedAt) continue
      const currentCatName = bm.categoryId ? categoryMap[bm.categoryId]?.name || t('cat.uncategorized') : t('cat.uncategorized')

      items.push({
        id: `diff-move-${bm.id}`,
        itemType: 'bookmark',
        changeType: 'modify',
        title: bm.title || bm.url,
        url: bm.url,
        before: {
          categoryId: bm.categoryId,
          categoryName: currentCatName,
        },
        after: {
          categoryId: targetCatId,
          categoryName: withNewTag(targetCatId, targetCatName),
        },
        selected: true,
      })
    }
  }

  // 2. 子链从属嵌套项 (nest)
  for (const rel of relations) {
    const parent = bookmarkMap[rel.parentId]
    const child = bookmarkMap[rel.childId]
    if (!parent || parent.deletedAt || !child || child.deletedAt) continue

    const currentParent = child.parentId ? bookmarkMap[child.parentId] : null
    const parentCat = parent.categoryId ? categoryMap[parent.categoryId] : null

    items.push({
      id: `diff-nest-${child.id}`,
      itemType: 'bookmark',
      changeType: 'nest',
      title: child.title || child.url,
      url: child.url,
      before: {
        parentId: child.parentId,
        parentTitle: currentParent?.title,
        categoryId: child.categoryId,
      },
      after: {
        parentId: parent.id,
        parentTitle: parent.title || parent.url,
        categoryId: parent.categoryId || child.categoryId,
        categoryName: parentCat?.name,
      },
      selected: true,
    })
  }

  const stats = calculateDiffStats(items)
  const diffId = `diff-inbox-${Date.now()}`

  return {
    diffId,
    actionName: 'apply_inbox_zero_diff',
    title: t('ai.draftDiffInboxTitle'),
    summary: t('ai.draftDiffInboxSummary', {
      total: stats.total,
      modify: stats.toModify,
      nest: stats.toNest,
    }),
    items,
    stats,
    applied: false,
  }
}

/**
 * 为查重合并生成虚拟演练草稿
 */
export function createDedupDraftDiff(params: {
  duplicates: DuplicateCluster[]
}): DraftDiffPayload {
  const { duplicates } = params
  const items: DraftDiffItem[] = []

  for (const group of duplicates) {
    const canonical = group.primary
    const { url } = previewMerge(canonical, group.duplicates)
    for (const dup of group.duplicates) {
      if (!dup || !dup.id || dup.deletedAt) continue
      items.push({
        id: `diff-dup-${dup.id}`,
        itemType: 'bookmark',
        changeType: 'remove',
        title: dup.title || dup.url,
        url: dup.url,
        detail: t('ai.draftDiffMergeTo', { canonical: canonical.title || canonical.url })
          + (url !== canonical.url && dup.url === url ? t('ai.draftDiffUseUrl') : ''),
        mergeIntoId: canonical.id,
        before: {
          categoryId: dup.categoryId,
        },
        selected: true,
      })
    }
  }

  const stats = calculateDiffStats(items)
  const diffId = `diff-dedup-${Date.now()}`

  return {
    diffId,
    actionName: 'apply_dedup_diff',
    title: t('ai.draftDiffDedupTitle'),
    summary: t('ai.draftDiffDedupSummary', { total: stats.total }),
    items,
    stats,
    applied: false,
  }
}

/**
 * 执行并应用虚拟演练草稿中用户选中的项目
 */
export async function applyDraftDiff(
  payload: DraftDiffPayload,
  context: {
    ds: ReturnType<typeof useDataStore>
    app: ReturnType<typeof useAppStore>
  },
): Promise<{ appliedCount: number; message: string }> {
  const { ds, app } = context
  const selectedItems = payload.items.filter((item) => item.selected)

  if (selectedItems.length === 0) {
    return { appliedCount: 0, message: t('ai.draftDiffNoneSelected') }
  }

  let appliedCount = 0
  const revertMap: Array<{
    id: string
    action: 'restore_delete' | 'restore_move' | 'restore_nest'
    prevCatId?: string
    prevParentId?: string | null
  }> = []
  if (selectedItems.some((i) => i.mergeIntoId)) await preparePasswordCompare(ds.bookmarks)
  const merger = createBookmarkMerger(ds)
  let skippedCount = 0
  const revertGroupCatMap = new Map<string, string>()
  // 收件箱清零建议的新分类：勾选的项里用到才建（同名只建一次），撤销时删掉本次建的空分类
  const newCats = createNewCategoryResolver(ds)
  // 补齐备注与标签的写入逻辑用到才加载
  const enricher = selectedItems.some((i) => i.id.startsWith('diff-enrich-'))
    ? (await import('./enrichApply.js')).createEnrichApplier(ds)
    : null

  for (const item of selectedItems) {
    // 提取真实的实体 ID（去掉 `diff-move-` / `diff-gmove-` / `diff-nest-` / `diff-dup-` / `diff-enrich-` 前缀）
    const entityId = item.id.replace(/^diff-(move|gmove|nest|dup|enrich)-/, '')

    if (item.id.startsWith('diff-enrich-')) {
      const bm = ds.bookmarkMap[entityId]
      if (bm && !bm.deletedAt && item.after && enricher?.apply(bm, item.after, !!item.before?.hasNotes)) appliedCount++
    } else if (item.changeType === 'modify' && item.itemType === 'group') {
      const g = ds.groupMap?.[entityId] ?? (ds.siblingGroups || []).find((x) => x.id === entityId)
      const targetCatId = newCats.resolve(item.after?.categoryId)
      if (g && !g.deletedAt && targetCatId) {
        if (!revertGroupCatMap.has(g.id)) revertGroupCatMap.set(g.id, g.categoryId)
        ds.updateGroup(g.id, { categoryId: targetCatId })
        appliedCount++
      }
    } else if (item.changeType === 'modify') {
      const bm = ds.bookmarkMap[entityId]
      const targetCatId = bm && !bm.deletedAt ? newCats.resolve(item.after?.categoryId) : undefined
      if (bm && !bm.deletedAt && targetCatId) {
        revertMap.push({
          id: bm.id,
          action: 'restore_move',
          prevCatId: bm.categoryId,
          prevParentId: bm.parentId,
        })
        ds.updateBookmark(bm.id, { categoryId: targetCatId })
        appliedCount++
      }
    } else if (item.changeType === 'nest') {
      const child = ds.bookmarkMap[entityId]
      if (child && !child.deletedAt && item.after?.parentId) {
        revertMap.push({
          id: child.id,
          action: 'restore_nest',
          prevCatId: child.categoryId,
          prevParentId: child.parentId,
        })
        ds.updateBookmark(child.id, {
          parentId: item.after.parentId,
          categoryId: item.after.categoryId || child.categoryId,
        })
        appliedCount++
      }
    } else if (item.changeType === 'remove') {
      const bm = ds.bookmarkMap[entityId]
      if (item.mergeIntoId) {
        // 预览之后书签可能已经变了（改了网址、账号，或保留项被删）：不再是重复就跳过，不能只删不并
        const main = ds.bookmarkMap[item.mergeIntoId]
        if (bm && main && merger.merge(main, bm)) appliedCount++
        else skippedCount++
      } else if (bm && !bm.deletedAt) {
        revertMap.push({
          id: bm.id,
          action: 'restore_delete',
        })
        ds.deleteBookmark(bm.id)
        appliedCount++
      }
    }
  }

  if (appliedCount > 0) {
    const kind = STAT_KIND[payload.actionName]
    if (kind) trackFunnel(`${kind}_apply`)
    app.save()
    const action: UndoableAction = {
      type: 'draft_diff_apply',
      description: tN('ai.undoDraftDiffDesc', appliedCount),
      revert: async () => {
        const unmerged = await merger.revert()
        if (!unmerged) { pushUndoAction(action); return revertNote(unmerged) }
        // 1. 先恢复所有已删书签，确保后续恢复子级关系时父书签已处于存活态
        for (const item of revertMap) {
          if (item.action === 'restore_delete') {
            ds.restoreBookmark(item.id)
          }
        }
        // 2. 恢复移动/嵌套修改项
        for (const item of revertMap) {
          if (item.action !== 'restore_delete') {
            ds.updateBookmark(item.id, {
              categoryId: item.prevCatId,
              parentId: item.prevParentId,
            })
          }
        }
        // 3. 恢复笔记组原分类
        for (const [gid, catId] of revertGroupCatMap.entries()) {
          ds.updateGroup(gid, { categoryId: catId })
        }
        // 4. 删掉本次新建（或恢复）且已经空了的分类
        newCats.revert()
        // 5. 还原补齐的备注与标签
        enricher?.revert()
        if (kind) trackFunnel(`${kind}_undo`)
        app.save()
        return tN('ai.undoDraftDiffRevert', unmerged.restored + revertMap.length + revertGroupCatMap.size + (enricher?.count() ?? 0)) + revertNote(unmerged)
      },
    }
    pushUndoAction(action)
  }

  payload.applied = true

  return {
    appliedCount,
    message: [
      ...(appliedCount || !skippedCount ? [tN('ai.draftDiffApplyDone', appliedCount)] : []),
      ...(skippedCount ? [tN('ai.draftDiffMergeSkipped', skippedCount)] : []),
    ].join(' '),
  }
}
