import { describe, it, expect, beforeEach } from 'vitest'
import {
  __resetRetentionPromptsForTest,
  BULK_IMPORT_AI_THRESHOLD,
  clearGuestShareSaved,
  clearOrganizePending,
  COLD_IMPORT_DISMISSED_KEY,
  countCustomBookmarks,
  countUncategorized,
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
  markOrganizePending,
  pickWorkspacePrompt,
  ORGANIZE_PENDING_KEY,
  organizePendingState,
  syncRetentionFromStorage,
  type WorkspacePromptContext,
  SEED_BOOKMARK_IDS,
} from '../../lib/retentionPrompts.js'
import { isUncategorized } from '../../lib/ai/localClustering.js'
import { parseInboxIntent } from '../../lib/ai/siteIntents.js'
import { setLocale, t } from '../../i18n/index.js'
import type { Bookmark } from '../../types.js'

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
    customCount: 0,
    guestShareSaved: false,
    organizeCount: 0,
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
      organizeCount: 20,
    }))).toEqual({ kind: 'guestShareSync' })

    expect(pickWorkspacePrompt(baseCtx({
      isLoggedIn: true,
      guestShareSaved: true,
      organizeCount: 15,
    }))).toEqual({ kind: 'aiOrganizeImport', uncatCount: 15 })

    expect(pickWorkspacePrompt(baseCtx({
      isLoggedIn: true,
      startupSettled: true,
      customCount: 0,
    }))).toEqual({ kind: 'coldStartImport' })
  })

  it('aiOrganizeImport 受 focusedGroupId / aiEnabled / 阈值约束', () => {
    expect(pickWorkspacePrompt(baseCtx({
      organizeCount: BULK_IMPORT_AI_THRESHOLD - 1,
      customCount: 5,
    }))).toBeNull()
    expect(pickWorkspacePrompt(baseCtx({
      organizeCount: BULK_IMPORT_AI_THRESHOLD,
      aiEnabled: false,
      customCount: 5,
    }))).toBeNull()
    expect(pickWorkspacePrompt(baseCtx({
      organizeCount: BULK_IMPORT_AI_THRESHOLD,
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
    const due = { guestLocalCount: 6, customCount: 5 }
    expect(pickWorkspacePrompt(baseCtx(due))).toEqual({ kind: 'guestLocalSync', localCount: 6 })
    expect(pickWorkspacePrompt(baseCtx({ ...due, guestShareSaved: true }))).toEqual({ kind: 'guestShareSync' })
    expect(pickWorkspacePrompt(baseCtx({ ...due, organizeCount: 12 }))?.kind).toBe('aiOrganizeImport')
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

  it('keepSaving：存了头 1–4 个时接着引导，满 5 个、关过引导或该提醒登录时不显示', () => {
    expect(pickWorkspacePrompt(baseCtx({ customCount: 1 }))).toEqual({ kind: 'keepSaving', localCount: 1 })
    expect(pickWorkspacePrompt(baseCtx({ customCount: 4, isLoggedIn: true }))).toEqual({ kind: 'keepSaving', localCount: 4 })
    expect(pickWorkspacePrompt(baseCtx({ customCount: 5 }))).toBeNull()
    expect(pickWorkspacePrompt(baseCtx({ customCount: 1, coldImportDismissed: true }))).toBeNull()
    expect(pickWorkspacePrompt(baseCtx({ customCount: 2, guestLocalCount: 2 }))?.kind).toBe('guestLocalSync')
  })

  it('countCustomBookmarks：示例与软删不计，数到上限即停', () => {
    const own = Array.from({ length: 9 }, (_, i) => ({ id: `u${i}` }))
    expect(countCustomBookmarks([{ id: 'b1' }, { id: 'x', deletedAt: 1 }, ...own.slice(0, 2)])).toBe(2)
    expect(countCustomBookmarks(own)).toBe(5)
  })

  it('countUncategorized 与 AI 整理的「未分类」口径一致', () => {
    const base = { title: 't', url: 'https://a.example' }
    const list = [
      { ...base, id: 'u1' },
      { ...base, id: 'u2', categoryId: 'uncategorized' },
      { ...base, id: 'u3', categoryId: 'c1' },
      { ...base, id: 'u4', parentId: 'u1' },
      { ...base, id: 'u5', deletedAt: 1 },
      ...[...SEED_BOOKMARK_IDS].filter((id) => id.startsWith('bm_ulink')).map((id) => ({ ...base, id })),
    ] as Bookmark[]
    expect(countUncategorized(list)).toBe(2)
    expect(list.filter((b) => isUncategorized(b)).length).toBe(2)
  })

  it('横幅发给助手的话命中「整理未分类」指令（中英文），否则只会得到普通聊天回复', () => {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      setLocale(locale)
      expect(parseInboxIntent(t('retention.aiOrganizePrompt'))).toBe(true)
    }
    setLocale('zh-CN')
  })

  it('coldStartImport 等待首次同步落定，防止老用户登录瞬间闪烁', () => {
    expect(pickWorkspacePrompt(baseCtx({
      isLoggedIn: true,
      startupSettled: false,
      customCount: 0,
    }))).toBeNull()

    expect(pickWorkspacePrompt(baseCtx({
      isLoggedIn: true,
      startupSettled: true,
      isFiltered: true,
      customCount: 0,
    }))).toBeNull()

    expect(pickWorkspacePrompt(baseCtx({
      isLoggedIn: true,
      startupSettled: true,
      customCount: 5,
    }))).toBeNull()
  })

  it('状态持久化与重置助手按预期更新 localStorage 与 ref', () => {
    markGuestShareSaved()
    expect(localStorage.getItem(GUEST_SHARE_SAVED_KEY)).toBe('1')
    expect(guestShareSavedState.value).toBe(true)

    clearGuestShareSaved()
    expect(localStorage.getItem(GUEST_SHARE_SAVED_KEY)).toBeNull()
    expect(guestShareSavedState.value).toBe(false)

    markOrganizePending(5)
    expect(organizePendingState.value).toBe(false)
    markOrganizePending(12)
    organizePendingState.value = false
    syncRetentionFromStorage() // 相当于刷新页面：标记仍在
    expect(organizePendingState.value).toBe(true)
    clearOrganizePending()
    expect(organizePendingState.value).toBe(false)
    expect(localStorage.getItem(ORGANIZE_PENDING_KEY)).toBeNull()

    dismissColdImportPrompt()
    expect(localStorage.getItem(COLD_IMPORT_DISMISSED_KEY)).toBe('1')
    expect(coldImportDismissedState.value).toBe(true)
  })
})
