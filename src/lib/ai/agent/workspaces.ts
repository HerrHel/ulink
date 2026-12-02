/**
 * agent/workspaces.ts — 全能管家：工作台装配 manage_workspaces（自 universalAgent.ts 拆出，行为不变）
 * 写操作均接入 siteUndoStack 撤销事务栈；破坏性操作走 siteHitl 二次确认。
 */
import { useDataStore } from '../../../stores/data.js'
import { useAppStore } from '../../../stores/app.js'
import { gid, sanitizeHTML } from '../../../utils.js'
import { isThreePartCipher } from '../../../crypto.js'
import { pushUndoAction } from '../siteUndoStack.js'
import { toastWithUndo } from '../../toast.js'
import { CAT_UNCATEGORIZED, ATTR_IS_GROUP } from '../../../config/constants.js'
import type { SiblingGroup } from '../../../types.js'
import { _findActiveCategory, _findActiveBookmarkByQuery } from './shared.js'
import type { AgentExecutionContext, AgentExecutionResult } from './shared.js'

// ─────────────────────────────────────────────────────────────
// 4. 工作台/笔记组管理 (manage_workspaces)
// ─────────────────────────────────────────────────────────────

export interface ManageWorkspacesParams {
  action: 'create' | 'rename' | 'delete' | 'restore' | 'add_bookmarks' | 'remove_bookmarks' | 'update_notes'
  workspaceId?: string
  name?: string
  newName?: string
  notes?: string
  targetCategory?: string
  category?: string
  bookmarkQueries?: string[]
  bookmarkIds?: string[]
  reason?: string
}

