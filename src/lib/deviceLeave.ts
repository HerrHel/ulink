/**
 * deviceLeave.ts — 让本机离开账号：退出登录，并清除（或锁住）该账号留在本机的数据
 *
 * 两个入口：被其他设备退出且要求清除（deviceGuard.ts）、在本机选「退出并清除」。
 * 云端已有的才删；还有没上传的内容（未同步的修改、私密空间、没同步的 AI 对话）就整体收进该账号的分仓，
 * 页面上看不到，重新登录该账号会搬回来（lib/dataOwner.ts）。分仓没有额外加密。
 */
import { useAuthStore } from '../stores/auth.js'
import { flushSaveAppData } from '../stores/app.js'
import { t } from '../i18n/index.js'
import { idbRead } from '../stores/storage.js'
import { toast } from './toast.js'
import { withLock } from './withLock.js'
import { safeJsonParse } from './storageSafe.js'
import { isAiCloudSyncEnabled } from './ai/aiSyncBus.js'
import { dropStash, getDataOwner, lockAccountData, readAccountData, readStash, requestReload, type StashPayload } from './dataOwner.js'

/** 整页重载后要给的提示 */
export const K_LEFT_NOTICE = 'ulink_device_left'
type Left = 'wiped' | 'locked'

const filled = (v: unknown): boolean => Array.isArray(v) ? v.length > 0 : !!v && typeof v === 'object' && Object.keys(v).length > 0

/** 有没有云端可能没有的内容。拿不准的一律算有：宁可锁住，不能误删 */
export function hasUnsynced(d: StashPayload, aiSyncOn = isAiCloudSyncEnabled()): boolean {
  const ls = (k: string) => safeJsonParse<unknown>(d.ls[k] ?? null, null)
  if (d.ops.length || d.vault) return true
  if (d.ls['lv_sync_baseline'] !== d.owner || d.ls['lv_unsaved_v1']) return true
  // 存着但读不懂的，也算有
  if (['lv_sync_dirty_v1', 'lv_ai_sessions_v1', 'lv_sync_dead_upserts', 'lv_sync_dead_deletes'].some((k) => d.ls[k] && ls(k) === null)) return true
  const marks = (ls('lv_sync_dirty_v1') ?? {}) as Record<string, unknown>
  if (['dirty', 'added', 'deleted', 'fields'].some((k) => filled(marks[k]))) return true
  if (filled(ls('lv_sync_dead_upserts')) || filled(ls('lv_sync_dead_deletes'))) return true
  if (d.ls['lv_ai_vault_sessions_v1']) return true
  const chats = ls('lv_ai_sessions_v1')
  const ai = (ls('lv_ai_sync_state_v1') ?? {}) as Record<string, unknown>
  if (filled(ai.dirtySessionIds) || ai.profileDirty === true) return true
  if (filled(chats)) {
    // 云端按套餐只留最近若干个对话，多出来的只在本机
    const max = typeof ai.maxSessions === 'number' ? ai.maxSessions : 10
    if (!aiSyncOn || !Array.isArray(chats) || chats.length > max) return true
  }
  return !aiSyncOn && !!d.ls['lv_ai_profile']
}

/** 退出登录并处理该账号在本机的数据；成功后整页重载。返回 null 表示没处理成，数据原样保留 */
export async function leaveDevice(uid: string): Promise<Left | null> {
  const auth = useAuthStore()
  // 还没落盘的编辑先写完，才能判断有没有没上传的内容；写不进去就按「没处理成」
  const saved = getDataOwner() !== uid || await flushSaveAppData().catch(() => false)
  if (auth.user?.id === uid) await auth.signOut({ keepLocal: true })
  let left: Left | null = null
  try {
    if (saved) {
      left = await withLock('linkvault-sync', async (): Promise<Left | null> => {
        // 等锁期间重新登录或换了账号
        if (auth.user) return null
        const data = await readAccountData(uid)
        if (!data) return 'wiped'
        const live = getDataOwner() === uid
        if (hasUnsynced(data)) return !live || await lockAccountData(uid) ? 'locked' : null
        if (live) await (await import('../composables/domain/useAccountDeletion.js')).wipeLocalAccount(uid)
        await dropStash(uid)
        // 清空函数自己会吞掉数据库报错，读回来确认真的没了，不能只凭没抛错就说「已清除」
        return await idbRead('linkvault_v2') && live || await readStash(uid) ? null : 'wiped'
      })
    }
  } catch (e) {
    console.warn('[device] 处理本机数据失败，原样保留:', e)
  }
  if (!left) {
    toast(t('settings.deviceLeaveFailed'), false)
    return null
  }
  try { sessionStorage.setItem(K_LEFT_NOTICE, left) } catch { /* 只影响提示 */ }
  requestReload()
  return left
}

/** 被其他设备退出、没有要求清除：只退出登录，本机数据留着 */
export async function kickedOut(): Promise<void> {
  await useAuthStore().signOut({ keepLocal: true })
  toast(t('settings.deviceKicked'), false)
}

/** 重载后说明刚才发生了什么 */
export function showLeftNotice(): void {
  let left: string | null = null
  try {
    left = sessionStorage.getItem(K_LEFT_NOTICE)
    sessionStorage.removeItem(K_LEFT_NOTICE)
  } catch { /* ignore */ }
  if (left) toast(t(left === 'locked' ? 'settings.deviceLocked' : 'settings.deviceWiped'))
}
