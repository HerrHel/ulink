import { bookmarkDefaults } from '../../bookmarkDefaults.js'
/**
 * agent/bookmarks.ts — 全能管家：书签治理 manage_bookmarks（自 universalAgent.ts 拆出，行为不变）
 * 写操作均接入 siteUndoStack 撤销事务栈；破坏性操作走 siteHitl 二次确认。
 */
import { useDataStore } from '../../../stores/data.js'
import { useAppStore } from '../../../stores/app.js'
import { gid, favicon, domain, sanitizeHTML } from '../../../utils.js'
import { isThreePartCipher } from '../../../crypto.js'
import { attrSlug } from '../../../composables/domain/attrSlug.js'
import { normalizeUrlForDedup } from '../localClustering.js'
import { samePageKey } from '../../samePage.js'
import { pushUndoAction } from '../siteUndoStack.js'
import { toastWithUndo } from '../../toast.js'
import { collectDescendantIds, sortBmIdsAncestorsFirst } from '../../../lib/collectSubIds.js'
import { CAT_UNCATEGORIZED } from '../../../config/constants.js'
import type { Bookmark, CustomAttribute } from '../../../types.js'
import { _findActiveCategory } from './shared.js'
import type { AgentExecutionContext, AgentExecutionResult } from './shared.js'

// ─────────────────────────────────────────────────────────────
// 3. 书签管理 (manage_bookmarks)
// ─────────────────────────────────────────────────────────────

export interface ManageBookmarksParams {
  action: 'add' | 'update' | 'move' | 'delete' | 'restore' | 'set_parent' | 'remove_parent' | 'toggle_pin'
  target?: string
  bookmarkId?: string
  url?: string
  title?: string
  notes?: string
  icon?: string
  targetCategory?: string
  category?: string
  targetParent?: string
  parentId?: string
  tags?: string[]
  /** 库里已有同一页时仍再存一份（用户明确要求才传） */
  allowDuplicate?: boolean
  reason?: string
}

