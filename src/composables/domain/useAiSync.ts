/**
 * useAiSync.ts — AI 对话主干与个人记忆云端增量同步编排
 *
 * 与主书签同步解耦（独立 Web Lock `linkvault-ai-sync`，动态按需加载不入首屏 chunk）：
 * - 登录态 + aiEnabled + aiCloudSync + isSyncAllowedFor(uid) 全部满足时才触网；
 * - 私密空间会话（space === 'vault'）绝不入参、绝不上云；
 * - 严格先 pull 再合并后 push，支持墓碑传播、套餐分层容量（免费 10 / PRO 50）与个人记忆冲突重合并。
 */
import { ref } from 'vue'
import { dbRpc } from '../../lib/dbApi.js'
import { withLock } from '../../lib/withLock.js'
import { isSyncAllowedFor } from '../../lib/dataOwner.js'
import { useAuthStore } from '../../stores/auth.js'
import { useUIStore } from '../../stores/ui.js'
import {
  isAiCloudSyncEnabled,
  readAiSyncState,
  writeAiSyncState,
  emitAiSessionsReloaded,
  emitAiProfileReloaded,
} from '../../lib/ai/aiSyncBus.js'
import { loadSessions, saveSessions, getCurrentSessionId, setCurrentSessionId } from '../../lib/ai/chatSessions.js'
import {
  loadProfile,
  saveMergedProfile,
  mergeAiProfiles,
  buildProfileSyncPayload,
  type AiProfile,
} from '../../lib/ai/aiProfile.js'
import { mergeAiSessionsForSync, type CloudAiSessionRow } from '../../lib/ai/aiSyncMerge.js'

export const aiSyncStatus = ref<'idle' | 'syncing' | 'error'>('idle')
export const lastAiSyncAt = ref<number>(0)
export const aiCloudLimit = ref<number>(10)

let _syncTimer: ReturnType<typeof setTimeout> | null = null
let _lastPullAt = 0
const SYNC_DEBOUNCE_MS = 2000
const MIN_AUTO_PULL_GAP_MS = 12_000

function canRunAiSync(): { uid: string } | null {
  try {
    const auth = useAuthStore()
    const ui = useUIStore()
    const uid = auth.user?.id
    if (!auth.isLoggedIn || !uid) return null
    if (ui.shareMode) return null
    if (!ui.aiEnabled || !isAiCloudSyncEnabled()) return null
    if (!isSyncAllowedFor(uid)) return null
    return { uid }
  } catch {
    return null
  }
}

/** 等待云端返回期间账号没换：仍是同一人登录，且本机数据仍归该账号 */
function isSameAccount(uid: string): boolean {
  try {
    return useAuthStore().user?.id === uid && isSyncAllowedFor(uid)
  } catch {
    return false
  }
}

interface PullResponse {
  error?: string
  cursor?: number
  maxSessions?: number
  sessions?: CloudAiSessionRow[]
  profile?: Partial<AiProfile> | null
}

interface PushResponse {
  ok?: boolean
  error?: string
  cursor?: number
  maxSessions?: number
  prunedIds?: string[]
  profileConflict?: boolean
}

function stopForAccountChange(): false {
  aiSyncStatus.value = 'idle'
  return false
}

