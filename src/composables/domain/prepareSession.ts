import { useUIStore } from '../../stores/ui.js'
import { useMessagesStore } from '../../stores/messages.js'
import { recordActiveDay } from '../../lib/activeDay.js'
import { useE2E } from './useE2E.js'
import type { useAuth } from './useAuth.js'
import type { useCloudSync } from './useCloudSync.js'

const CHECKED = 'lv_e2e_canary_conflict_checked'

/** 所有登录入口先核对数据归属。返回的守卫供调用方在异步步骤后检查。 */
export async function prepareSession(
  auth: ReturnType<typeof useAuth>,
  sync: ReturnType<typeof useCloudSync>,
  source: 'login' | 'restore',
) {
  const uid = auth.user?.id
  const current = () => !!uid && auth.user?.id === uid
  if (!current() || !(await sync.ensureLocalOwner()) || !current()) return
  void recordActiveDay(uid)
  void useMessagesStore().refresh(uid)
  const e2e = useE2E()
  try {
    if (source === 'login' || !e2e.isE2EEnabled.value) await e2e.checkE2EStatus()
  } catch {
    if (source === 'login') return
  }
  if (!current()) return

  const checkConflict = async () => {
    try {
      if (source === 'restore' && sessionStorage.getItem(CHECKED) === uid) return
      await e2e.ensureCloudCanarySynced()
      if (!current()) return
      const result = await e2e.detectCloudCanaryMismatch()
      if (!current()) return
      if (result.mismatch) {
        const ui = useUIStore()
        ui.modals.e2eCanaryConflict = true
        ui.modals.e2eCanaryConflictUpgraded = result.upgraded
      }
      if (uid) sessionStorage.setItem(CHECKED, uid)
    } catch { /* 临时离线时不阻塞本地数据访问，下一次恢复可重试 */ }
  }
  // 保留交互登录和后台恢复的等待差异。
  if (source === 'login') await checkConflict()
  else void checkConflict()
  return current
}
