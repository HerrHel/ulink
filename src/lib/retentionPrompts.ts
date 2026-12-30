/**
 * retentionPrompts.ts — 主工作区轻量留存提示的状态与选择逻辑
 *
 * 严格互斥：同一时刻最多只显示 1 条提示，按优先级取最高项：
 *   1. guestShareSync：未登录访客刚从分享页存下内容 → 提醒绑定邮箱跨设备同步防丢
 *   2. aiOrganizeImport：批量导入过书签、且仍有 >= 10 个未分类 → 引导用 AI 整理；标记落盘，刷新后仍在，
 *      一轮没整理完会带着剩余数量再出现，关掉才作罢
 *   3. webSave：电脑上存过书签、但还没从别的网页存过 → 教一种在网页上直接存的办法（Edge 装扩展，其他浏览器拖书签栏按钮）；
 *      最多出现 3 天，关掉或用上就不再出现。访客从第二天起先提醒登录（下一条），免得数据丢了
 *   4. guestLocalSync：从没登录过的访客自己存了书签（满 5 个，或隔天再来）→ 提醒登录防丢，关掉后不再出现
 *   5. coldStartImport：仍只有默认示例书签（访客与已登录都算）→ 引导导入收藏夹，电脑上另给 Edge 扩展
 *   6. keepSaving：刚存了头几个（不足 5 个）→ 请他接着存；与上一条共用「已关闭」标记，关掉就不再引导
 */
import { ref } from 'vue'
import { safeGetItem, safeRemoveItem, safeSetItem } from './storageSafe.js'
import { CAT_UNCATEGORIZED } from '../config/constants.js'

export const GUEST_SHARE_SAVED_KEY = 'lv_guest_share_saved'
export const COLD_IMPORT_DISMISSED_KEY = 'lv_cold_import_dismissed'
export const GUEST_SYNC_DISMISSED_KEY = 'lv_guest_sync_dismissed'
/** 批量导入后待整理；随书签数据走，已登记进 dataOwner 的 ACCOUNT_SCOPED_KEYS */
export const ORGANIZE_PENDING_KEY = 'lv_organize_pending'
/** 「在网页上直接存」引导的进度。扩展和书签栏按钮都装在浏览器里，所以不随账号走 */
export const WEB_SAVE_GUIDE_KEY = 'lv_web_save_guide'
export const WEB_SAVE_GUIDE_MAX_DAYS = 3
export const BULK_IMPORT_AI_THRESHOLD = 10
/** 访客自建书签满这个数就提醒登录；不足时隔天再来也提醒 */
export const GUEST_SYNC_THRESHOLD = 5

/** 首次安装 / 重置生成的默认示例书签 ID（含官网子书签与双语变体） */
export const SEED_BOOKMARK_IDS = new Set([
  'b1', 'b2', 'b3', 'sb1', 'sb2', 'b4', 'b5', 'b6', 'b8', 'b14',
  'bm_ulink_home', 'bm_ulink_landing', 'bm_ulink_app', 'bm_ulink_edge_ext',
])

export type WorkspacePromptKind = 'guestShareSync' | 'aiOrganizeImport' | 'webSave' | 'guestLocalSync' | 'coldStartImport' | 'keepSaving'

export interface WorkspacePrompt {
  kind: WorkspacePromptKind
  /** aiOrganizeImport：还没分类的书签数 */
  uncatCount?: number
  /** guestLocalSync：只存在本机的书签数；keepSaving：已存数量 */
  localCount?: number
  /** webSave：刚从别的网页存成一次，换成完成提示 */
  done?: boolean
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
  /** 自建书签数，数到 GUEST_SYNC_THRESHOLD 为止（见 countCustomBookmarks） */
  customCount: number
  guestShareSaved: boolean
  /** 导入后待整理的未分类书签数；0 = 没有待整理的导入，或正在整理 */
  organizeCount: number
  /** 该提醒访客登录时的本机书签数；0 = 不提醒（见 guestSyncReminderCount） */
  guestLocalCount: number
  coldImportDismissed: boolean
  /** 触屏设备：扩展和书签栏按钮都用不了 */
  touch: boolean
  webSave: WebSaveGuideStage
  /** 本次打开关掉过 webSave 或 AI 整理：先不接着弹排在后面的提示 */
  webSaveSnoozed: boolean
}

/** first：第一天，排在登录提醒前；later：之后几天，让位于登录提醒；done：刚存成一次；off：不再出现 */
export type WebSaveGuideStage = 'first' | 'later' | 'done' | 'off'