export async function syncAiData(forceFull = false): Promise<boolean> {
  const ctx = canRunAiSync()
  if (!ctx) return false

  const now = Date.now()
  const preState = readAiSyncState()
  const hasPendingLocal =
    preState.dirtySessionIds.length > 0 || preState.deletedSessions.length > 0 || preState.profileDirty
  if (!forceFull && !hasPendingLocal && preState.cursor > 0 && now - _lastPullAt < MIN_AUTO_PULL_GAP_MS) {
    return true
  }

  return withLock('linkvault-ai-sync', async () => {
    const guard = canRunAiSync()
    if (!guard || guard.uid !== ctx.uid) return false

    aiSyncStatus.value = 'syncing'
    try {
      let state = readAiSyncState()
      const since = forceFull ? 0 : state.cursor
      const { data: pullRaw, error: pullErr } = await dbRpc<PullResponse>('ai_sync_pull', { p_since: since })
      if (pullErr || !pullRaw || typeof pullRaw !== 'object' || pullRaw.error) {
        aiSyncStatus.value = 'error'
        return false
      }
      // 异步返回后再次核对账号归属，防切换账号中途落盘串号
      if (canRunAiSync()?.uid !== ctx.uid) return stopForAccountChange()

      _lastPullAt = Date.now()
      const maxSessions = typeof pullRaw.maxSessions === 'number' && pullRaw.maxSessions > 0 ? pullRaw.maxSessions : 10
      aiCloudLimit.value = maxSessions
      const remoteSessions = Array.isArray(pullRaw.sessions) ? pullRaw.sessions : []

      // 拉取期间可能又有新改动（继续提问、删会话）：以此刻的标记为准
      state = readAiSyncState()

      // 1) 合并会话
      const localSessions = loadSessions('main')
      const localHadNonEmpty = localSessions.some((s) => s.turns.length > 0)
      const merged = mergeAiSessionsForSync({
        localSessions,
        remoteRows: remoteSessions,
        syncState: state,
        maxSessions,
        isInitialPull: since === 0,
      })

      if (merged.localChanged) {
        const curId = getCurrentSessionId('main')
        const curSess = curId ? merged.mergedSessions.find((s) => s.id === curId) : undefined
        const firstNonEmpty = merged.mergedSessions.find((s) => s.turns.length > 0)
        // 本机原先没有任何已发言会话、当前停在启动自动创建的空草稿时，首次拉到云端历史后自动切到最新会话并清理多余空壳
        let toSave = merged.mergedSessions
        if (!localHadNonEmpty && firstNonEmpty && (!curSess || curSess.turns.length === 0)) {
          if (curSess && curSess.turns.length === 0) {
            toSave = merged.mergedSessions.filter((s) => s.id !== curSess.id)
          }
          setCurrentSessionId(firstNonEmpty.id)
        } else if (curId && !merged.mergedSessions.some((s) => s.id === curId)) {
          const next = merged.mergedSessions[0]?.id
          if (next) setCurrentSessionId(next)
        }
        saveSessions(toSave, 'main')
        emitAiSessionsReloaded()
      }

      // 2) 合并个人记忆
      const localProfile = loadProfile()
      const profileMerge = mergeAiProfiles(localProfile, pullRaw.profile)
      if (profileMerge.changedLocal) {
        saveMergedProfile(profileMerge.merged)
        emitAiProfileReloaded()
      }

      // 若本次拉取未返回 profile（增量无变化）但本机未脏，无需推送 profile
      const profileShouldPush =
        state.profileDirty || (since === 0 && profileMerge.needsPush)
      const profilePayload = profileShouldPush ? buildProfileSyncPayload(profileMerge.merged) : null

      let nextCursor = Math.max(state.cursor, Number(pullRaw.cursor) || 0)
      let nextDirtyIds = merged.remainingDirtyIds
      let nextTombstones = merged.remainingTombstones
      let nextProfileDirty = profileShouldPush
      let sentProfileAt = loadProfile().updatedAt

      // 推送期间同样会有新改动：收尾写回标记时要把它们并进来，否则那条消息 / 删除就不会再上传
      const before = new Map(merged.mergedSessions.map((s) => [s.id, s]))
      const writeState = (lastSyncedAt: number) => {
        const cur = readAiSyncState()
        const live = loadSessions('main')
        const edited = live.filter((s) => {
          const b = before.get(s.id)
          return cur.dirtySessionIds.includes(s.id) && (!b || s.updatedAt !== b.updatedAt
            || s.titleUpdatedAt !== b.titleUpdatedAt || s.turns.length !== b.turns.length)
        }).map((s) => s.id)
        const deleted = cur.deletedSessions.filter((t) => !state.deletedSessions.some((x) => x.id === t.id && x.deletedAt >= t.deletedAt))
        const gone = new Set(deleted.map((t) => t.id))
        writeAiSyncState({
          cursor: nextCursor,
          dirtySessionIds: [...nextDirtyIds.filter((id) => !gone.has(id)), ...edited],
          deletedSessions: [...nextTombstones.filter((t) => !gone.has(t.id) && !edited.includes(t.id)), ...deleted],
          profileDirty: nextProfileDirty || (cur.profileDirty && loadProfile().updatedAt !== sentProfileAt),
          maxSessions: aiCloudLimit.value,
          lastSyncedAt,
        })
      }

      // 3) 推送本地增量与墓碑
      if (merged.sessionsToPush.length > 0 || profilePayload) {
        const { data: pushRaw, error: pushErr } = await dbRpc<PushResponse>('ai_sync_push', {
          p_sessions: merged.sessionsToPush,
          p_profile: profilePayload,
        })
        // 换号后本机的游标、脏标记与个人记忆都是新账号的，不能再写；原账号的待推标记留在它的分仓里，下次重推
        if (!isSameAccount(ctx.uid)) return stopForAccountChange()
        if (pushErr || !pushRaw || pushRaw.error || !pushRaw.ok) {
          // 保留未推成功的脏标记，cursor 只推进到已安全合入的 pull 游标
          writeState(Date.now())
          aiSyncStatus.value = 'error'
          return false
        }

        const pushedIds = new Set(merged.sessionsToPush.map((s) => s.id))
        const pruned = new Set(Array.isArray(pushRaw.prunedIds) ? pushRaw.prunedIds : [])
        nextDirtyIds = nextDirtyIds.filter((id) => !pushedIds.has(id) && !pruned.has(id))
        nextTombstones = nextTombstones.filter((t) => !pushedIds.has(t.id))
        nextCursor = Math.max(nextCursor, Number(pushRaw.cursor) || 0)
        if (typeof pushRaw.maxSessions === 'number' && pushRaw.maxSessions > 0) {
          aiCloudLimit.value = pushRaw.maxSessions
        }

        // 若个人记忆与另一端并发更新撞车：拉取最新远端并重合并推回一次
        if (pushRaw.profileConflict && profilePayload) {
          const { data: conflictPull } = await dbRpc<PullResponse>('ai_sync_pull', { p_since: 0 })
          if (!isSameAccount(ctx.uid)) return stopForAccountChange()
          if (conflictPull && !conflictPull.error && conflictPull.profile) {
            const reMerged = mergeAiProfiles(loadProfile(), conflictPull.profile)
            if (reMerged.changedLocal) {
              saveMergedProfile(reMerged.merged)
              emitAiProfileReloaded()
            }
            const retryPayload = buildProfileSyncPayload(reMerged.merged)
            sentProfileAt = loadProfile().updatedAt
            const { data: retryPush } = await dbRpc<PushResponse>('ai_sync_push', {
              p_sessions: [],
              p_profile: retryPayload,
            })
            if (!isSameAccount(ctx.uid)) return stopForAccountChange()
            if (retryPush?.ok && !retryPush.profileConflict) {
              nextProfileDirty = false
              nextCursor = Math.max(nextCursor, Number(retryPush.cursor) || 0)
            }
          }
        } else if (profilePayload) {
          nextProfileDirty = false
        }
      }

      const syncedAt = Date.now()
      writeState(syncedAt)
      lastAiSyncAt.value = syncedAt
      aiSyncStatus.value = 'idle'
      return true
    } catch {
      aiSyncStatus.value = 'error'
      return false
    }
  })
}

