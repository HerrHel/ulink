/**
 * agent/settings.ts — 全能管家：偏好调度 manage_settings（自 universalAgent.ts 拆出，行为不变）
 * 写操作均接入 siteUndoStack 撤销事务栈；破坏性操作走 siteHitl 二次确认。
 */
import { useDataStore } from '../../../stores/data.js'
import { useUIStore, type LayoutMode } from '../../../stores/ui.js'
import { useAppStore } from '../../../stores/app.js'
import { pushUndoAction } from '../siteUndoStack.js'
import { askConfirm, buildTrashClearConfirmMessage } from '../siteHitl.js'
import type { Bookmark, Category, SiblingGroup } from '../../../types.js'
import { _findActiveCategory } from './shared.js'
import type { AgentExecutionContext, AgentExecutionResult } from './shared.js'

// ─────────────────────────────────────────────────────────────
// 5. 设置与系统偏好调度 (manage_settings)
// ─────────────────────────────────────────────────────────────

export interface ManageSettingsParams {
  action: 'toggle_theme' | 'change_view' | 'navigate' | 'empty_trash' | 'export_data'
  themeMode?: 'dark' | 'light' | 'auto'
  viewLayout?: 'grid' | 'list' | 'compact'
  navigateTarget?: 'category' | 'workspace' | 'trash' | 'settings'
  targetName?: string
  exportFormat?: 'json' | 'html'
  reason?: string
}

export async function executeManageSettings(
  params: ManageSettingsParams,
  context?: AgentExecutionContext,
): Promise<AgentExecutionResult> {
  const ds = context?.ds ?? useDataStore()
  const ui = context?.ui ?? useUIStore()
  const app = context?.app ?? useAppStore()
  if (context?.signal?.aborted) return { success: false, message: '操作已取消。' }

  const action = params.action

  if (action === 'toggle_theme') {
    const mode = params.themeMode || 'auto'
    const prevMode = ui.themeMode
    const prevColor = ui.themeColor
    if (mode === 'auto') {
      if (ui.themeMode !== 'auto') {
        ui.toggleAutoTheme?.()
      }
    } else {
      ui.setThemeColor?.(mode)
    }
    ui.saveUIState?.()

    pushUndoAction({
      type: 'theme_toggle',
      description: `切换主题模式为「${mode}」`,
      revert: () => {
        if (prevMode === 'auto') {
          if (ui.themeMode !== 'auto') ui.toggleAutoTheme?.()
        } else {
          ui.setThemeColor?.(prevColor)
        }
        ui.saveUIState?.()
        return `已恢复主题模式为「${prevMode === 'auto' ? '跟随系统' : prevColor}」`
      },
    })
    return { success: true, message: `已为您将主题外观切换为「${mode}」模式。` }
  }

  if (action === 'change_view') {
    const rawLayout = params.viewLayout || 'grid'
    const layout: LayoutMode = rawLayout === 'compact' ? 'mini-grid' : rawLayout
    const prevLayout = ui.layoutMode
    ui.layoutMode = layout
    ui.saveUIState?.()

    pushUndoAction({
      type: 'view_change',
      description: `切换布局排版为「${layout}」`,
      revert: () => {
        ui.layoutMode = prevLayout
        ui.saveUIState?.()
        return `已恢复布局为「${prevLayout}」`
      },
    })
    return { success: true, message: `已为您将主视图排版切换为「${layout}」布局。` }
  }

  if (action === 'navigate') {
    const targetType = params.navigateTarget || 'category'

    if (targetType === 'category') {
      const cat = _findActiveCategory(ds, params.targetName)
      if (cat) {
        ui.curCat = cat.id
        ui.focusedGroupId = null
        ui.activeView = 'bookmarks'
        return { success: true, message: `已为您跳转至分类视图：「${cat.name}」。` }
      }
      return { success: false, message: `未能定位到名称包含「${params.targetName}」的分类。` }
    }

    if (targetType === 'workspace') {
      const rawQ = (params.targetName || '').trim()
      const nameQ = rawQ.toLowerCase()
      const activeGrps = ds.siblingGroups.filter((g: SiblingGroup) => !g.deletedAt)
      const grp = rawQ
        ? (activeGrps.find((g: SiblingGroup) => g.id === rawQ)
          || activeGrps.find((g: SiblingGroup) => g.name.trim().toLowerCase() === nameQ)
          || activeGrps.find((g: SiblingGroup) => g.name.toLowerCase().includes(nameQ)))
        : undefined
      if (grp) {
        ui.focusedGroupId = grp.id
        if (grp.categoryId) ui.curCat = grp.categoryId
        ui.activeView = 'bookmarks'
        return { success: true, message: `已为您聚焦进入工作台：「${grp.name}」。` }
      }
      return { success: false, message: `未能定位到名称包含「${params.targetName}」的工作台。` }
    }

    if (targetType === 'trash') {
      ui.panels.trash = true
      ui.activeView = 'bookmarks'
      return { success: true, message: '已为您在右侧展开回收站管理面板。' }
    }

    if (targetType === 'settings') {
      ui.panels.settings = true
      return { success: true, message: '已为您打开偏好设置弹窗。' }
    }
  }

  if (action === 'empty_trash') {
    const bmsCount = ds.bookmarks.filter((b: Bookmark) => b.deletedAt).length
    const grpsCount = ds.siblingGroups.filter((g: SiblingGroup) => g.deletedAt).length
    const catsCount = ds.categories.filter((c: Category) => c.deletedAt).length
    const totalTrash = bmsCount + grpsCount + catsCount
    if (totalTrash === 0) {
      return { success: true, message: '当前回收站内无任何暂存项目，无需清空。' }
    }
    const confirmed = await askConfirm(buildTrashClearConfirmMessage(totalTrash, bmsCount, grpsCount, catsCount))
    if (context?.signal?.aborted) return { success: false, message: '操作已取消。' }
    if (!confirmed) {
      return { success: false, message: '清空回收站操作已取消，您的暂存数据未受影响。' }
    }
    ds.emptyTrash()
    app.save?.()
    return { success: true, message: `已为您彻底清空回收站，共永久抹除了 ${totalTrash} 个暂存项目。` }
  }

  if (action === 'export_data') {
    return { success: true, message: '已为您准备好全库数据导出任务，请在卡片中确认下载。' }
  }

  return { success: false, message: `不支持的设置操作动作：${action}` }
}