interface WebSaveGuide {
  /** 出现过的日期 */
  days: string[]
  /** 手动关闭 */
  off: boolean
  /** 已装扩展 / 用过书签栏按钮 */
  ready: boolean
  /** 从别的网页成功存过 */
  saved: boolean
}

function readWebSaveGuide(): WebSaveGuide {
  let v: Partial<WebSaveGuide> | null = null
  try { v = JSON.parse(safeGetItem(WEB_SAVE_GUIDE_KEY) || 'null') } catch { /* 坏值按没引导过处理 */ }
  return {
    days: Array.isArray(v?.days) ? v.days.filter((d) => typeof d === 'string') : [],
    off: v?.off === true,
    ready: v?.ready === true,
    saved: v?.saved === true,
  }
}

export const guestShareSavedState = ref(safeGetItem(GUEST_SHARE_SAVED_KEY) === '1')
export const coldImportDismissedState = ref(safeGetItem(COLD_IMPORT_DISMISSED_KEY) === '1')
export const guestSyncDismissedState = ref(safeGetItem(GUEST_SYNC_DISMISSED_KEY) === '1')
export const organizePendingState = ref(safeGetItem(ORGANIZE_PENDING_KEY) === '1')
/** 已点「AI 整理」、助手面板还开着：先收起横幅，关掉面板后仍有剩余才再出现 */
export const organizeRunningState = ref(false)
/** 本次打开先不提醒访客登录：刚关掉 AI 整理提示，紧接着再弹一条太烦 */
export const guestSyncSnoozedState = ref(false)
const webSaveGuideState = ref(readWebSaveGuide())
/** 引导出现过之后才存成的那一次：显示一次完成提示，刷新后不再显示 */
const webSaveJustDone = ref(false)
export const webSaveSnoozedState = ref(false)
/** 本次打开导入了多少书签，只用于引导标题 */
export const lastImportCount = ref(0)
/** 引导横幅正在显示（App.vue 写入）：上手指南卡片据此收起自己的导入按钮，避免两个入口挨在一起 */
export const coldImportBannerVisible = ref(false)

/** 导入步骤弹窗是否打开（ImportGuideModal，由 App.vue 挂载） */
export const importGuideOpen = ref(false)

/** 新手导入入口：先看怎么从浏览器导出，再选文件。设置与命令面板面向已知道流程的人，仍直接选文件 */
export function openImportGuide(): void {
  importGuideOpen.value = true
}

export function pickImportFile(): void {
  const el = document.getElementById('importFile') as HTMLInputElement | null
  if (!el) return
  el.accept = '.json,.html,.htm,.csv'
  el.click()
}

export function syncRetentionFromStorage(): void {
  guestShareSavedState.value = safeGetItem(GUEST_SHARE_SAVED_KEY) === '1'
  coldImportDismissedState.value = safeGetItem(COLD_IMPORT_DISMISSED_KEY) === '1'
  guestSyncDismissedState.value = safeGetItem(GUEST_SYNC_DISMISSED_KEY) === '1'
  organizePendingState.value = safeGetItem(ORGANIZE_PENDING_KEY) === '1'
}

function applyWebSaveGuide(next: WebSaveGuide): void {
  const prev = webSaveGuideState.value
  if (next.saved && !prev.saved && !prev.off && prev.days.length > 0) webSaveJustDone.value = true
  webSaveGuideState.value = next
}

function updateWebSaveGuide(patch: Partial<WebSaveGuide>): void {
  const next = { ...readWebSaveGuide(), ...patch }
  safeSetItem(WEB_SAVE_GUIDE_KEY, JSON.stringify(next))
  applyWebSaveGuide(next)
}

/** 扩展侧边栏和书签栏按钮都在别的页面里存，已打开的主页面靠 storage 事件得知 */
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === WEB_SAVE_GUIDE_KEY) applyWebSaveGuide(readWebSaveGuide())
  })
}

export function webSaveGuideStage(now = new Date()): WebSaveGuideStage {
  if (webSaveJustDone.value) return 'done'
  const { days, off, ready, saved } = webSaveGuideState.value
  const today = now.toDateString()
  if (off || ready || saved || (days.length >= WEB_SAVE_GUIDE_MAX_DAYS && !days.includes(today))) return 'off'
  return !days.length || days[0] === today ? 'first' : 'later'
}

/** 引导显示出来时记下日期，满 3 天不再出现 */
export function markWebSaveGuideShown(now = new Date()): void {
  const { days } = readWebSaveGuide()
  const today = now.toDateString()
  if (!days.includes(today)) updateWebSaveGuide({ days: [...days, today] })
}

