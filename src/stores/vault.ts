/**
 * vault.ts — 保险柜（私密空间）独立加密状态 Store
 *
 * 与 e2e.ts 同构但解耦——保险柜有独立主密码、独立派生密钥、独立自动锁定。
 * 即便全局 E2E 被攻破，保险柜仍独立安全。
 *
 * 职责：
 * - 保险柜是否启用/解锁
 * - 独立 AES-256-GCM 密钥缓存（CryptoKey）
 * - 进私密空间解锁 + 超时锁策略：解锁后 5 分钟无操作或页面后台 60s 自动锁
 *   （区别于全局 E2E 的 15 分钟——保险柜是更高密级，超时窗口更短）
 */
import { ref, shallowRef, readonly } from 'vue'
import { defineStore } from 'pinia'
import { createAutoLock } from '../lib/autoLock.js'
import { useUndoStore } from './undo.js'
import { useUIStore } from './ui.js'
import { setVaultKey, retireVaultKey } from '../lib/vaultKeyRing.js'
import type { VaultDataKey } from '../lib/vaultCrypto.js'

export const useVaultStore = defineStore('vault', () => {
  const isVaultEnabled = ref(false)
  const isVaultUnlocked = ref(false)
  /** 是否已录入保险柜指纹凭据（持久态，与解锁态解耦，lock 不清零） */
  const isVaultBiometricEnrolled = ref(false)
  /**
   * 私密空间数据密钥（VDEK，加密 2.0）— 仅在 isVaultUnlocked=true 时有效。
   * 同步镜像到 lib/vaultKeyRing（持久化层从那里取，避免 persist → store 成环）。
   */
  const vaultCryptoKey = shallowRef<CryptoKey | null>(null)
  /** 当前 VDEK 的 kid（与本机密文快照配对） */
  const vaultKid = shallowRef<string | null>(null)

  const LOCK_TIMEOUT = 5 * 60 * 1000 // 5 分钟无操作自动锁定（区别于全局 15 分钟）
  const PRE_LOCK_DELAY = 60 * 1000 // 页面后台后 60s 锁定

  const _auto = createAutoLock({ idleMs: LOCK_TIMEOUT, hiddenMs: PRE_LOCK_DELAY, isUnlocked: () => isVaultUnlocked.value, lock })

  function setEnabled(v: boolean) { isVaultEnabled.value = v }
  function setUnlocked(v: boolean) { isVaultUnlocked.value = v }
  function setBiometricEnrolled(v: boolean) { isVaultBiometricEnrolled.value = v }
  function setKey(dk: VaultDataKey | null) {
    vaultCryptoKey.value = dk?.key ?? null
    vaultKid.value = dk?.kid ?? null
    setVaultKey(dk)
  }

  /** 重新开始无操作倒计时（每次解锁/操作后调用） */
  const resetLockTimer = _auto.touch
  /** 页面隐藏过久、休眠唤醒后自动锁定 */
  const initVisibilityLock = _auto.watch
  const destroyVisibilityLock = _auto.unwatch

  /**
   * 按需解锁（不切换空间）：如「移入私密空间」在锁定态需要密钥。打开解锁框并等待结果；
   * App.vue 在解锁成功时 settlePendingUnlock(true) 且不切入私密空间，取消时 settle(false)。
   */
  const _pendingUnlock: Array<(ok: boolean) => void> = []
  function requestUnlock(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      _pendingUnlock.push(resolve)
      useUIStore().modals.vaultUnlock = true
    })
  }
  function hasPendingUnlock(): boolean { return _pendingUnlock.length > 0 }
  function settlePendingUnlock(ok: boolean): void {
    const list = _pendingUnlock.splice(0)
    for (const r of list) { try { r(ok) } catch { /* ignore */ } }
  }

  /** 锁定：清除密钥 + 停止所有定时器。离开私密空间或超时时调用。 */
  function lock() {
    vaultCryptoKey.value = null
    vaultKid.value = null
    // 密钥转入退役槽：切回主页时 switchSpace 还要用它把私密空间最后一次落盘（见 vaultKeyRing 注释）
    retireVaultKey()
    try { if (useUIStore().curSpace === 'vault') useUndoStore().clearAllStacks() } catch { /* ignore */ }
    isVaultUnlocked.value = false
    _auto.stop()
  }

  /** 清空所有定时器（用于组件卸载等清理场景） */
  function cleanup() {
    _auto.unwatch()
    _auto.stop()
  }

  return {
    isVaultEnabled, isVaultUnlocked, isVaultBiometricEnrolled: readonly(isVaultBiometricEnrolled), vaultCryptoKey: readonly(vaultCryptoKey), vaultKid: readonly(vaultKid),
    setEnabled, setUnlocked, setBiometricEnrolled, setKey, resetLockTimer,
    requestUnlock, hasPendingUnlock, settlePendingUnlock,
    initVisibilityLock, destroyVisibilityLock,
    lock, cleanup,
  }
})