export async function executeManageBookmarks(
  params: ManageBookmarksParams,
  context?: AgentExecutionContext,
): Promise<AgentExecutionResult<Bookmark>> {
  const ds = context?.ds ?? useDataStore()
  const app = context?.app ?? useAppStore()
  if (context?.signal?.aborted) return { success: false, message: '操作已取消。' }

  const action = params.action

  // 辅助定位书签：支持 ID、完全匹配 URL、规范化 URL、标题完全匹配、标题包含匹配
  const findBookmark = (query?: string, includeDeleted = false): Bookmark | undefined => {
    if (!query) return undefined
    const q = query.trim()
    const active = ds.bookmarks.filter((b: Bookmark) => includeDeleted || !b.deletedAt)

    const byId = active.find((b: Bookmark) => b.id === q)
    if (byId) return byId

    const byUrl = active.find((b: Bookmark) => b.url === q)
    if (byUrl) return byUrl

    const norm = normalizeUrlForDedup(q)
    if (norm) {
      const byNorm = active.find((b: Bookmark) => normalizeUrlForDedup(b.url) === norm)
      if (byNorm) return byNorm
    }

    const qLower = q.toLowerCase()
    const byTitleExact = active.find((b: Bookmark) => b.title?.trim().toLowerCase() === qLower)
    if (byTitleExact) return byTitleExact

    return active.find((b: Bookmark) => b.title?.toLowerCase().includes(qLower))
  }

  if (action === 'add') {
    const rawUrl = (params.url || '').trim()
    if (!rawUrl) return { success: false, message: '添加书签失败：未提供目标网址 URL。' }
    const validUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`

    // 先查重再建标签，否则没存成也会留下空标签
    const pageKey = samePageKey(validUrl)
    const dup = pageKey && params.allowDuplicate !== true
      ? ds.bookmarks.find((b: Bookmark) => !b.deletedAt && samePageKey(b.url) === pageKey)
      : undefined
    if (dup) {
      const dupCat = ds.categoryMap[dup.categoryId]?.name || '未分类'
      return { success: false, message: `书签库里已有这个网页「${dup.title || domain(dup.url)}」（归属「${dupCat}」），没有重复添加。如果确实需要，可以再存一份。` }
    }

    const rawTitle = (params.title || '').trim() || domain(validUrl) || '新书签'

    // 匹配分类
    let targetCatId = CAT_UNCATEGORIZED
    const catInput = params.targetCategory || params.category
    if (catInput) {
      const foundCat = _findActiveCategory(ds, catInput)
      if (foundCat) targetCatId = foundCat.id
    }

    // 匹配父书签（若有嵌套要求）
    let parentId: string | null = null
    const parentInput = params.targetParent || params.parentId
    if (parentInput) {
      const pBm = findBookmark(parentInput)
      if (pBm) parentId = pBm.id
    }

    // 标签处理
    const attrMap: Record<string, boolean> = {}
    if (Array.isArray(params.tags) && params.tags.length > 0) {
      for (const tName of params.tags) {
        const cleanT = String(tName).trim()
        if (!cleanT) continue
        const existingAttr = ds.customAttributes.find(
          (a: CustomAttribute) => !a.deletedAt && a.name.toLowerCase() === cleanT.toLowerCase(),
        )
        let aId = existingAttr?.id
        if (!aId) {
          aId = attrSlug(cleanT) || gid()
          if (ds.attributeMap[aId]) aId = `attr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
          ds.addAttribute({ id: aId, name: cleanT, type: 'boolean' })
        }
        attrMap[aId] = true
      }
    }

    const newBm: Bookmark = {
      ...bookmarkDefaults(ds.nextBookmarkOrder?.() ?? ds.bookmarks.length),
      title: rawTitle,
      url: validUrl,
      username: '',
      password: '',
      notes: sanitizeHTML(params.notes || '').trim(),
      icon: (params.icon || '').trim() || favicon(validUrl),
      categoryId: targetCatId,
      parentId,
      attributes: attrMap,
    }
    const { id } = newBm
    if (ds.addBookmark(newBm) === false) return { success: false, message: '当前无法添加书签' }
    app.save?.()

    pushUndoAction({
      type: 'bookmark_add',
      description: `添加书签「${rawTitle}」`,
      revert: () => {
        ds.deleteBookmark(id)
        app.save?.()
        return `已撤销添加书签「${rawTitle}」`
      },
    })
    toastWithUndo(`已添加书签「${rawTitle}」`, () => {
      ds.deleteBookmark(id)
      app.save?.()
    })

    const catName = ds.categoryMap[targetCatId]?.name || '未分类'
    return { success: true, message: `已成功为您添加书签「${rawTitle}」（归属「${catName}」）。`, data: newBm }
  }

  // 针对现有书签的操作先定位
  const targetQuery = params.target || params.bookmarkId || params.url || params.title
  const bm = findBookmark(targetQuery, action === 'restore')
  if (!bm) {
    return { success: false, message: `书签库中未能找到与「${targetQuery || '指定条件'}」匹配的书签。` }
  }

  if (action === 'update') {
    const prevSnapshot: Partial<Bookmark> = {
      title: bm.title,
      url: bm.url,
      notes: bm.notes,
      icon: bm.icon,
      attributes: { ...(bm.attributes || {}) },
    }
    const patch: Partial<Bookmark> = {}
    if (params.title) {
      if (bm.title && isThreePartCipher(bm.title)) {
        return { success: false, message: '书签标题当前处于加密锁定状态，为防密文损坏，禁止修改。' }
      }
      patch.title = params.title.trim()
    }
    if (params.url) {
      if (bm.url && isThreePartCipher(bm.url)) {
        return { success: false, message: '书签网址当前处于加密锁定状态，为防密文损坏，禁止修改。' }
      }
      patch.url = params.url.trim()
    }
    if (params.notes !== undefined) {
      if (bm.notes && isThreePartCipher(bm.notes)) {
        return { success: false, message: '书签附注当前处于加密锁定状态，为防密文损坏，禁止覆盖。' }
      }
      patch.notes = sanitizeHTML(params.notes).trim()
    }
    if (params.icon) patch.icon = params.icon.trim()

    if (Array.isArray(params.tags)) {
      const nextAttrs = { ...(bm.attributes || {}) }
      for (const tName of params.tags) {
        const cleanT = String(tName).trim()
        if (!cleanT) continue
        const existing = ds.customAttributes.find(
          (a: CustomAttribute) => !a.deletedAt && a.name.toLowerCase() === cleanT.toLowerCase(),
        )
        let aId = existing?.id
        if (!aId) {
          aId = attrSlug(cleanT) || gid()
          if (ds.attributeMap[aId]) aId = `attr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
          ds.addAttribute({ id: aId, name: cleanT, type: 'boolean' })
        }
        nextAttrs[aId] = true
      }
      patch.attributes = nextAttrs
    }

    ds.updateBookmark(bm.id, patch)
    app.save?.()

    pushUndoAction({
      type: 'bookmark_update',
      description: `修改书签「${bm.title}」`,
      revert: () => {
        ds.updateBookmark(bm.id, prevSnapshot)
        app.save?.()
        return `已恢复书签「${prevSnapshot.title}」的原始资料`
      },
    })
    return { success: true, message: `已成功更新书签「${bm.title}」的信息。`, data: bm }
  }

  if (action === 'move') {
    const rawCat = (params.targetCategory || params.category || '').trim()
    if (!rawCat) return { success: false, message: '移动失败：未指明目标分类。' }
    const targetCat = _findActiveCategory(ds, rawCat)
    if (!targetCat) return { success: false, message: `未找到目标分类「${params.targetCategory || params.category}」。` }

    const prevCatId = bm.categoryId
    ds.updateBookmark(bm.id, { categoryId: targetCat.id })
    app.save?.()

    pushUndoAction({
      type: 'bookmark_move',
      description: `移动书签「${bm.title}」至「${targetCat.name}」`,
      revert: () => {
        ds.updateBookmark(bm.id, { categoryId: prevCatId })
        app.save?.()
        return `已将书签「${bm.title}」移回原分类`
      },
    })
    toastWithUndo(`已将「${bm.title}」移至「${targetCat.name}」`, () => {
      ds.updateBookmark(bm.id, { categoryId: prevCatId })
      app.save?.()
    })
    return { success: true, message: `已为您将书签「${bm.title}」移动至分类「${targetCat.name}」。`, data: bm }
  }

  if (action === 'set_parent') {
    const parentQuery = (params.targetParent || params.parentId || '').trim()
    if (!parentQuery) return { success: false, message: '请提供欲挂靠的父书签名称或网址。' }
    const parentBm = findBookmark(parentQuery)
    if (!parentBm) return { success: false, message: `未找到父书签「${parentQuery}」。` }
    if (parentBm.id === bm.id) return { success: false, message: '不能将书签自身设置为其父级。' }
    // 递归回溯父链，彻底杜绝多级嵌套成环（A -> B -> C -> A）引发的栈溢出崩溃
    let currPId: string | null = parentBm.parentId || null
    let hasCycle = false
    const visited = new Set<string>([parentBm.id])
    while (currPId) {
      if (currPId === bm.id) {
        hasCycle = true
        break
      }
      if (visited.has(currPId)) break
      visited.add(currPId)
      const ancestor = ds.bookmarks.find((b: Bookmark) => b.id === currPId)
      currPId = ancestor?.parentId || null
    }
    if (hasCycle) return { success: false, message: '检测到循环从属关系，无法嵌套。' }

    const prevParent = bm.parentId
    ds.updateBookmark(bm.id, { parentId: parentBm.id })
    app.save?.()

    pushUndoAction({
      type: 'bookmark_nest',
      description: `将「${bm.title}」挂靠于「${parentBm.title}」下`,
      revert: () => {
        ds.updateBookmark(bm.id, { parentId: prevParent })
        app.save?.()
        return `已恢复「${bm.title}」的原从属关系`
      },
    })
    return { success: true, message: `已为您将「${bm.title}」挂靠在父站点「${parentBm.title}」下。`, data: bm }
  }

  if (action === 'remove_parent') {
    const prevParent = bm.parentId
    if (!prevParent) {
      return { success: true, message: `书签「${bm.title}」原本即为顶级独立书签，无需解绑。` }
    }
    ds.updateBookmark(bm.id, { parentId: null })
    app.save?.()

    pushUndoAction({
      type: 'bookmark_unnest',
      description: `将「${bm.title}」解绑为顶级书签`,
      revert: () => {
        ds.updateBookmark(bm.id, { parentId: prevParent })
        app.save?.()
        return `已将「${bm.title}」重新挂回原父级`
      },
    })
    return { success: true, message: `已为您将「${bm.title}」从父级解绑，恢复为独立顶级书签。`, data: bm }
  }

  if (action === 'delete') {
    // 防同名/同网址歧义误删保护：若非按唯一 ID 定位，且库中存在多条同名书签，拒绝盲目删除
    const qRaw = (targetQuery || '').trim()
    const isExactIdMatch = bm.id === qRaw
    if (!isExactIdMatch) {
      const qLower = qRaw.toLowerCase()
      const titleMatches = ds.bookmarks.filter(
        (b: Bookmark) => !b.deletedAt && b.title?.trim().toLowerCase() === qLower,
      )
      if (titleMatches.length > 1) {
        return {
          success: false,
          message: `检测到库中存在 ${titleMatches.length} 个名为「${bm.title}」的书签。为防止误删您的常用书签，请指定具体书签 ID 执行删除，或使用“合并重复项”功能（merge_duplicates）进行安全去重合并。`,
        }
      }
    }

    const title = bm.title
    const cm = ds.childrenMap
    const ids = collectDescendantIds(
      pid => (cm && Object.keys(cm).length > 0 ? cm[pid] : ds.bookmarks.filter(b => b.parentId === pid && !b.deletedAt)),
      bm.id,
    )
    for (const id of ids) {
      ds.deleteBookmark(id)
    }
    app.save?.()

    const sortedRestore = sortBmIdsAncestorsFirst(ids, ds._bmMap)
    pushUndoAction({
      type: 'bookmark_delete',
      description: `删除书签「${title}」`,
      revert: () => {
        for (const bid of sortedRestore) {
          ds.restoreBookmark(bid)
        }
        app.save?.()
        return `已恢复书签「${title}」`
      },
    })
    toastWithUndo(`书签「${title}」已移入回收站`, () => {
      for (const bid of sortedRestore) {
        ds.restoreBookmark(bid)
      }
      app.save?.()
    })
    return { success: true, message: `已为您将书签「${title}」移入回收站。` }
  }

  if (action === 'restore') {
    ds.restoreBookmark(bm.id)
    app.save?.()

    pushUndoAction({
      type: 'bookmark_restore',
      description: `恢复书签「${bm.title}」`,
      revert: () => {
        ds.deleteBookmark(bm.id)
        app.save?.()
        return `已撤销恢复「${bm.title}」`
      },
    })
    return { success: true, message: `已为您从回收站恢复书签「${bm.title}」。`, data: bm }
  }

  if (action === 'toggle_pin') {
    ds.togglePin('bookmark', bm.id)
    app.save?.()
    const nowPinned = !!ds.bookmarkMap[bm.id]?.pinnedAt

    pushUndoAction({
      type: 'bookmark_pin',
      description: `${nowPinned ? '置顶' : '取消置顶'}书签「${bm.title}」`,
      revert: () => {
        ds.togglePin('bookmark', bm.id)
        app.save?.()
        return `已撤销置顶切换`
      },
    })
    return { success: true, message: nowPinned ? `已成功将书签「${bm.title}」置顶。` : `已取消书签「${bm.title}」的置顶。` }
  }

  return { success: false, message: `不支持的书签操作动作：${action}` }
}
