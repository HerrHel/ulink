/**
 * agent/categories.ts — 全能管家：分类管理 manage_categories（自 universalAgent.ts 拆出，行为不变）
 * 写操作均接入 siteUndoStack 撤销事务栈；破坏性操作走 siteHitl 二次确认。
 */
import { useDataStore } from '../../../stores/data.js'
import { useAppStore } from '../../../stores/app.js'
import { isThreePartCipher } from '../../../crypto.js'
import { pushUndoAction } from '../siteUndoStack.js'
import { toastWithUndo } from '../../toast.js'
import { CAT_UNCATEGORIZED } from '../../../config/constants.js'
import type { Bookmark, Category, SiblingGroup } from '../../../types.js'
import type { AgentExecutionContext, AgentExecutionResult } from './shared.js'

// ─────────────────────────────────────────────────────────────
// 1. 分类管理 (manage_categories)
// ─────────────────────────────────────────────────────────────

export interface ManageCategoriesParams {
  action: 'create' | 'rename' | 'delete' | 'restore' | 'update_color' | 'update_icon'
  name?: string
  newName?: string
  categoryId?: string
  color?: string
  icon?: string
  reason?: string
}

export async function executeManageCategories(
  params: ManageCategoriesParams,
  context?: AgentExecutionContext,
): Promise<AgentExecutionResult<Category>> {
  const ds = context?.ds ?? useDataStore()
  const app = context?.app ?? useAppStore()
  if (context?.signal?.aborted) return { success: false, message: '操作已取消。' }

  const action = params.action
  const rawName = (params.name || '').trim()

  // 辅助定位分类（支持按 ID 或按名称匹配）
  const findCategory = (identifier?: string, includeDeleted = false): Category | undefined => {
    if (!identifier) return undefined
    const idClean = identifier.trim()
    const byId = ds.categories.find((c: Category) => (includeDeleted || !c.deletedAt) && c.id === idClean)
    if (byId) return byId
    const nameLower = idClean.toLowerCase()
    return ds.categories.find(
      (c: Category) => (includeDeleted || !c.deletedAt) && c.name.trim().toLowerCase() === nameLower,
    )
  }

  if (action === 'create') {
    if (!rawName) {
      return { success: false, message: '创建失败：未提供有效的分类名称。' }
    }
    const reserved = ['all', '全部', 'uncategorized', '未分类']
    if (reserved.includes(rawName.toLowerCase())) {
      return { success: false, message: `创建失败：「${rawName}」为系统保留名称。` }
    }
    const exists = ds.categories.find((c: Category) => !c.deletedAt && c.name.toLowerCase() === rawName.toLowerCase())
    if (exists) {
      return { success: false, message: `分类「${rawName}」已存在，无需重复创建。` }
    }
    const catId = 'cat_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)
    const newCat: Category = {
      id: catId,
      name: rawName,
      icon: params.icon || 'folder',
      color: params.color || '#122E8A',
      order: ds.categories.length,
      updatedAt: Date.now(),
    }
    ds.addCategory(newCat)
    app.save?.()

    pushUndoAction({
      type: 'category_create',
      description: `新建分类「${rawName}」`,
      revert: () => {
        ds.deleteCategory(catId)
        app.save?.()
        return `已撤销新建分类「${rawName}」`
      },
    })
    toastWithUndo(`已新建分类「${rawName}」`, () => {
      ds.deleteCategory(catId)
      app.save?.()
    })

    return { success: true, message: `已成功为您创建分类「${rawName}」。`, data: newCat }
  }

  if (action === 'rename') {
    const cat = findCategory(params.categoryId || rawName)
    if (!cat) {
      return { success: false, message: `未找到欲重命名的分类「${rawName || params.categoryId}」。` }
    }
    if (cat.id === 'all' || cat.id === CAT_UNCATEGORIZED) {
      return { success: false, message: '系统内置分类受保护，不支持重命名。' }
    }
    if (cat.name && isThreePartCipher(cat.name)) {
      return { success: false, message: '分类当前处于加密锁定状态，为防密文损坏，禁止重命名。' }
    }
    const nextName = (params.newName || '').trim()
    if (!nextName) {
      return { success: false, message: '重命名失败：新分类名称不能为空。' }
    }
    const reserved = ['all', '全部', 'uncategorized', '未分类']
    if (reserved.includes(nextName.toLowerCase())) {
      return { success: false, message: `重命名失败：「${nextName}」为系统保留名称。` }
    }
    const dup = ds.categories.find((c: Category) => !c.deletedAt && c.id !== cat.id && c.name.toLowerCase() === nextName.toLowerCase())
    if (dup) {
      return { success: false, message: `重命名失败：分类「${nextName}」已存在。` }
    }
    const prevName = cat.name
    ds.renameCategory(cat.id, nextName)
    app.save?.()

    pushUndoAction({
      type: 'category_rename',
      description: `重命名分类「${prevName}」为「${nextName}」`,
      revert: () => {
        ds.renameCategory(cat.id, prevName)
        app.save?.()
        return `已恢复分类名称为「${prevName}」`
      },
    })
    toastWithUndo(`分类已重命名为「${nextName}」`, () => {
      ds.renameCategory(cat.id, prevName)
      app.save?.()
    })

    return { success: true, message: `已成功将分类「${prevName}」重命名为「${nextName}」。` }
  }

  if (action === 'delete') {
    const cat = findCategory(params.categoryId || rawName)
    if (!cat) {
      return { success: false, message: `未找到待删除的分类「${rawName || params.categoryId}」。` }
    }
    if (cat.id === 'all' || cat.id === CAT_UNCATEGORIZED) {
      return { success: false, message: '系统内置分类受保护，不支持删除。' }
    }
    const catName = cat.name
    // 记录删除前挂在该分类下的书签与工作台 ID，确保撤销时能够完整复原挂载关系
    const affectedBmIds = ds.bookmarks.filter((b: Bookmark) => !b.deletedAt && b.categoryId === cat.id).map((b: Bookmark) => b.id)
    const affectedGrpIds = ds.siblingGroups.filter((g: SiblingGroup) => !g.deletedAt && g.categoryId === cat.id).map((g: SiblingGroup) => g.id)

    ds.deleteCategory(cat.id)
    app.save?.()

    pushUndoAction({
      type: 'category_delete',
      description: `删除分类「${catName}」`,
      revert: () => {
        ds.restoreCategory(cat.id)
        for (const bid of affectedBmIds) {
          if (ds.bookmarkMap[bid] && !ds.bookmarkMap[bid].deletedAt) {
            ds.updateBookmark(bid, { categoryId: cat.id })
          }
        }
        for (const gid of affectedGrpIds) {
          if (ds.groupMap[gid] && !ds.groupMap[gid].deletedAt) {
            ds.updateGroup(gid, { categoryId: cat.id })
          }
        }
        app.save?.()
        return `已恢复分类「${catName}」及所属书签/工作台`
      },
    })
    toastWithUndo(`分类「${catName}」已移入回收站`, () => {
      ds.restoreCategory(cat.id)
      for (const bid of affectedBmIds) {
        if (ds.bookmarkMap[bid] && !ds.bookmarkMap[bid].deletedAt) {
          ds.updateBookmark(bid, { categoryId: cat.id })
        }
      }
      for (const gid of affectedGrpIds) {
        if (ds.groupMap[gid] && !ds.groupMap[gid].deletedAt) {
          ds.updateGroup(gid, { categoryId: cat.id })
        }
      }
      app.save?.()
    })

    return { success: true, message: `已将分类「${catName}」移入回收站（所属书签已安全暂存入未分类）。` }
  }

  if (action === 'restore') {
    const cat = findCategory(params.categoryId || rawName, true)
    if (!cat || !cat.deletedAt) {
      return { success: false, message: `回收站中未找到分类「${rawName || params.categoryId}」。` }
    }
    ds.restoreCategory(cat.id)
    app.save?.()

    pushUndoAction({
      type: 'category_restore',
      description: `恢复分类「${cat.name}」`,
      revert: () => {
        ds.deleteCategory(cat.id)
        app.save?.()
        return `已撤销恢复分类「${cat.name}」`
      },
    })

    return { success: true, message: `已为您恢复分类「${cat.name}」。`, data: cat }
  }

  if (action === 'update_color' || action === 'update_icon') {
    const cat = findCategory(params.categoryId || rawName)
    if (!cat) return { success: false, message: `未找到分类「${rawName || params.categoryId}」。` }
    const prevColor = cat.color
    const prevIcon = cat.icon
    const patch: Partial<Category> = {}
    if (params.color) patch.color = params.color
    if (params.icon) patch.icon = params.icon
    ds.updateCategory(cat.id, patch)
    app.save?.()

    pushUndoAction({
      type: 'category_update_style',
      description: `更新分类「${cat.name}」外观`,
      revert: () => {
        ds.updateCategory(cat.id, { color: prevColor, icon: prevIcon })
        app.save?.()
        return `已恢复分类「${cat.name}」的外观设置`
      },
    })
    return { success: true, message: `已成功更新分类「${cat.name}」的外观设置。` }
  }

  return { success: false, message: `不支持的分类操作动作：${action}` }
}