export async function executeManageWorkspaces(
  params: ManageWorkspacesParams,
  context?: AgentExecutionContext,
): Promise<AgentExecutionResult<SiblingGroup>> {
  const ds = context?.ds ?? useDataStore()
  const app = context?.app ?? useAppStore()
  if (context?.signal?.aborted) return { success: false, message: '操作已取消。' }

  const action = params.action
  const rawName = (params.name || '').trim()

  const findWorkspace = (identifier?: string, includeDeleted = false): SiblingGroup | undefined => {
    if (!identifier) return undefined
    const clean = identifier.trim()
    const byId = ds.siblingGroups.find((g: SiblingGroup) => (includeDeleted || !g.deletedAt) && g.id === clean)
    if (byId) return byId
    const lower = clean.toLowerCase()
    // 优先全名精确匹配，杜绝“极客工具”误伤“极客工具进阶”
    const exactMatch = ds.siblingGroups.find((g: SiblingGroup) => (includeDeleted || !g.deletedAt) && g.name.trim().toLowerCase() === lower)
    if (exactMatch) return exactMatch
    return ds.siblingGroups.find((g: SiblingGroup) => (includeDeleted || !g.deletedAt) && g.name.toLowerCase().includes(lower))
  }

  if (action === 'create') {
    const wsName = rawName || '专属工作台'
    let catId = CAT_UNCATEGORIZED
    const catInput = params.targetCategory || params.category
    if (catInput) {
      const found = _findActiveCategory(ds, catInput)
      if (found) catId = found.id
    }

    // 匹配欲装配的书签
    const matchedIds: string[] = []
    const queries = params.bookmarkQueries || params.bookmarkIds || []
    if (Array.isArray(queries)) {
      for (const bq of queries) {
        const matched = _findActiveBookmarkByQuery(ds, String(bq))
        if (matched && !matchedIds.includes(matched.id)) {
          matchedIds.push(matched.id)
        }
      }
    }

    const id = gid()
    const newGroup: SiblingGroup = {
      id,
      name: wsName,
      categoryId: catId,
      icon: 'folder',
      order: ds.siblingGroups.length,
      isExpanded: false,
      attributes: { [ATTR_IS_GROUP]: true },
      bookmarkIds: matchedIds,
      notes: sanitizeHTML(params.notes || '').trim(),
      updatedAt: Date.now(),
      useCount: 0,
    }
    ds.addGroup(newGroup)
    app.save?.()

    pushUndoAction({
      type: 'workspace_create',
      description: `创建工作台「${wsName}」`,
      revert: () => {
        ds.deleteGroup(id)
        app.save?.()
        return `已撤销创建工作台「${wsName}」`
      },
    })
    toastWithUndo(`已搭建工作台「${wsName}」`, () => {
      ds.deleteGroup(id)
      app.save?.()
    })

    return {
      success: true,
      message: `已为您成功搭建工作台「${wsName}」（内含 ${matchedIds.length} 个工具书签）。`,
      data: newGroup,
    }
  }

  const grp = findWorkspace(params.workspaceId || rawName, action === 'restore')
  if (!grp) {
    return { success: false, message: `未找到工作台「${rawName || params.workspaceId}」。` }
  }

  if (action === 'rename') {
    if (grp.name && isThreePartCipher(grp.name)) {
      return { success: false, message: '该笔记处于加密锁定状态，解锁后才能重命名。' }
    }
    const nextName = (params.newName || '').trim()
    if (!nextName) return { success: false, message: '重命名失败：新工作台名称不能为空。' }
    const prevName = grp.name
    ds.updateGroup(grp.id, { name: nextName })
    app.save?.()

    pushUndoAction({
      type: 'workspace_rename',
      description: `重命名工作台「${prevName}」为「${nextName}」`,
      revert: () => {
        ds.updateGroup(grp.id, { name: prevName })
        app.save?.()
        return `已恢复工作台名称为「${prevName}」`
      },
    })
    return { success: true, message: `已成功将工作台「${prevName}」重命名为「${nextName}」。` }
  }

  if (action === 'update_notes') {
    if (grp.notes && isThreePartCipher(grp.notes)) {
      return { success: false, message: '该笔记处于加密锁定状态，解锁后才能修改内容。' }
    }
    const prevNotes = grp.notes
    const safeNotes = sanitizeHTML(params.notes || '')
    ds.updateGroup(grp.id, { notes: safeNotes })
    app.save?.()

    pushUndoAction({
      type: 'workspace_notes',
      description: `更新工作台「${grp.name}」笔记`,
      revert: () => {
        ds.updateGroup(grp.id, { notes: prevNotes })
        app.save?.()
        return `已恢复工作台「${grp.name}」的历史笔记`
      },
    })
    return { success: true, message: `已成功更新工作台「${grp.name}」的笔记内容。` }
  }

  if (action === 'add_bookmarks' || action === 'remove_bookmarks') {
    const prevIds = [...(grp.bookmarkIds || [])]
    const curIdsSet = new Set(prevIds)
    const queries = params.bookmarkQueries || params.bookmarkIds || []

    if (Array.isArray(queries)) {
      for (const bq of queries) {
        const targetBm = _findActiveBookmarkByQuery(ds, String(bq))
        if (targetBm) {
          if (action === 'add_bookmarks') curIdsSet.add(targetBm.id)
          else curIdsSet.delete(targetBm.id)
        }
      }
    }

    const nextIds = Array.from(curIdsSet)
    ds.updateGroup(grp.id, { bookmarkIds: nextIds })
    app.save?.()

    pushUndoAction({
      type: 'workspace_modify_bms',
      description: `调整工作台「${grp.name}」的书签集合`,
      revert: () => {
        ds.updateGroup(grp.id, { bookmarkIds: prevIds })
        app.save?.()
        return `已恢复工作台「${grp.name}」书签成员`
      },
    })

    const diff = Math.abs(nextIds.length - prevIds.length)
    return {
      success: true,
      message:
        action === 'add_bookmarks'
          ? `已成功向工作台「${grp.name}」增补 ${diff} 个书签工具。`
          : `已成功从工作台「${grp.name}」移出 ${diff} 个书签工具。`,
    }
  }

  if (action === 'delete') {
    const qRaw = (params.workspaceId || rawName).trim()
    if (grp.id !== qRaw) {
      const qLower = qRaw.toLowerCase()
      const titleMatches = ds.siblingGroups.filter(
        (g: SiblingGroup) => !g.deletedAt && g.name?.trim().toLowerCase() === qLower,
      )
      if (titleMatches.length > 1) {
        return {
          success: false,
          message: `检测到库中存在 ${titleMatches.length} 个名为「${grp.name}」的工作台。为防误删，请指定具体工作台 ID 执行删除。`,
        }
      }
    }

    ds.deleteGroup(grp.id)
    app.save?.()

    pushUndoAction({
      type: 'workspace_delete',
      description: `删除工作台「${grp.name}」`,
      revert: () => {
        ds.restoreGroup(grp.id)
        app.save?.()
        return `已恢复工作台「${grp.name}」`
      },
    })
    toastWithUndo(`工作台「${grp.name}」已移入回收站`, () => {
      ds.restoreGroup(grp.id)
      app.save?.()
    })
    return { success: true, message: `已将工作台「${grp.name}」移入回收站。` }
  }

  if (action === 'restore') {
    ds.restoreGroup(grp.id)
    app.save?.()

    pushUndoAction({
      type: 'workspace_restore',
      description: `恢复工作台「${grp.name}」`,
      revert: () => {
        ds.deleteGroup(grp.id)
        app.save?.()
        return `已撤销恢复工作台「${grp.name}」`
      },
    })
    return { success: true, message: `已恢复工作台「${grp.name}」。`, data: grp }
  }

  return { success: false, message: `不支持的工作台操作动作：${action}` }
}
