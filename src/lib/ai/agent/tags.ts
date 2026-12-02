/**
 * agent/tags.ts — 全能管家：标签属性 manage_tags（自 universalAgent.ts 拆出，行为不变）
 * 写操作均接入 siteUndoStack 撤销事务栈；破坏性操作走 siteHitl 二次确认。
 */
import { useDataStore } from '../../../stores/data.js'
import { useAppStore } from '../../../stores/app.js'
import { gid } from '../../../utils.js'
import { isThreePartCipher } from '../../../crypto.js'
import { attrSlug } from '../../../composables/domain/attrSlug.js'
import { pushUndoAction } from '../siteUndoStack.js'
import { toastWithUndo } from '../../toast.js'
import { ATTR_IS_GROUP } from '../../../config/constants.js'
import type { CustomAttribute } from '../../../types.js'
import type { AgentExecutionContext, AgentExecutionResult } from './shared.js'

// ─────────────────────────────────────────────────────────────
// 2. 标签与属性管理 (manage_tags)
// ─────────────────────────────────────────────────────────────

export interface ManageTagsParams {
  action: 'create' | 'rename' | 'delete' | 'restore'
  name?: string
  newName?: string
  tagId?: string
  reason?: string
}

export async function executeManageTags(
  params: ManageTagsParams,
  context?: AgentExecutionContext,
): Promise<AgentExecutionResult<CustomAttribute>> {
  const ds = context?.ds ?? useDataStore()
  const app = context?.app ?? useAppStore()
  if (context?.signal?.aborted) return { success: false, message: '操作已取消。' }

  const action = params.action
  const rawName = (params.name || '').trim()

  const findTag = (identifier?: string, includeDeleted = false): CustomAttribute | undefined => {
    if (!identifier) return undefined
    const clean = identifier.trim()
    const byId = ds.customAttributes.find((a: CustomAttribute) => (includeDeleted || !a.deletedAt) && a.id === clean)
    if (byId) return byId
    const lower = clean.toLowerCase()
    return ds.customAttributes.find((a: CustomAttribute) => (includeDeleted || !a.deletedAt) && a.name.toLowerCase() === lower)
  }

  if (action === 'create') {
    if (!rawName) return { success: false, message: '创建失败：未提供标签名称。' }
    const exists = ds.customAttributes.find((a: CustomAttribute) => !a.deletedAt && a.name.toLowerCase() === rawName.toLowerCase())
    if (exists) {
      return { success: false, message: `标签「${rawName}」已存在，无需重复创建。` }
    }
    const tagId = attrSlug(rawName) || gid()
    const newAttr: CustomAttribute = {
      id: ds.attributeMap[tagId] ? `attr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` : tagId,
      name: rawName,
      type: 'boolean',
      updatedAt: Date.now(),
    }
    ds.addAttribute(newAttr)
    app.save?.()

    pushUndoAction({
      type: 'tag_create',
      description: `新建标签「${rawName}」`,
      revert: () => {
        ds.deleteAttribute(newAttr.id)
        app.save?.()
        return `已撤销新建标签「${rawName}」`
      },
    })
    toastWithUndo(`已新建标签「${rawName}」`, () => {
      ds.deleteAttribute(newAttr.id)
      app.save?.()
    })
    return { success: true, message: `已成功创建标签「${rawName}」。`, data: newAttr }
  }

  if (action === 'rename') {
    const tag = findTag(params.tagId || rawName)
    if (!tag) return { success: false, message: `未找到标签「${rawName || params.tagId}」。` }
    if (tag.id === ATTR_IS_GROUP) {
      return { success: false, message: '系统内置属性「笔记」受保护，不支持重命名。' }
    }
    if (tag.name && isThreePartCipher(tag.name)) {
      return { success: false, message: '标签当前处于加密锁定状态，为防密文损坏，禁止重命名。' }
    }
    const nextName = (params.newName || '').trim()
    if (!nextName) return { success: false, message: '重命名失败：新标签名称不能为空。' }
    const prevName = tag.name
    ds.renameAttribute(tag.id, nextName)
    app.save?.()

    pushUndoAction({
      type: 'tag_rename',
      description: `重命名标签「${prevName}」为「${nextName}」`,
      revert: () => {
        ds.renameAttribute(tag.id, prevName)
        app.save?.()
        return `已恢复标签名为「${prevName}」`
      },
    })
    return { success: true, message: `已将标签「${prevName}」重命名为「${nextName}」。` }
  }

  if (action === 'delete') {
    const tag = findTag(params.tagId || rawName)
    if (!tag) return { success: false, message: `未找到待删除的标签「${rawName || params.tagId}」。` }
    if (tag.id === ATTR_IS_GROUP) {
      return { success: false, message: '系统内置属性「笔记」受保护，不支持删除。' }
    }
    const tagName = tag.name
    ds.deleteAttribute(tag.id)
    app.save?.()

    pushUndoAction({
      type: 'tag_delete',
      description: `删除标签「${tagName}」`,
      revert: () => {
        ds.restoreAttribute(tag.id)
        app.save?.()
        return `已恢复标签「${tagName}」`
      },
    })
    toastWithUndo(`标签「${tagName}」已删除`, () => {
      ds.restoreAttribute(tag.id)
      app.save?.()
    })
    return { success: true, message: `已为您删除标签「${tagName}」。` }
  }

  if (action === 'restore') {
    const tag = findTag(params.tagId || rawName, true)
    if (!tag || !tag.deletedAt) return { success: false, message: `未找到可恢复的标签「${rawName || params.tagId}」。` }
    ds.restoreAttribute(tag.id)
    app.save?.()

    pushUndoAction({
      type: 'tag_restore',
      description: `恢复标签「${tag.name}」`,
      revert: () => {
        ds.deleteAttribute(tag.id)
        app.save?.()
        return `已撤销恢复标签「${tag.name}」`
      },
    })
    return { success: true, message: `已为您恢复标签「${tag.name}」。`, data: tag }
  }

  return { success: false, message: `不支持的标签操作动作：${action}` }
}
