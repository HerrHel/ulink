/**
 * deviceGuard.ts — 发现本机已被其他设备退出（启动、切回窗口、恢复联网时核对，至少隔 1 分钟）
 *
 * 被退出的设备手里的令牌最长还能用约 2 小时，不主动核对就会继续显示和同步。
 * 「不在设备列表里」不足以下结论（设备编号可能重新生成、接口可能变）：没有清除标记时再用续期确认一次，
 * 续期被明确拒绝才退出登录。任何一步查不到都不动作。
 */
import { watch } from 'vue'
import { useAuthStore } from '../stores/auth.js'
import { useUIStore } from '../stores/ui.js'
import { getAuthDriver } from './authDriver.js'
import { isTransientAuthError } from './cbCredentials.js'
import { getDataOwner, isAccountOwner } from './dataOwner.js'
import { cancelWipe, getThisDeviceId, getWipeAge, listDevices } from './deviceSessions.js'

const MIN_GAP_MS = 60_000
/** 标记比这更新时，可能是对方刚写完标记、还没来得及退出本机：不能当成「重新登录过」取消 */
const WIPE_SETTLE_S = 300

let _lastAt = 0
let _running = false
/** 已确认没有待处理的标记、登录有效的账号：本页不再重复查 */
let _clearFor = ''
let _aliveFor = ''

export async function checkThisDevice(): Promise<void> {
  if (_running || navigator.onLine === false || useUIStore().shareMode) return
  _running = true
  try {
    const auth = useAuthStore()
    const uid = auth.user?.id
    const owner = getDataOwner()
    if (!uid) {
      // 登录态还没查清（登录组件没下载到）时不动作；退出登录后本机数据仍归原账号，照样要看有没有清除标记
      if (auth.loading || auth.sdkUnavailable || !isAccountOwner(owner)) return
      if (await getWipeAge(owner, await getThisDeviceId()) === null) return
      if (useAuthStore().user || getDataOwner() !== owner) return
      await (await import('./deviceLeave.js')).leaveDevice(owner)
      return
    }
    const me = await getThisDeviceId()
    const devices = await listDevices()
    const listed = devices.some((d) => d.id === me)
    if (listed) {
      if (_clearFor === uid) return
      const age = await getWipeAge(uid, me)
      if (auth.user?.id !== uid) return
      // 被退出后又重新登录了本账号：旧标记作废
      if (age !== null && age < WIPE_SETTLE_S) return
      if (age !== null) await cancelWipe([me])
      _clearFor = uid
      return
    }
    // 标记查不到（数据库还没升级、网络抖动）时只按普通退出核对
    const age = await getWipeAge(uid, me).catch(() => null)
    if (auth.user?.id !== uid) return
    if (age !== null) {
      await (await import('./deviceLeave.js')).leaveDevice(uid)
      return
    }
    // 登录着却一台设备都没有，是接口异常，不是被退出；此时也不去续期，免得把好好的登录态弄丢
    if (!devices.length || _aliveFor === uid) return
    const { session, error } = await getAuthDriver().refreshSession()
    if (session) { _aliveFor = uid; return }
    if (!error || isTransientAuthError(error)) return
    // SDK 会把各种续期错误换成笼统的错误码，但只有服务端明确回 invalid_grant 时才清掉本机凭证：以此为准
    const local = await getAuthDriver().getSession()
    if (local.session || local.error) return
    if (auth.user && auth.user.id !== uid) return
    await (await import('./deviceLeave.js')).kickedOut()
  } catch {
    /* 接口不可用：不影响登录与同步，下次再查 */
  } finally {
    _running = false
  }
}

/** 开始守着；返回停止函数 */
export function startDeviceGuard(): () => void {
  // 刚登录就核对，不受间隔限制：上次被退出时留下的清除标记要尽早取消，
  // 否则这次正常退出登录后，会被当成「要求清除」再清一次
  const stopWatch = watch(() => useAuthStore().user?.id, (uid, old) => {
    if (!uid || uid === old) return
    _lastAt = Date.now()
    void checkThisDevice()
  })
  const onWake = () => {
    if (document.visibilityState === 'hidden' || Date.now() - _lastAt < MIN_GAP_MS) return
    _lastAt = Date.now()
    void checkThisDevice()
  }
  onWake()
  window.addEventListener('focus', onWake)
  window.addEventListener('online', onWake)
  document.addEventListener('visibilitychange', onWake)
  return () => {
    stopWatch()
    window.removeEventListener('focus', onWake)
    window.removeEventListener('online', onWake)
    document.removeEventListener('visibilitychange', onWake)
  }
}

export function __resetDeviceGuardForTest(): void {
  _lastAt = 0
  _running = false
  _clearFor = _aliveFor = ''
}
