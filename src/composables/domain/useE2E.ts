/**
 * useE2E.ts — 端到端加密管理
 *
 * A3: 下放给本地用户。canary 存 localStorage（键 lv_e2e_canary），
 * 登录用户额外存云端 user_security 表用于多设备共享（读写见 masterCanary.ts）。
 * 钥匙串与恢复密钥的计算在 lib/masterKey.ts。
 *
 * 职责：
 * - 主密码设置/验证/缓存
 * - Recovery Key 生成与验证
 * - 加密密钥派生与管理（密钥缓存移至 e2eStore）
 * - 加密/解密字段辅助函数
 */
import { notifyLocked } from '../../lib/crossInstance.js'
import { computed } from 'vue'
import { useAuth } from './useAuth.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useDataStore } from '../../stores/data.js'
import { isThreePartCipher } from '../../crypto.js'
import { randomRecoveryKey, openMasterKey, loadKeychain, addOldKeys, chainOpens, type MasterCanary } from '../../lib/masterKey.js'
import { canaryQueryError, clearCanaryQueryError, lostKeys, canaryRev, readLocalCanary, writeLocalCanary, getCloudCanary, saveCloudCanary, sameCanary, mergeCanary, stageCanary, flushPendingCanary } from './masterCanary.js'
import { useBiometric } from './useBiometric.js'
import { useSyncStore } from '../../stores/sync.js'
import { enqueueDirtyAsOps } from './syncPush.js'
import { _getUserId } from './useSyncHistory.js'
import type { EntityType } from '../../types.js'
import { useE2ECipher } from './e2eCipher.js'
import { ENCRYPT_FIELDS, LEGACY_DECRYPT_FIELDS } from '../../lib/e2eFields.js'
import type { E2ECanaryMismatch } from '../../lib/e2eFields.js'
export { ENCRYPT_FIELDS, LEGACY_DECRYPT_FIELDS }
export type { E2ECanaryMismatch }
export { canaryQueryError, clearCanaryQueryError }

/** 切到云端主密码时手里还开着的旧钥匙：解锁新主密码后并进钥匙串，旧内容就不会打不开 */
let _carry: CryptoKey | null = null

