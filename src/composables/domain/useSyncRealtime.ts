/**
 * useSyncRealtime — 远端变更「准实时」拉取（CloudBase 20s 轮询）
 * 依赖：通过 onPullChanges 回调与主同步模块解耦
 *
 * CloudBase PG 没有 postgres_changes 推送，这里以定时 pullChanges 代替：
 * 页面可见时每 20s 跑一轮回调，后台停表省流量。切回前台的立即同步由 useCloudSync 的
 * visibilitychange 处理负责，这里只重新计时——两边都拉会让每次切回前台重复请求一遍，
 * 还会绕开熔断、抢走恢复探活。
 * 合并走 syncMergeCore 既有幂等路径（与 pull 共用同一决策）。
 *
 * 2026-11-29（Supabase 退役 P3-c，docs/SUPABASE_RETIREMENT.md）：删除 Supabase Realtime
 * 整套实现——channel 订阅、_handleRealtimeChange 推送事件处理、代际过滤与指数退避重连。
 * 它们只能经由 Supabase channel 触发，生产（CloudBase）里从未执行。
 * 对外接口 subscribeRealtime / unsubscribeRealtime 与 realtimeStatus 语义不变。
 */
import { useSyncStore } from '../../stores/sync.js'
import { _getUserId } from './useSyncHistory.js'
import { withLock } from '../../lib/withLock.js'

/** 轮询句柄与间隔 */
let _pollTimer: ReturnType<typeof setTimeout> | null = null
let _visibilityHandler: (() => void) | null = null
let _lastPullChangesCallback: (() => Promise<boolean>) | null = null
const POLL_INTERVAL_MS = 20_000

export function subscribeRealtime(onPullChanges?: () => Promise<boolean>) {
  const syncStore = useSyncStore()
  const userId = _getUserId()
  if (!userId) return

  if (onPullChanges) {
    _lastPullChangesCallback = onPullChanges
  }
  const effectivePull = onPullChanges || _lastPullChangesCallback

  // 已在轮询：幂等返回。无回调时只置状态不建定时器。
  if (_pollTimer || _visibilityHandler) return
  syncStore.setRealtimeStatus('connected')
  if (!effectivePull) return

  let pending = false
  const startTimer = () => {
    if (_pollTimer) clearTimeout(_pollTimer)
    // 每次可见时随机选取首轮相位；之后大批量或失败时延长至一分钟，不改变用户主动同步。
    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      if (_pollTimer !== timer) return
      _pollTimer = timer = setTimeout(tick, POLL_INTERVAL_MS)
      if (pending || globalThis.navigator?.onLine === false) return
      pending = true
      void withLock('linkvault-sync', async () => {
        if (_pollTimer !== timer || userId !== _getUserId() || globalThis.navigator?.onLine === false) return false
        return effectivePull()
      }).catch(() => false).then(ok => {
        pending = false
        if (ok === false && _pollTimer === timer) {
          clearTimeout(timer)
          _pollTimer = timer = setTimeout(tick, 60_000)
        }
      })
    }
    _pollTimer = timer = setTimeout(tick, POLL_INTERVAL_MS - Math.floor(Math.random() * 5000))
  }
  const stopTimer = () => {
    if (_pollTimer) {
      clearTimeout(_pollTimer)
      _pollTimer = null
    }
  }
  if (typeof document === 'undefined' || !document.hidden) {
    startTimer()
  }
  if (typeof document !== 'undefined') {
    _visibilityHandler = () => {
      if (document.hidden) {
        stopTimer()
      } else {
        startTimer()
      }
    }
    document.addEventListener('visibilitychange', _visibilityHandler)
  }
}

export function unsubscribeRealtime(forgetCallback = false) {
  if (forgetCallback) _lastPullChangesCallback = null
  if (_pollTimer) { clearTimeout(_pollTimer); _pollTimer = null }
  if (_visibilityHandler && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', _visibilityHandler)
    _visibilityHandler = null
  }
  useSyncStore().setRealtimeStatus('disconnected')
}
