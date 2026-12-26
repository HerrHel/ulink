/**
 * e2e.ts — E2E 加密状态 Store
 *
 * 职责：
 * - 是否启用/解锁
 * - AES-256-GCM 密钥缓存（Web Crypto API CryptoKey）
 * - 自动锁定定时器（超时 + 后台可见性）
 */
import { ref, shallowRef, readonly } from 'vue'
import { defineStore } from 'pinia'
import { createAutoLock } from '../lib/autoLock.js'

export const useE2EStore = defineStore('e2e', () => {
  const isE2EEnabled = ref(false)
  const isUnlocked = ref(false)
  /** 是否已录入本机指纹凭据（持久态，与解锁态解耦，lock 不清零） */
  const isBiometricEnrolled = ref(false)
  /**
   * 按需解锁：非空数组时表示有操作正在等待解锁完成。
   * B-2 修复：旧实现是单值 ref，第二次 saveBm 撞解锁窗口时覆盖第一次的 resolve，
   * 导致第一次 Promise 永挂、saveBm 永卡。改为数组，允许多个等待者同时被通知。
   * 每个 resolve(true) → 解锁成功继续；resolve(false) → 用户取消。
   */
  const pendingUnlock = ref<((ok: boolean) => void)[]>([])
  /** 缓存的 AES-256-GCM 密钥 — 仅在 isUnlocked=true 时有效 */
  const cryptoKey = shallowRef<CryptoKey | null>(null)

  /**
   * canaryData 云端写失败标记：changeMasterPassword 步骤 9 写 user_security 失败时置 true。
   * 语义：本地 canary 已成功（先写本地），本机用新主密码正常 unlock 无碍；但云端仍是旧
   * canary → 其他设备凭旧主密码能验通旧 canary，却用旧 key 解本设备已 push 的新 key 密文，
   * 全部失败 → 对其他设备业务数据永久不可读。置此标记由 UI 给强提示，引导用户在其他设备
   * 用 Recovery Key 走 resetWithRecoveryKey（清空重建为空库），把「永久丢失卡死」降级为
   * 「需在新主密码下重置」。下次 _saveCanaryData 成功时清零。
   */
  const cloudCanaryStale = ref(false)

  const LOCK_TIMEOUT = 15 * 60 * 1000 // 15 分钟无操作自动锁定
  const PRE_LOCK_DELAY = 60 * 1000 // 页面后台后 60s 锁定

  const _auto = createAutoLock({ idleMs: LOCK_TIMEOUT, hiddenMs: PRE_LOCK_DELAY, isUnlocked: () => isUnlocked.value, lock })

  function setEnabled(v: boolean) { isE2EEnabled.value = v }
  function setUnlocked(v: boolean) { isUnlocked.value = v }
  function setBiometricEnrolled(v: boolean) { isBiometricEnrolled.value = v }

  function setKey(key: CryptoKey | null) { cryptoKey.value = key }

  function setCloudCanaryStale(v: boolean) { cloudCanaryStale.value = v }

  /** 重新开始无操作倒计时（每次解锁/操作后调用） */
  const resetLockTimer = _auto.touch
  /** 页面隐藏过久、休眠唤醒后自动锁定 */
  const initVisibilityLock = _auto.watch
  const destroyVisibilityLock = _auto.unwatch

  /** 锁定：清除密钥 + 停止所有定时器 + 通知清空等待解锁队列 */
  function lock() {
    cryptoKey.value = null
    isUnlocked.value = false
    _auto.stop()
    if (pendingUnlock.value.length > 0) {
      const pending = pendingUnlock.value.splice(0)
      for (const resolve of pending) {
        try { resolve(false) } catch { /* ignore */ }
      }
    }
  }

  /** 清空所有定时器（用于组件卸载等清理场景） */
  function cleanup() {
    _auto.unwatch()
    _auto.stop()
  }

  return {
    isE2EEnabled, isUnlocked, isBiometricEnrolled: readonly(isBiometricEnrolled), cryptoKey: readonly(cryptoKey), cloudCanaryStale: readonly(cloudCanaryStale), pendingUnlock,
    setEnabled, setUnlocked, setBiometricEnrolled, setKey, setCloudCanaryStale, resetLockTimer,
    initVisibilityLock, destroyVisibilityLock,
    lock, cleanup,
  }
})
