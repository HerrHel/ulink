/**
 * retentionPrompts.ts — 主工作区轻量留存提示的状态与选择逻辑
 *
 * 严格互斥：同一时刻最多只显示 1 条提示，按优先级取最高项：
 *   1. guestShareSync：未登录访客刚从分享页存下内容 → 提醒绑定邮箱跨设备同步防丢
 *   2. aiOrganizeImport：刚批量导入 >= 10 个书签且开启 AI → 引导试试 AI 自动分类/整理
 *   3. guestLocalSync：从没登录过的访客自己存了书签（满 5 个，或隔天再来）→ 提醒登录防丢，关掉后不再出现
 *   4. coldStartImport：仍只有默认示例书签（访客与已登录都算）→ 引导导入收藏夹，电脑上另给 Edge 扩展
 */
import { ref } from 'vue'
import { safeGetItem, safeRemoveItem, safeSetItem } from './storageSafe.js'

export const GUEST_SHARE_SAVED_KEY = 'lv_guest_share_saved'
export const COLD_IMPORT_DISMISSED_KEY = 'lv_cold_import_dismissed'
export const GUEST_SYNC_DISMISSED_KEY = 'lv_guest_sync_dismissed'
export const BULK_IMPORT_AI_THRESHOLD = 10
/** 访客自建书签满这个数就提醒登录；不足时隔天再来也提醒 */
export const GUEST_SYNC_THRESHOLD = 5

/** 首次安装 / 重置生成的默认示例书签 ID（含官网子书签与双语变体） */
export const SEED_BOOKMARK_IDS = new Set([
  'b1', 'b2', 'b3', 'sb1', 'sb2', 'b4', 'b5', 'b6', 'b8', 'b14',
  'bm_ulink_home', 'bm_ulink_landing', 'bm_ulink_app', 'bm_ulink_edge_ext',
])

export type WorkspacePromptKind = 'guestShareSync' | 'aiOrganizeImport' | 'guestLocalSync' | 'coldStartImport'

export interface WorkspacePrompt {
  kind: WorkspacePromptKind
  importCount?: number
  /** guestLocalSync：只存在本机的书签数 */
  localCount?: number
}

export interface WorkspacePromptContext {
  shareMode: boolean
  extPanelActive: boolean
  curSpace: string
  activeView: string
  focusedGroupId: string | null
  isFiltered: boolean
  isLoggedIn: boolean
  /** 登录态恢复与（已登录时的）首次同步都已落定；未落定前不判冷启动，防老用户打开瞬间闪提示 */
  startupSettled: boolean
  aiEnabled: boolean
  hasCustomBookmarks: boolean
  guestShareSaved: boolean
  recentImportCount: number
  /** 该提醒访客登录时的本机书签数；0 = 不提醒（见 guestSyncReminderCount） */
  guestLocalCount: number
  coldImportDismissed: boolean
}

export const guestShareSavedState = ref(safeGetItem(GUEST_SHARE_SAVED_KEY) === '1')
export const coldImportDismissedState = ref(safeGetItem(COLD_IMPORT_DISMISSED_KEY) === '1')
export const guestSyncDismissedState = ref(safeGetItem(GUEST_SYNC_DISMISSED_KEY) === '1')
export const recentImportCountState = ref(0)
/** 本次打开先不提醒访客登录：刚关掉 AI 整理提示，紧接着再弹一条太烦 */
export const guestSyncSnoozedState = ref(false)
/** 冷启动导入横幅正在显示（App.vue 写入）：上手指南卡片据此收起自己的导入按钮，避免两个入口挨在一起 */
export const coldImportBannerVisible = ref(false)

export function syncRetentionFromStorage(): void {
  guestShareSavedState.value = safeGetItem(GUEST_SHARE_SAVED_KEY) === '1'
  coldImportDismissedState.value = safeGetItem(COLD_IMPORT_DISMISSED_KEY) === '1'
  guestSyncDismissedState.value = safeGetItem(GUEST_SYNC_DISMISSED_KEY) === '1'
}

export function markGuestShareSaved(): void {
  safeSetItem(GUEST_SHARE_SAVED_KEY, '1')
  guestShareSavedState.value = true
}

export function clearGuestShareSaved(): void {
  safeRemoveItem(GUEST_SHARE_SAVED_KEY)
  guestShareSavedState.value = false
}

export function markRecentImportPrompt(importedBookmarks: number): void {
  if (importedBookmarks >= BULK_IMPORT_AI_THRESHOLD) {
    recentImportCountState.value = importedBookmarks
  }
}

export function clearRecentImportPrompt(): void {
  recentImportCountState.value = 0
}

export function dismissColdImportPrompt(): void {
  safeSetItem(COLD_IMPORT_DISMISSED_KEY, '1')
  coldImportDismissedState.value = true
}

export function dismissGuestSyncPrompt(): void {
  safeSetItem(GUEST_SYNC_DISMISSED_KEY, '1')
  guestSyncDismissedState.value = true
}

export function snoozeGuestSyncPrompt(): void {
  guestSyncSnoozedState.value = true
}

/** 访客自建书签满 GUEST_SYNC_THRESHOLD 个，或最早一个存于今天之前 → 返回自建数量；否则返回 0 */
export function guestSyncReminderCount(
  bookmarks: readonly { id: string; createdAt?: number; deletedAt?: number }[],
  now = Date.now(),
): number {
  let count = 0
  let oldest = Infinity
  for (const b of bookmarks) {
    if (!b || b.deletedAt || SEED_BOOKMARK_IDS.has(b.id)) continue
    count++
    if (b.createdAt && b.createdAt < oldest) oldest = b.createdAt
  }
  return count >= GUEST_SYNC_THRESHOLD || oldest < new Date(now).setHours(0, 0, 0, 0) ? count : 0
}

export function hasCustomBookmarks(
  bookmarks: readonly { id: string; deletedAt?: number }[],
): boolean {
  for (const b of bookmarks) {
    if (!b || b.deletedAt) continue
    if (!SEED_BOOKMARK_IDS.has(b.id)) return true
  }
  return false
}

export function pickWorkspacePrompt(ctx: WorkspacePromptContext): WorkspacePrompt | null {
  if (ctx.shareMode || ctx.extPanelActive || ctx.curSpace !== 'main' || ctx.activeView !== 'bookmarks') {
    return null
  }
  if (!ctx.isLoggedIn && ctx.guestShareSaved) {
    return { kind: 'guestShareSync' }
  }
  if (!ctx.focusedGroupId && ctx.aiEnabled && ctx.recentImportCount >= BULK_IMPORT_AI_THRESHOLD) {
    return { kind: 'aiOrganizeImport', importCount: ctx.recentImportCount }
  }
  if (!ctx.focusedGroupId && !ctx.isFiltered && ctx.startupSettled && !ctx.isLoggedIn && ctx.guestLocalCount > 0) {
    return { kind: 'guestLocalSync', localCount: ctx.guestLocalCount }
  }
  if (
    !ctx.focusedGroupId
    && !ctx.isFiltered
    && ctx.startupSettled
    && !ctx.hasCustomBookmarks
    && !ctx.coldImportDismissed
  ) {
    return { kind: 'coldStartImport' }
  }
  return null
}

/** 测试辅助：重置本模块内存状态 */
export function __resetRetentionPromptsForTest(): void {
  recentImportCountState.value = 0
  guestSyncSnoozedState.value = false
  coldImportBannerVisible.value = false
  syncRetentionFromStorage()
}