export function scheduleAiSync(): void {
  if (!canRunAiSync()) return
  if (_syncTimer) clearTimeout(_syncTimer)
  _syncTimer = setTimeout(() => {
    _syncTimer = null
    void syncAiData(false)
  }, SYNC_DEBOUNCE_MS)
}

export async function wipeCloudAiData(scope: 'all' | 'sessions' | 'profile' = 'all'): Promise<boolean> {
  const ctx = canRunAiSync()
  // 允许用户在关闭 aiCloudSync 开关后仍可手动清空云端备份，只需登录态与归属校验
  let uid = ctx?.uid
  if (!uid) {
    try {
      const auth = useAuthStore()
      if (auth.isLoggedIn && auth.user?.id && isSyncAllowedFor(auth.user.id)) uid = auth.user.id
    } catch {
      return false
    }
  }
  if (!uid) return false
  const owner = uid

  return withLock('linkvault-ai-sync', async () => {
    try {
      // 排队等锁期间换了账号：不能把新账号的云端记录清掉
      if (!isSameAccount(owner)) return false
      const { data, error } = await dbRpc<{ ok?: boolean }>('ai_sync_wipe', { p_scope: scope })
      if (error || !data?.ok) return false
      if (!isSameAccount(owner)) return false
      const st = readAiSyncState()
      writeAiSyncState({
        ...st,
        cursor: 0,
        dirtySessionIds: scope === 'profile' ? st.dirtySessionIds : [],
        deletedSessions: scope === 'profile' ? st.deletedSessions : [],
        profileDirty: scope === 'sessions' ? st.profileDirty : false,
      })
      return true
    } catch {
      return false
    }
  })
}
