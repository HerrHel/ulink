import { describe, it, expect, beforeEach } from 'vitest'
import {
  __resetRetentionPromptsForTest,
  BULK_IMPORT_AI_THRESHOLD,
  clearGuestShareSaved,
  clearRecentImportPrompt,
  COLD_IMPORT_DISMISSED_KEY,
  coldImportDismissedState,
  dismissColdImportPrompt,
  dismissGuestSyncPrompt,
  GUEST_SHARE_SAVED_KEY,
  GUEST_SYNC_DISMISSED_KEY,
  guestShareSavedState,
  guestSyncDismissedState,
  guestSyncReminderCount,
  hasCustomBookmarks,
  markGuestShareSaved,
  markRecentImportPrompt,
  pickWorkspacePrompt,
  recentImportCountState,
  type WorkspacePromptContext,
} from '../../lib/retentionPrompts.js'

function baseCtx(overrides: Partial<WorkspacePromptContext> = {}): WorkspacePromptContext {
  return {
    shareMode: false,
    extPanelActive: false,
    curSpace: 'main',
    activeView: 'bookmarks',
    focusedGroupId: null,
    isFiltered: false,
    isLoggedIn: false,
    startupSettled: true,
    aiEnabled: true,
    hasCustomBookmarks: false,
    guestShareSaved: false,
    recentImportCount: 0,
    guestLocalCount: 0,
    coldImportDismissed: false,
    ...overrides,
  }
}