/** 扩展侧边栏打开过，或用过书签栏按钮：已经会了，不再引导 */
export function markWebSaveReady(): void {
  if (!readWebSaveGuide().ready) updateWebSaveGuide({ ready: true })
}

/** 从别的网页存成一次 */
export function markWebSaved(): void {
  if (!readWebSaveGuide().saved) updateWebSaveGuide({ saved: true })
}

export function dismissWebSaveGuide(): void {
  webSaveJustDone.value = false
  webSaveSnoozedState.value = true
  updateWebSaveGuide({ off: true })
}

export function markGuestShareSaved(): void {
  safeSetItem(GUEST_SHARE_SAVED_KEY, '1')
  guestShareSavedState.value = true
}

export function clearGuestShareSaved(): void {
  safeRemoveItem(GUEST_SHARE_SAVED_KEY)
  guestShareSavedState.value = false
}

export function markOrganizePending(importedBookmarks: number): void {
  lastImportCount.value = importedBookmarks
  if (importedBookmarks < BULK_IMPORT_AI_THRESHOLD) return
  safeSetItem(ORGANIZE_PENDING_KEY, '1')
  organizePendingState.value = true
}

export function clearOrganizePending(): void {
  safeRemoveItem(ORGANIZE_PENDING_KEY)
  organizePendingState.value = false
}

/** 未分类书签数，口径同 ai/localClustering 的 isUncategorized（它带着分类词表，不能进首屏） */
export function countUncategorized(
  bookmarks: readonly { id: string; categoryId?: string; parentId?: string | null; deletedAt?: number }[],
): number {
  let count = 0
  for (const b of bookmarks) {
    if (!b || b.deletedAt || b.parentId || SEED_BOOKMARK_IDS.has(b.id)) continue
    if (!b.categoryId || b.categoryId === CAT_UNCATEGORIZED) count++
  }
  return count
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

/** 自建书签数；只需区分「没有 / 头几个 / 够多了」，数到 limit 即停，大书签库不用整遍扫 */
export function countCustomBookmarks(
  bookmarks: readonly { id: string; deletedAt?: number }[],
  limit = GUEST_SYNC_THRESHOLD,
): number {
  let count = 0
  for (const b of bookmarks) {
    if (!b || b.deletedAt || SEED_BOOKMARK_IDS.has(b.id)) continue
    if (++count >= limit) break
  }
  return count
}

export function pickWorkspacePrompt(ctx: WorkspacePromptContext): WorkspacePrompt | null {
  if (ctx.shareMode || ctx.extPanelActive || ctx.curSpace !== 'main' || ctx.activeView !== 'bookmarks') {
    return null
  }
  if (!ctx.isLoggedIn && ctx.guestShareSaved) {
    return { kind: 'guestShareSync' }
  }
  if (!ctx.focusedGroupId && ctx.aiEnabled && ctx.organizeCount >= BULK_IMPORT_AI_THRESHOLD) {
    return { kind: 'aiOrganizeImport', uncatCount: ctx.organizeCount }
  }
  const calm = !ctx.focusedGroupId && !ctx.isFiltered && ctx.startupSettled
  if (calm && !ctx.touch && ctx.webSave === 'done') return { kind: 'webSave', done: true }
  if (ctx.webSaveSnoozed) return null
  const canGuideWebSave = calm && !ctx.touch && ctx.customCount > 0
  if (canGuideWebSave && ctx.webSave === 'first') return { kind: 'webSave' }
  if (calm && !ctx.isLoggedIn && ctx.guestLocalCount > 0) {
    return { kind: 'guestLocalSync', localCount: ctx.guestLocalCount }
  }
  if (canGuideWebSave && ctx.webSave === 'later') return { kind: 'webSave' }
  if (
    calm
    && !ctx.coldImportDismissed
    && ctx.customCount < GUEST_SYNC_THRESHOLD
  ) {
    return ctx.customCount > 0
      ? { kind: 'keepSaving', localCount: ctx.customCount }
      : { kind: 'coldStartImport' }
  }
  return null
}

/** 测试辅助：重置本模块内存状态 */
export function __resetRetentionPromptsForTest(): void {
  organizeRunningState.value = false
  guestSyncSnoozedState.value = false
  coldImportBannerVisible.value = false
  importGuideOpen.value = false
  webSaveJustDone.value = false
  webSaveSnoozedState.value = false
  lastImportCount.value = 0
  webSaveGuideState.value = readWebSaveGuide()
  syncRetentionFromStorage()
}