export function useE2E() {
  const e2eStore = useE2EStore()
  const biometric = useBiometric()
  const { isE2EEnabled, isUnlocked, getKey: _getKey, encryptField, decryptField, encryptItem, decryptItem } = useE2ECipher()
  const isBiometricEnrolled = computed(() => e2eStore.isBiometricEnrolled)
  /** canaryData 云端写失败（多设备数据风险）标记，详见 e2eStore.cloudCanaryStale 注释 */
  const cloudCanaryStale = computed(() => e2eStore.cloudCanaryStale)
  // 层二 cancel token：组件层在 watch 负向分支调 cancelSetup() 推进 _setupGen，
  // setupMasterPassword 在每个 await 后判 gen 一致跳过副作用
  let _setupGen = 0
  const cancelSetup = () => { _setupGen++ }

  /** 设置密钥到 Store 并启动定时器 */
  function _setKey(key: CryptoKey) {
    e2eStore.setKey(key)
    e2eStore.resetLockTimer()
  }

  function _activate(key: CryptoKey) {
    e2eStore.setEnabled(true)
    e2eStore.setKey(key)
    e2eStore.setUnlocked(true)
    e2eStore.resetLockTimer()
    e2eStore.initVisibilityLock()
  }

  /** 数一数还有几份旧主密码没找回（用户想起旧密码后可在设置里找回） */
  async function _countLost() {
    const key = _getKey()
    let n = 0
    if (key) for (const l of readLocalCanary()?.lost ?? []) if (!(await chainOpens(key, l.canary))) n++
    lostKeys.value = n
  }

  function _releasePending() {
    const pending = e2eStore.pendingUnlock ? e2eStore.pendingUnlock.splice(0) : []
    for (const resolve of pending) {
      try { resolve(true) } catch { /* ignore */ }
    }
  }

  /** 登录后确保主密码校验数据在云端：补传未上云的修改；云端没有时上传本机这份；已有别的则不覆盖 */
  async function ensureCloudCanarySynced(): Promise<void> {
    const local = readLocalCanary()
    if (!local || !useAuth().user) return
    if (local.unsynced) { await flushPendingCanary(); return }
    const checked = await getCloudCanary('ensureCloudCanarySynced')
    if (checked.ok && !checked.canary) await saveCloudCanary(local)
  }

  /** 登录后检测本机与云端主密码设置是否一致 */
  async function detectCloudCanaryMismatch(): Promise<E2ECanaryMismatch> {
    const checked = await getCloudCanary('detectCloudCanaryMismatch')
    const local = readLocalCanary()
    const cloud = checked.canary
    // 查询失败：不得当成「云端没有」，返回保守值，由 canaryQueryError 提示稍后重试
    if (!checked.ok || !local || !cloud) return { mismatch: false, hasLocal: !!local, hasCloud: !!cloud, upgraded: false }
    if (sameCanary(local, cloud)) {
      const all = mergeCanary(local, cloud)
      const size = (c: MasterCanary) => (c.keys?.length ?? 0) + (c.lost?.length ?? 0) + (c.rk_priv ? 1 : 0)
      if (size(all) > size(cloud)) stageCanary(all, cloud)
      else if (size(all) > size(local)) writeLocalCanary(all)
      const key = _getKey()
      if (key && size(all) > size(local)) { await loadKeychain(key, all.keys); await _countLost() }
      await flushPendingCanary()
      return { mismatch: false, hasLocal: true, hasCloud: true, upgraded: false }
    }
    // 本机改过、还没传上去：不是冲突，等补传
    const waiting = !!local.unsynced && local.unsynced.base === cloud.canary
    return { mismatch: !waiting, hasLocal: true, hasCloud: true, upgraded: !waiting && !!cloud.prev_canary }
  }

  /** 指纹里存的是旧主密码，换了就得重新录 */
  async function _forgetBiometric() {
    try {
      await biometric.removeBiometric()
      e2eStore.setBiometricEnrolled(false)
    } catch { /* ignore */ }
  }

  /** 检查用户是否已设置主密码 */
  async function checkE2EStatus(): Promise<boolean> {
    const hasLocal = !!readLocalCanary()
    if (hasLocal) { e2eStore.setEnabled(true); e2eStore.setBiometricEnrolled(biometric.isBiometricEnrolled()); return true }
    const checked = await getCloudCanary('checkE2EStatus')
    // 查询失败：跳过状态判定，绝不把 isE2EEnabled 置 false（否则会静默引导用户重设主密码
    // 并覆盖云端 canary）。保持当前状态不变，可见错误提示稍后重试。
    if (!checked.ok) return isE2EEnabled.value
    e2eStore.setEnabled(!!checked.canary)
    if (checked.canary) e2eStore.setBiometricEnrolled(biometric.isBiometricEnrolled())
    return isE2EEnabled.value
  }

  /** 生成 Recovery Key（在设置主密码前调用） */
  function generateRecoveryKey(): string {
    return randomRecoveryKey()
  }

  /** 解锁（验证主密码） */
  async function unlock(password: string): Promise<boolean> {
    const local = readLocalCanary()
    let c = local ?? (await getCloudCanary('unlock')).canary
    if (!c) return false
    let key = await openMasterKey(password, c)
    if (!key && local && useAuth()?.user) {
      // 其他设备改过主密码、这里直接输了新的：新钥匙串能打开本机这份，就直接跟上
      const cloud = (await getCloudCanary('unlock')).canary
      if (cloud && !sameCanary(cloud, local)) {
        key = await openMasterKey(password, cloud)
        if (key && !(await chainOpens(key, local.canary))) key = null
        if (key) { c = cloud; notifyLocked('e2e'); await _forgetBiometric() }
      }
    }
    if (!key) return false
    // 先备好再解锁：解锁后必须立刻排上「先拉后推」，晚一拍会让别处先推，盖掉他端的修改
    const ops = await _ops().catch(() => null)
    // 记到本机：之后其他设备改主密码时才看得出这里还是旧的
    if (c !== local) writeLocalCanary(c)
    if (_carry) {
      const keys = await addOldKeys(key, _carry)
      if (keys.length && stageCanary({ ...c, keys }, c)) void flushPendingCanary()
      _carry = null
    }
    _activate(key)
    await _countLost()
    // 解锁前收到的密文条目补解开，等它完成再返回，UI 不会先看到乱码
    try { await decryptStoreItems() } catch (e) { console.warn('[e2e] decryptStoreItems after unlock failed:', e) }
    _releasePending()
    // 锁定期间积压的账号密码修改，解锁后立即推；先拉后推，他端可能改过同一条
    if (_getUserId()) await enqueueDirtyAsOps()
    void ops?.refreshAfterUnlock(key)
    return true
  }

  /** 恢复密钥状态：none 没设置过；unbound 只能重设、找不回密码；bound 能找回 */
  const recoveryState = computed<'none' | 'unbound' | 'bound'>(() => {
    void canaryRev.value
    const c = readLocalCanary()
    return !c?.recovery_canary ? 'none' : c.rk_priv && c.rk_key ? 'bound' : 'unbound'
  })

  // 设置 / 重置 / 更换主密码只在安全弹窗里用到，与弹窗同一个分包（build/manualChunks.ts），不占首屏
  const _ops = async () => (await import('./e2eKeyOps.js')).createKeyOps({
    getKey: _getKey, setKey: _setKey, activate: _activate, carry: k => { _carry = k }, countLost: _countLost, releasePending: _releasePending,
    forgetBiometric: _forgetBiometric, decryptStoreItems,
  })
  async function setupMasterPassword(password: string, recoveryKey?: string) {
    const gen = _setupGen
    return (await _ops()).setupMasterPassword(password, recoveryKey, () => gen !== _setupGen)
  }
  const adoptCloudCanary = async () => (await _ops()).adoptCloudCanary()
  const resetWithRecoveryKey = async (recoveryKey: string, newPassword: string) => (await _ops()).resetWithRecoveryKey(recoveryKey, newPassword)
  const bindRecoveryKey = async (recoveryKey: string) => (await _ops()).bindRecoveryKey(recoveryKey)
  const recoverLostKey = async (password: string) => (await _ops()).recoverLostKey(password)
  const changeMasterPassword = async (oldPw: string, newPw: string) => (await _ops()).changeMasterPassword(oldPw, newPw)
  const followMasterPasswordChange = async (oldPw: string, newPw: string) => (await _ops()).followMasterPasswordChange(oldPw, newPw)

  /** 锁定（清除内存中的密钥 + 停止所有定时器） */
  function lock() {
    _carry = null
    e2eStore.lock()
    notifyLocked('e2e')
  }

  /**
   * 解锁后补解密：Realtime 在 E2E 未解锁期间推来的远端条目被 storeItem 落盘时
   * 仅在 isUnlocked=true 才解密（见 useSyncRealtime._handleRealtimeChange），未解锁
   * 那批条目的 title/url/username/notes 等停留为密文态进 store → 解锁后 UI 显示乱码。
   * 本函数在 unlock/resetWithRecoveryKey 成功（key 已入内存）后调用，遍历 store 全部条目，
   * 对 ENCRYPT_FIELDS ∪ LEGACY_DECRYPT_FIELDS 字段逐个 decryptField：
   *   - 真密文（三段 salt.iv.data）→ 解出明文，赋值改 store（reactive 触发 UI 刷新）
   *   - 非密文/明文 → crypto.decrypt 返回原文（相等），不动
   *   - 三段但 GCM auth 失败的「伪密文」明文 → decrypt 失败回退原文，不动
   * 旧密文遗留字段（title/url/category-name/attr-name）一并补解，使迁移期 UI 不显乱码。
   * 直接改数组元素字段值而非 updateBookmark/updateGroup，避免 _markDirty/_trackChange 引发
   * 回声推送（密文本就来自远端，补解密是本地视图还原，不该推回远端）。
   * 有变更时 _bumpSearchVersion 让搜索索引重建（title/name 改了 Fuse 缓存要失效）。
   */
  async function decryptStoreItems() {
    const key = _getKey()
    if (!key) return
    const ds = useDataStore()
    let changed = false
    const tryField = async (type: EntityType, obj: Record<string, unknown>, f: string) => {
      const v = obj[f]
      if (typeof v !== 'string' || !v) return
      // L15：粗筛走 isThreePartCipher；L17：实体内字段并行、跨实体并行
      if (!isThreePartCipher(v)) return
      const decrypted = await decryptField(v)
      // 解不开（decryptField 对三段但 GCM 认证失败 / 错 key 返 ''）时保留原密文，绝不置空：
      // 置空会让 UI 显示空白，且后续 saveAppData/push 把空值回写云端覆盖明文，永久丢失。
      // UI 乱码由渲染层兜底；此处以数据安全为优先。
      if (obj[f] === v && decrypted !== '' && decrypted !== v) {
        obj[f] = decrypted
        changed = true
        // 关键：历史遗留字段（title/url/notes/name）从密文解回明文后，标脏并更新时间戳，
        // 确保随下一次 push 将明文推上云端覆盖旧密文，避免云端长期驻留密文导致公开分享显示「（内容已加密）」
        if (LEGACY_DECRYPT_FIELDS[type].includes(f) && typeof obj.id === 'string') {
          ds._markDirty(obj.id)
          ds._trackChange(obj.id, f)
          obj.updatedAt = Math.max(Number(obj.updatedAt || 0), Date.now())
        }
      }
    }
    const fieldsOf = (t: EntityType) => new Set<string>([...ENCRYPT_FIELDS[t], ...LEGACY_DECRYPT_FIELDS[t]])
    const bmFields = fieldsOf('bookmark')
    const grpFields = fieldsOf('group')
    const catFields = fieldsOf('category')
    const attrFields = fieldsOf('attribute')
    const batchDecrypt = async <T>(items: T[], fn: (item: T) => Promise<unknown>, batchSize = 50) => {
      for (let i = 0; i < items.length; i += batchSize) {
        await Promise.all(items.slice(i, i + batchSize).map(fn))
      }
    }
    await Promise.all([
      batchDecrypt(ds.bookmarks, b => {
        const o = b as unknown as Record<string, unknown>
        return Promise.all([...bmFields].map(f => tryField('bookmark', o, f)))
      }),
      batchDecrypt(ds.siblingGroups, g => {
        const o = g as unknown as Record<string, unknown>
        return Promise.all([...grpFields].map(f => tryField('group', o, f)))
      }),
      batchDecrypt(ds.categories, c => {
        const o = c as unknown as Record<string, unknown>
        return Promise.all([...catFields].map(f => tryField('category', o, f)))
      }),
      batchDecrypt(ds.customAttributes, a => {
        const o = a as unknown as Record<string, unknown>
        return Promise.all([...attrFields].map(f => tryField('attribute', o, f)))
      }),
    ])
    if (changed) ds._bumpSearchVersion()

    // 锁定期间拉到的冲突，云端版本还是密文：不一起解开，用户选「使用云端」会把密文写进本地
    const syncStore = useSyncStore()
    for (const c of syncStore.conflicts.slice()) {
      const remote = { ...(c.remote as Record<string, unknown>) }
      let touched = false
      for (const f of fieldsOf(c.type)) {
        const v = remote[f]
        if (typeof v !== 'string' || !isThreePartCipher(v)) continue
        const plain = await decryptField(v)
        if (plain && plain !== v) { remote[f] = plain; touched = true }
      }
      if (touched && syncStore.getConflict(c.id, c.type)) {
        syncStore.addConflict({ id: c.id, type: c.type, local: c.local, remote })
      }
    }
  }

  /**
   * 检测 store 是否存在 E2E 密文数据（EncryptedPassword 对象 / 三段 salt.iv.data 串）。
   * 换设备防呆：本机无 canary 却已有历史密文时，setupMasterPassword 会生成全新 key，
   * 旧主密码加密的数据永久解不开（用户报的换设备密码乱码的根因场景）。UI 在 setup 弹窗
   * 打开时据此给出警告，引导用户走「原主密码解锁」（若已随备份导入 canary）而非静默覆盖。
   * 只读当前内存数据（curSpace 数据集），不做 IDB/云端查询。
   */
  function hasEncryptedData(): boolean {
    const ds = useDataStore()
    const isCipher = (v: unknown): boolean => typeof v === 'string' && isThreePartCipher(v)
    const isPwObj = (v: unknown): boolean =>
      typeof v === 'object' && v !== null && (v as { encrypted?: boolean }).encrypted === true
    return ds.bookmarks.some(b => isPwObj(b.password) || isCipher(b.password) || isCipher(b.username) || isCipher(b.notes))
      || ds.siblingGroups.some(g => isCipher(g.name) || isCipher(g.notes))
      || ds.categories.some(c => isCipher(c.name))
      || ds.customAttributes.some(a => isCipher(a.name))
  }

  // ── 指纹解锁方法（Facade 转发 + Store 同步）──
  const isBiometricAvailableFn = biometric.isBiometricAvailable

  async function enrollBiometricFn(masterPassword: string): Promise<boolean> {
    const ok = await biometric.enrollBiometric(masterPassword)
    if (ok) e2eStore.setBiometricEnrolled(true)
    return ok
  }

  const unlockWithBiometricFn = biometric.unlockWithBiometric

  async function removeBiometricFn(): Promise<void> {
    await biometric.removeBiometric()
    e2eStore.setBiometricEnrolled(false)
  }

  return {
    isE2EEnabled, isUnlocked, isBiometricEnrolled, cloudCanaryStale, canaryQueryError,
    checkE2EStatus, generateRecoveryKey,
    setupMasterPassword, resetWithRecoveryKey, changeMasterPassword,
    recoveryState, bindRecoveryKey, lostKeys, recoverLostKey,
    unlock, lock, encryptItem, decryptItem, encryptField, decryptField, decryptStoreItems, hasEncryptedData,
    detectCloudCanaryMismatch, adoptCloudCanary, ensureCloudCanarySynced, followMasterPasswordChange,
    isBiometricAvailable: isBiometricAvailableFn,
    enrollBiometric: enrollBiometricFn,
    unlockWithBiometric: unlockWithBiometricFn,
    removeBiometric: removeBiometricFn,
    // 层二 cancel token：组件层在 watch 负向分支调此函数短路 setupMasterPassword 副作用
    cancelSetup,
  }
}