describe('retentionPrompts', () => {
  beforeEach(() => {
    localStorage.clear()
    __resetRetentionPromptsForTest()
  })

  it('hasCustomBookmarks 忽略默认示例与软删项，识别用户自建书签', () => {
    expect(hasCustomBookmarks([
      { id: 'b1' },
      { id: 'bm_ulink_home' },
      { id: 'user_deleted', deletedAt: 12345 },
    ])).toBe(false)

    expect(hasCustomBookmarks([
      { id: 'b1' },
      { id: 'bm_custom_1' },
    ])).toBe(true)
  })

  it('分享态 / 扩展侧栏 / 私密空间 / AI 视图下不显示任何提示', () => {
    const active = { isLoggedIn: false, guestShareSaved: true }
    expect(pickWorkspacePrompt(baseCtx({ ...active, shareMode: true }))).toBeNull()
    expect(pickWorkspacePrompt(baseCtx({ ...active, extPanelActive: true }))).toBeNull()
    expect(pickWorkspacePrompt(baseCtx({ ...active, curSpace: 'vault' }))).toBeNull()
    expect(pickWorkspacePrompt(baseCtx({ ...active, activeView: 'ai' }))).toBeNull()
  })

  it('严格互斥与优先级：guestShareSync > aiOrganizeImport > coldStartImport', () => {
    expect(pickWorkspacePrompt(baseCtx({
      isLoggedIn: false,
      guestShareSaved: true,
      focusedGroupId: 'g-forked',
      recentImportCount: 20,
    }))).toEqual({ kind: 'guestShareSync' })

    expect(pickWorkspacePrompt(baseCtx({
      isLoggedIn: true,
      guestShareSaved: true,
      recentImportCount: 15,
    }))).toEqual({ kind: 'aiOrganizeImport', importCount: 15 })

    expect(pickWorkspacePrompt(baseCtx({
      isLoggedIn: true,
      startupSettled: true,
      hasCustomBookmarks: false,
    }))).toEqual({ kind: 'coldStartImport' })
  })

  it('aiOrganizeImport 受 focusedGroupId / aiEnabled / 阈值约束', () => {
    expect(pickWorkspacePrompt(baseCtx({
      recentImportCount: BULK_IMPORT_AI_THRESHOLD - 1,
      hasCustomBookmarks: true,
    }))).toBeNull()
    expect(pickWorkspacePrompt(baseCtx({
      recentImportCount: BULK_IMPORT_AI_THRESHOLD,
      aiEnabled: false,
      hasCustomBookmarks: true,
    }))).toBeNull()
    expect(pickWorkspacePrompt(baseCtx({
      recentImportCount: BULK_IMPORT_AI_THRESHOLD,
      focusedGroupId: 'g1',
    }))).toBeNull()
  })

  it('guestSyncReminderCount：满 5 个当天就提醒，不足则隔天再来才提醒；示例与软删不计', () => {
    const now = new Date(2026, 11, 24, 9).getTime()
    const today = new Date(2026, 11, 24, 0, 5).getTime()
    const lastNight = new Date(2026, 11, 23, 23, 55).getTime()
    const make = (n: number, createdAt: number) => Array.from({ length: n }, (_, i) => ({ id: `u${i}`, createdAt }))
    const noise = [{ id: 'b1', createdAt: lastNight }, { id: 'gone', createdAt: lastNight, deletedAt: 1 }]

    expect(guestSyncReminderCount(noise, now)).toBe(0)
    expect(guestSyncReminderCount([...noise, ...make(4, today)], now)).toBe(0)
    expect(guestSyncReminderCount([...noise, ...make(5, today)], now)).toBe(5)
    expect(guestSyncReminderCount([...noise, ...make(1, lastNight)], now)).toBe(1)
  })

  it('guestLocalSync：仅未登录时显示，让位于分享与 AI 整理提示，筛选 / 专注笔记 / 登录态未定时不显示', () => {
    const due = { guestLocalCount: 6, hasCustomBookmarks: true }
    expect(pickWorkspacePrompt(baseCtx(due))).toEqual({ kind: 'guestLocalSync', localCount: 6 })
    expect(pickWorkspacePrompt(baseCtx({ ...due, guestShareSaved: true }))).toEqual({ kind: 'guestShareSync' })
    expect(pickWorkspacePrompt(baseCtx({ ...due, recentImportCount: 12 }))?.kind).toBe('aiOrganizeImport')
    for (const o of [{ isLoggedIn: true }, { isFiltered: true }, { focusedGroupId: 'g1' }, { startupSettled: false }]) {
      expect(pickWorkspacePrompt(baseCtx({ ...due, ...o }))).toBeNull()
    }
    dismissGuestSyncPrompt()
    expect(localStorage.getItem(GUEST_SYNC_DISMISSED_KEY)).toBe('1')
    expect(guestSyncDismissedState.value).toBe(true)
  })

  it('coldStartImport 对未登录访客同样显示，关闭后不再出现', () => {
    expect(pickWorkspacePrompt(baseCtx({ isLoggedIn: false }))).toEqual({ kind: 'coldStartImport' })
    expect(pickWorkspacePrompt(baseCtx({ isLoggedIn: false, coldImportDismissed: true }))).toBeNull()
    expect(pickWorkspacePrompt(baseCtx({ isLoggedIn: false, startupSettled: false }))).toBeNull()
  })

  it('coldStartImport 等待首次同步落定，防止老用户登录瞬间闪烁', () => {
    expect(pickWorkspacePrompt(baseCtx({
      isLoggedIn: true,
      startupSettled: false,
      hasCustomBookmarks: false,
    }))).toBeNull()

    expect(pickWorkspacePrompt(baseCtx({
      isLoggedIn: true,
      startupSettled: true,
      isFiltered: true,
      hasCustomBookmarks: false,
    }))).toBeNull()

    expect(pickWorkspacePrompt(baseCtx({
      isLoggedIn: true,
      startupSettled: true,
      hasCustomBookmarks: true,
    }))).toBeNull()
  })

  it('状态持久化与重置助手按预期更新 localStorage 与 ref', () => {
    markGuestShareSaved()
    expect(localStorage.getItem(GUEST_SHARE_SAVED_KEY)).toBe('1')
    expect(guestShareSavedState.value).toBe(true)

    clearGuestShareSaved()
    expect(localStorage.getItem(GUEST_SHARE_SAVED_KEY)).toBeNull()
    expect(guestShareSavedState.value).toBe(false)

    markRecentImportPrompt(5)
    expect(recentImportCountState.value).toBe(0)
    markRecentImportPrompt(12)
    expect(recentImportCountState.value).toBe(12)
    clearRecentImportPrompt()
    expect(recentImportCountState.value).toBe(0)

    dismissColdImportPrompt()
    expect(localStorage.getItem(COLD_IMPORT_DISMISSED_KEY)).toBe('1')
    expect(coldImportDismissedState.value).toBe(true)
  })
})
