/**
 * aiSyncBus.ts — AI 对话与个人记忆同步的轻量事件总线与本地同步状态（零 Vue/Pinia 依赖）
 *
 * 职责：
 * 1. 读取设置开关（aiCloudSync，真源 UI_STATE_KEY，默认 true）；
 * 2. 持久化每账号隔离的增量同步游标、待推会话 ID 与软删墓碑（lv_ai_sync_state_v1）；
 * 3. 在纯函数数据层（chatSessions / aiProfile）与编排/组件层（useAiSync / useAiChatSessions /
 *    ChatTopBar / SettingsAiTab）之间传递变更与重载信号，不引入 store/Pinia 循环依赖。
 */
import { safeGetItem, safeRemoveItem, safeSetItem } from '../storageSafe.js'

const UI_STATE_KEY = 'lv_uiState'
export const K_AI_SYNC_STATE = 'lv_ai_sync_state_v1'
const MAX_TOMBSTONES = 100

export interface AiSessionTombstone {
  id: string
  deletedAt: number
}

export interface AiSyncLocalState {
  cursor: number
  dirtySessionIds: string[]
  deletedSessions: AiSessionTombstone[]
  profileDirty: boolean
  maxSessions?: number
  lastSyncedAt?: number
}

const DEFAULT_STATE = (): AiSyncLocalState => ({
  cursor: 0,
  dirtySessionIds: [],
  deletedSessions: [],
  profileDirty: false,
})

export function isAiCloudSyncEnabled(): boolean {
  try {
    const raw = safeGetItem(UI_STATE_KEY)
    if (!raw) return true
    const parsed = JSON.parse(raw) as { aiEnabled?: unknown; aiCloudSync?: unknown } | null
    if (parsed?.aiEnabled === false) return false
    return typeof parsed?.aiCloudSync === 'boolean' ? parsed.aiCloudSync : true
  } catch {
    return true
  }
}

export function readAiSyncState(): AiSyncLocalState {
  try {
    const raw = safeGetItem(K_AI_SYNC_STATE)
    if (!raw) return DEFAULT_STATE()
    const parsed = JSON.parse(raw) as Partial<AiSyncLocalState> | null
    if (!parsed || typeof parsed !== 'object') return DEFAULT_STATE()
    const dirtySessionIds = Array.isArray(parsed.dirtySessionIds)
      ? parsed.dirtySessionIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
    const deletedSessions = Array.isArray(parsed.deletedSessions)
      ? parsed.deletedSessions
          .filter(
            (t): t is AiSessionTombstone =>
              !!t && typeof t === 'object' && typeof t.id === 'string' && typeof t.deletedAt === 'number',
          )
          .slice(0, MAX_TOMBSTONES)
      : []
    return {
      cursor: typeof parsed.cursor === 'number' && parsed.cursor > 0 ? parsed.cursor : 0,
      dirtySessionIds: Array.from(new Set(dirtySessionIds)),
      deletedSessions,
      profileDirty: parsed.profileDirty === true,
      maxSessions: typeof parsed.maxSessions === 'number' && parsed.maxSessions > 0 ? parsed.maxSessions : undefined,
      lastSyncedAt: typeof parsed.lastSyncedAt === 'number' && parsed.lastSyncedAt > 0 ? parsed.lastSyncedAt : undefined,
    }
  } catch {
    return DEFAULT_STATE()
  }
}

export function writeAiSyncState(state: AiSyncLocalState): void {
  const normalized: AiSyncLocalState = {
    cursor: state.cursor > 0 ? state.cursor : 0,
    dirtySessionIds: Array.from(new Set(state.dirtySessionIds)).slice(0, 100),
    deletedSessions: state.deletedSessions
      .slice()
      .sort((a, b) => b.deletedAt - a.deletedAt)
      .slice(0, MAX_TOMBSTONES),
    profileDirty: Boolean(state.profileDirty),
    ...(state.maxSessions ? { maxSessions: state.maxSessions } : {}),
    ...(state.lastSyncedAt ? { lastSyncedAt: state.lastSyncedAt } : {}),
  }
  safeSetItem(K_AI_SYNC_STATE, JSON.stringify(normalized))
}

export function resetAiSyncState(): void {
  safeRemoveItem(K_AI_SYNC_STATE)
}

export function markSessionDirty(sessionId: string): void {
  if (!sessionId) return
  const st = readAiSyncState()
  if (!st.dirtySessionIds.includes(sessionId)) {
    st.dirtySessionIds.push(sessionId)
  }
  st.deletedSessions = st.deletedSessions.filter((t) => t.id !== sessionId)
  writeAiSyncState(st)
}

export function markSessionsDeleted(items: Array<{ id: string; deletedAt?: number }>): void {
  if (!items.length) return
  const st = readAiSyncState()
  const now = Date.now()
  const delIds = new Set(items.map((x) => x.id).filter(Boolean))
  st.dirtySessionIds = st.dirtySessionIds.filter((id) => !delIds.has(id))
  const byId = new Map(st.deletedSessions.map((t) => [t.id, t.deletedAt]))
  for (const item of items) {
    if (!item.id) continue
    const ts = item.deletedAt && item.deletedAt > 0 ? item.deletedAt : now
    const prev = byId.get(item.id) ?? 0
    if (ts >= prev) byId.set(item.id, ts)
  }
  st.deletedSessions = Array.from(byId.entries()).map(([id, deletedAt]) => ({ id, deletedAt }))
  writeAiSyncState(st)
}

export function unmarkSessionDeleted(sessionId: string): void {
  if (!sessionId) return
  const st = readAiSyncState()
  st.deletedSessions = st.deletedSessions.filter((t) => t.id !== sessionId)
  if (!st.dirtySessionIds.includes(sessionId)) {
    st.dirtySessionIds.push(sessionId)
  }
  writeAiSyncState(st)
}

export function markProfileDirty(): void {
  const st = readAiSyncState()
  if (st.profileDirty) return
  st.profileDirty = true
  writeAiSyncState(st)
}

// ── 事件与调度总线 ──
let _syncScheduler: (() => void) | null = null
const _sessionsListeners = new Set<() => void>()
const _profileListeners = new Set<() => void>()

export const AI_SYNC_SCHEDULE_EVENT = 'ulink:ai-sync-schedule'

export function registerAiSyncScheduler(fn: (() => void) | null): void {
  _syncScheduler = fn
}

export function scheduleAiSync(): void {
  try {
    if (_syncScheduler) {
      _syncScheduler()
      return
    }
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent(AI_SYNC_SCHEDULE_EVENT))
    }
  } catch {
    /* ignore */
  }
}

export function onAiSessionsReloaded(fn: () => void): () => void {
  _sessionsListeners.add(fn)
  return () => {
    _sessionsListeners.delete(fn)
  }
}

export function emitAiSessionsReloaded(): void {
  for (const fn of [..._sessionsListeners]) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
}

export function onAiProfileReloaded(fn: () => void): () => void {
  _profileListeners.add(fn)
  return () => {
    _profileListeners.delete(fn)
  }
}

export function emitAiProfileReloaded(): void {
  for (const fn of [..._profileListeners]) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
}
