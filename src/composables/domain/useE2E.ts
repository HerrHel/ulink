/**
 * useE2E.ts — 端到端加密管理
 *
 * A3: 下放给本地用户。canary 存 localStorage（键 lv_e2e_canary），
 * 登录用户额外存 Supabase user_security 表用于多设备共享。
 *
 * 职责：
 * - 主密码设置/验证/缓存
 * - Recovery Key 生成与验证
 * - 加密密钥派生与管理（密钥缓存移至 e2eStore）
 * - 加密/解密字段辅助函数
 */
import { computed, ref } from 'vue'
import { useAuth } from './useAuth.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useDataStore } from '../../stores/data.js'
import { dbFrom } from '../../lib/dbApi.js'
import { deriveKey, generateCanary, verifyCanary, encrypt, decryptForDisplay, isThreePartCipher, safeDecodePassword, PBKDF2_ITERATIONS, PBKDF2_DEFAULT_ITERATIONS } from '../../crypto.js'
import { safeGetItem, safeSetItem, safeRemoveItem, safeJsonParse } from '../../lib/storageSafe.js'
import { useBiometric } from './useBiometric.js'
import { useSyncStore } from '../../stores/sync.js'
import { clearAllSyncOps } from '../../stores/storage.js'
import { _cancelPendingHist } from '../../stores/data.js'
import { enqueueDirtyAsOps, pushFromQueue } from './syncPush.js'
import { subscribeRealtime, unsubscribeRealtime } from './useSyncRealtime.js'
import { pullChanges } from './syncPull.js'
import { _clearAllPendingSync } from './syncPending.js'
import { _getUserId } from './useSyncHistory.js'
import { withLock } from '../../lib/withLock.js'
import { flushSaveAppData } from '../../stores/app.js'
import type { EntityType } from '../../types.js'
import { ENCRYPT_FIELDS, LEGACY_DECRYPT_FIELDS, _fieldsNeedUnlock } from '../../lib/e2eFields.js'
import type { E2ECanaryMismatch } from '../../lib/e2eFields.js'
export { ENCRYPT_FIELDS, LEGACY_DECRYPT_FIELDS }
export type { E2ECanaryMismatch }

const LOCAL_CANARY_KEY = 'lv_e2e_canary'

/**
 * 缺陷#4：云端 canary「查询失败」的可见提示（不静默）。
 * 旧实现把查询失败静默当成「云端无 canary」，导致登录覆盖云端 canary、冲突弹窗不弹、
 * 换设备被引导重设主密码。查询失败时置位此 ref，供 UI 提示「云端主密码状态读取失败」；
 * 查询成功（含确实无行）时自动清除。UI 接线读取方式见文末报告。
 */
export const canaryQueryError = ref<string | null>(null)

/** 清除可见提示：查询恢复时内部调用，亦供 UI 关闭提示 / 测试复位 */
export function clearCanaryQueryError(): void {
  canaryQueryError.value = null
}

function _flagCanaryQueryError(where: string, detail?: unknown): void {
  canaryQueryError.value = '云端主密码状态读取失败，请检查网络后重试（已跳过本次同步/判定，未覆盖任何数据）'
  console.error(`[e2e] ${where}: 云端 canary 查询失败`, detail)
}


// ── 本地 canary 读写 ──
function _readLocalCanary(): Record<string, unknown> | null {
  const obj = safeJsonParse<Record<string, unknown> | null>(safeGetItem(LOCAL_CANARY_KEY), null)
  if (obj && typeof obj === 'object' && typeof obj.canary === 'string' && Array.isArray(obj.salt)) {
    return obj
  }
  return null
}

function _toSaltBytes(salt: unknown): Uint8Array {
  if (salt instanceof Uint8Array) return salt
  if (!salt || typeof salt !== 'object') return new Uint8Array(0)
  return new Uint8Array(Array.isArray(salt) ? salt : Object.values(salt as Record<string, number>))
}

function _writeLocalCanary(canaryData: Record<string, unknown>): boolean {
  return safeSetItem(LOCAL_CANARY_KEY, JSON.stringify(canaryData))
}

function _removeLocalCanary() {
  safeRemoveItem(LOCAL_CANARY_KEY)
}

// ── Recovery Key 工具 ──
function _generateRandomKey(length: number): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const arr = crypto.getRandomValues(new Uint8Array(length))
  return Array.from(arr).map(b => chars[b % chars.length]).join('')
}

function _formatRecoveryKey(raw: string): string {
  return raw.match(/.{1,4}/g)?.join('-') || raw
}

function _parseRecoveryKey(formatted: string): string {
  return formatted.replace(/-/g, '').toUpperCase()
}

/**
 * 缺陷#4：云端 canary 查询必须区分「查询失败」与「确实无行」。
 * 旧实现 .catch(() => null) 且从不读 res.error，把网络/RLS/服务端错误等同「云端无 canary」，
 * 于是登录时 ensureCloudCanarySynced 覆盖云端 canary、冲突弹窗不弹、换设备被引导重设主密码。
 * 返回三态：ok=false = 查询失败（调用方必须跳过覆盖/状态判定）；ok=true + canary=null = 确实无行。
 * 查询失败/恢复同时维护模块级可见错误 canaryQueryError（不静默）。
 */
async function _getCloudCanaryChecked(where: string): Promise<{ ok: boolean; canary: Record<string, unknown> | null }> {
  try {
    const auth = useAuth()
    const userId = auth?.user?.id
    // 未登录：确实没有云端可查，不是「查询失败」，返回无行
    if (!userId) return { ok: true, canary: null }
    const res = await Promise.resolve(dbFrom('user_security')
      .select('master_canary')
      .eq('user_id', userId)
      .maybeSingle())
    // 明确读取 res.error：查询失败绝不能当成「云端无 canary」
    if (res?.error) {
      _flagCanaryQueryError(where, res.error)
      return { ok: false, canary: null }
    }
    clearCanaryQueryError()
    return { ok: true, canary: (res?.data?.master_canary as Record<string, unknown>) ?? null }
  } catch (e) {
    _flagCanaryQueryError(where, e)
    return { ok: false, canary: null }
  }
}

/** 本地优先的 canary 读取（三态）：供 checkE2EStatus 在查询失败时跳过状态判定 */
async function _getCanaryDataChecked(where: string): Promise<{ ok: boolean; data: Record<string, unknown> | null }> {
  const local = _readLocalCanary()
  if (local) return { ok: true, data: local }
  const cloud = await _getCloudCanaryChecked(where)
  return cloud.ok ? { ok: true, data: cloud.canary } : { ok: false, data: null }
}

/**
 * 兼容旧调用方：返回 Record | null。云端查询失败时返回 null（unlock/reset/change 据此
 * fail-closed 返回 false，不会误覆盖），可见错误由 _getCloudCanaryChecked 统一登记。
 */
async function _getCanaryData(): Promise<Record<string, unknown> | null> {
  const r = await _getCanaryDataChecked('_getCanaryData')
  return r.data
}

async function _saveCanaryData(canaryData: Record<string, unknown>): Promise<boolean> {
  const localOk = _writeLocalCanary(canaryData)
  const auth = useAuth()
  const userId = auth?.user?.id
  if (!userId) return localOk
  try {
    const r = await dbFrom('user_security').upsert({
      user_id: userId,
      master_canary: canaryData,
    }, { onConflict: 'user_id' })
    return !r?.error && localOk
  } catch {
    return false
  }
}

// ── 多设备主密码一致性检测（云端 canary 单槽冲突防护） ──
// 云端 user_security.master_canary 是单行单槽：多设备各设各的主密码时，后写覆盖先写，
// 且各 key 互解不开对方密文（加密字段跨设备不可读），另一设备一旦本地 canary 丢失即锁死。
// 登录后检测到不一致时由 UI 引导解决：
//  - adoptCloudCanary：切到云端 canary 统一主密码（本机旧 key 加密数据不可逆失效，UI 需提示）
//  - 保留本机：接受加密字段不互通，且禁止在本机改主密码/重置（防覆盖云端 canary 锁死其他设备）

/**
 * 直接读云端 canary（不经本地优先，仅登录用户有值）。
 * 兼容旧签名：查询失败返回 null（调用方据此 fail-closed，不覆盖数据），可见错误由
 * _getCloudCanaryChecked 统一登记。需要区分「查询失败」与「确实无行」的同步逻辑
 * （登录覆盖 / 冲突判定 / 状态判定 / adopt）请直接用 _getCloudCanaryChecked。
 */
async function _getCloudCanary(): Promise<Record<string, unknown> | null> {
  const r = await _getCloudCanaryChecked('_getCloudCanary')
  return r.canary
}

/** 两 canary 是否同源：canary 验证串与派生盐一致 → 同一主密码设置 */
function _sameCanary(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (a.canary !== b.canary) return false
  if (!a.salt || !b.salt) return false
  const sA = Array.isArray(a.salt) ? a.salt : Object.values(a.salt as Record<string, number>)
  const sB = Array.isArray(b.salt) ? b.salt : Object.values(b.salt as Record<string, number>)
  if (sA.length !== sB.length) return false
  for (let i = 0; i < sA.length; i++) {
    if (sA[i] !== sB[i]) return false
  }
  return true
}


export function useE2E() {
  const e2eStore = useE2EStore()
  const biometric = useBiometric()
  const isE2EEnabled = computed(() => e2eStore.isE2EEnabled)
  const isUnlocked = computed(() => e2eStore.isUnlocked)
  const isBiometricEnrolled = computed(() => e2eStore.isBiometricEnrolled)
  /** canaryData 云端写失败（多设备数据风险）标记，详见 e2eStore.cloudCanaryStale 注释 */
  const cloudCanaryStale = computed(() => e2eStore.cloudCanaryStale)
  // 层二 cancel token：组件层在 watch 负向分支调 cancelSetup() 推进 _setupGen，
  // setupMasterPassword 在每个 await 后判 gen 一致跳过副作用
  let _setupGen = 0
  const cancelSetup = () => { _setupGen++ }

  /** 获取缓存的密钥（仅在 isUnlocked=true 时有效） */
  function _getKey(): CryptoKey | null {
    // e2e.ts 通过 readonly() 暴露 cryptoKey，TS 上其 usages 为 readonly KeyUsage[]，
    // 与目标 CryptoKey（可变 KeyUsage[]）类型不兼容；这里只丢弃 readonly 标记，运行时无影响。
    return e2eStore.cryptoKey as CryptoKey | null
  }

  /** 设置密钥到 Store 并启动定时器 */
  function _setKey(key: CryptoKey) {
    e2eStore.setKey(key)
    e2eStore.resetLockTimer()
  }

  /**
   * 确保本机主密码设置对云端可见（「一个主密码解锁所有设备」的最后一环）。
   * 场景：本机设置主密码时未登录（canary 只写本地），之后才登录——登录动作本身不推 canary，
   * 云端 master_canary 一直是 null，其他设备登录后拉不到 canary，会被引导重新设置主密码 →
   * 各设各的 key → 加密字段互不可读。本函数在登录后把本地 canary 推上云（云端无 canary 时），
   * 使其他设备登录后能用同一主密码解锁。云端已有 canary → 不自动覆盖（一致性交给
   * detectCloudCanaryMismatch 冲突弹窗处理，防止覆盖锁死其他设备）。
   */
  async function ensureCloudCanarySynced(): Promise<void> {
    const local = _readLocalCanary()
    if (!local) return
    const checked = await _getCloudCanaryChecked('ensureCloudCanarySynced')
    // 查询失败：跳过覆盖。绝不能把「读不到」当成「云端无 canary」而推本地 canary
    // 覆盖掉云端真实 canary（会锁死其他设备）。
    if (!checked.ok) return
    if (checked.canary) return
    const auth = useAuth()
    if (!auth.user) return
    await _saveCanaryData(local)
  }

  /** 登录后检测本机与云端主密码设置是否一致（多设备冲突 / 主密码升级，canary 单槽覆盖风险） */
  async function detectCloudCanaryMismatch(): Promise<E2ECanaryMismatch> {
    const local = _readLocalCanary()
    const checked = await _getCloudCanaryChecked('detectCloudCanaryMismatch')
    // 查询失败：跳过状态判定，不得当成「云端无 canary」。返回保守值（mismatch=false，
    // 不弹冲突弹窗、不引导覆盖），可见错误由 canaryQueryError 提示 UI 稍后重试。
    if (!checked.ok) return { mismatch: false, hasLocal: !!local, hasCloud: false, upgraded: false }
    const cloud = checked.canary
    if (!local || !cloud) return { mismatch: false, hasLocal: !!local, hasCloud: !!cloud, upgraded: false }
    const mismatch = !_sameCanary(local, cloud)
    // upgraded：云端带 prev_*（其他设备 changeMasterPassword 过）→ 走「跟随迁移」而非多设备冲突
    return { mismatch, hasLocal: true, hasCloud: true, upgraded: mismatch && !!cloud.prev_canary }
  }

  /**
   * 切到云端 canary（与其他设备统一主密码）：覆盖本地 canary + 复位为锁定态，
   * 随后由 UI 引导输入其他设备的原主密码解锁（key 由云端 canary 的 salt 派生）。
   * 代价：本机此前用本机主密码加密的数据（key 已换）将不可逆失效，UI 必须在调用前提示。
   */
  async function adoptCloudCanary(): Promise<boolean> {
    const checked = await _getCloudCanaryChecked('adoptCloudCanary')
    // 查询失败：跳过覆盖（不把本地 canary 覆成「读不到」的错误结论）
    if (!checked.ok || !checked.canary) return false
    const cloud = checked.canary
    _writeLocalCanary(cloud)
    e2eStore.setEnabled(true)
    e2eStore.setUnlocked(false)
    e2eStore.setKey(null)
    e2eStore.setCloudCanaryStale(false)
    return true
  }

  /** 检查用户是否已设置主密码 */
  async function checkE2EStatus(): Promise<boolean> {
    const hasLocal = !!_readLocalCanary()
    if (hasLocal) { e2eStore.setEnabled(true); e2eStore.setBiometricEnrolled(biometric.isBiometricEnrolled()); return true }
    const checked = await _getCanaryDataChecked('checkE2EStatus')
    // 查询失败：跳过状态判定，绝不把 isE2EEnabled 置 false（否则会静默引导用户重设主密码
    // 并覆盖云端 canary）。保持当前状态不变，可见错误提示稍后重试。
    if (!checked.ok) return isE2EEnabled.value
    e2eStore.setEnabled(!!checked.data)
    if (checked.data) e2eStore.setBiometricEnrolled(biometric.isBiometricEnrolled())
    return isE2EEnabled.value
  }

  /** 生成 Recovery Key（在设置主密码前调用） */
  function generateRecoveryKey(): string {
    const raw = _generateRandomKey(24)
    return _formatRecoveryKey(raw)
  }

  /** 设置主密码（首次） */
  async function setupMasterPassword(password: string, recoveryKey?: string): Promise<boolean | 'cancelled'> {
    const gen = _setupGen
    const salt = crypto.getRandomValues(new Uint8Array(32))
    // PBKDF2 迭代数随 canaryData 持久化——升级常量后旧 canary 仍按其原始 it 派生 key 验证。
    // 新 setup 用当前加密常量 PBKDF2_ITERATIONS（将来升级后新密文带新值）。
    const it = PBKDF2_ITERATIONS
    const key = await deriveKey(password, salt, it)
    if (gen !== _setupGen) return 'cancelled'
    const canary = await generateCanary(key)
    if (gen !== _setupGen) return 'cancelled'

    const canaryData: Record<string, unknown> = {
      canary,
      salt: Array.from(salt),
      it,
    }
    if (recoveryKey) {
      const rkSalt = crypto.getRandomValues(new Uint8Array(32))
      const rkIt = PBKDF2_ITERATIONS
      const rkKey = await deriveKey(_parseRecoveryKey(recoveryKey), rkSalt, rkIt)
      if (gen !== _setupGen) return 'cancelled'
      canaryData.recovery_canary = await generateCanary(rkKey)
      if (gen !== _setupGen) return 'cancelled'
      canaryData.recovery_salt = Array.from(rkSalt)
      canaryData.recovery_it = rkIt
    }

    const ok = await _saveCanaryData(canaryData)
    if (gen !== _setupGen) {
      _removeLocalCanary()
      return 'cancelled'
    }
    if (!ok) {
      _removeLocalCanary()
      return false
    }

    e2eStore.setEnabled(true)
    _setKey(key)
    e2eStore.setUnlocked(true)
    e2eStore.setCloudCanaryStale(false)
    e2eStore.initVisibilityLock()
    // 存量 base64 密码封装成 EncryptedPassword（见 _sealLegacyPasswords），先落盘再推云：
    // 推云要数分钟（万级），落盘在前保证中途关页时本地已是密文态。
    try {
      if ((await _sealLegacyPasswords(key)) > 0) await flushSaveAppData()
    } catch (e) {
      console.warn('[e2e] setup 后存量密码封装未完成（已封装部分有效，剩余保持原样可读）:', e)
    }
    // 缺陷3：首次启用 E2E 也要把存量明文 username 重加密并推云（对齐 changeMasterPassword），
    // 否则云端历史行长期明文、UI 却显示已加密。_reencryptCloudPush 在本函数之后定义、
    // 同一闭包内（函数声明提升可用）；失败不阻断 setup 成功，仅告警并标记可重试。
    try {
      const pushed = await _reencryptCloudPush()
      if (!pushed) {
        // 失败 op 已留 syncOps 队列、syncStore 已置 error，标记可重试（下次 online/手动同步补推）
        console.warn('[e2e] setup 后存量数据重加密推云未完成：已保留队列，待下次同步重试')
      }
    } catch (e) {
      console.warn('[e2e] setup 后存量数据重加密推云异常，标记可重试:', e)
      // 异常路径 pushFromQueue 可能未跑到，显式置 error 态确保有可重试标记
      const syncStore = useSyncStore()
      syncStore.setSyncStatus('error')
      syncStore.setSyncError('E2E 启用后存量数据重加密待重试')
    }
    return true
  }

  /** 使用 Recovery Key 重置主密码 */
  async function resetWithRecoveryKey(recoveryKey: string, newPassword: string): Promise<boolean> {
    const canaryData = await _getCanaryData() as Record<string, unknown> | null
    if (!canaryData?.recovery_canary || !canaryData?.recovery_salt) return false

    // 用 recovery canary 生成时的迭代数派生——旧数据无 recovery_it 字段则回退
    // PBKDF2_DEFAULT_ITERATIONS（固化 600000，不随 PBKDF2_ITERATIONS 演进，兼容现网旧数据）
    const rkIt = typeof canaryData.recovery_it === 'number' ? canaryData.recovery_it : PBKDF2_DEFAULT_ITERATIONS
    const rkKey = await deriveKey(_parseRecoveryKey(recoveryKey), _toSaltBytes(canaryData.recovery_salt), rkIt)
    const ok = await verifyCanary(canaryData.recovery_canary as string, rkKey)
    if (!ok) return false

    const newSalt = crypto.getRandomValues(new Uint8Array(32))
    // reset 后的新密文/新 canary 用当前加密常量
    const newIt = PBKDF2_ITERATIONS
    const newKey = await deriveKey(newPassword, newSalt, newIt)
    const newCanary = await generateCanary(newKey)

    const newRkSalt = crypto.getRandomValues(new Uint8Array(32))
    const newRkIt = PBKDF2_ITERATIONS
    const newRkKey = await deriveKey(_parseRecoveryKey(recoveryKey), newRkSalt, newRkIt)

    const prevLocalCanary = _readLocalCanary()
    const ok2 = await _saveCanaryData({
      canary: newCanary,
      salt: Array.from(newSalt),
      it: newIt,
      recovery_canary: await generateCanary(newRkKey),
      recovery_salt: Array.from(newRkSalt),
      recovery_it: newRkIt,
    })
    if (!ok2) {
      if (prevLocalCanary) _writeLocalCanary(prevLocalCanary)
      else _removeLocalCanary()
      return false
    }

    e2eStore.setEnabled(true)
    _setKey(newKey)
    e2eStore.setUnlocked(true)
    e2eStore.setCloudCanaryStale(false) // reset 后云端是新 canary，清旧 stale
    e2eStore.initVisibilityLock()
    await biometric.removeBiometric()
    e2eStore.setBiometricEnrolled(false)
    const pending = e2eStore.pendingUnlock ? e2eStore.pendingUnlock.splice(0) : []
    for (const resolve of pending) {
      try { resolve(true) } catch { /* ignore */ }
    }
    return true
  }

  /** 解锁（验证主密码） */
  async function unlock(password: string): Promise<boolean> {
    const canaryData = await _getCanaryData() as { canary: string; salt: number[]; it?: number } | null
    if (!canaryData) return false

    // 用 canary 生成时的迭代数派生——旧数据无 it 字段则回退 PBKDF2_DEFAULT_ITERATIONS
    // （固化 600000，不随 PBKDF2_ITERATIONS 演进，兼容现网旧数据）
    const it = typeof canaryData.it === 'number' ? canaryData.it : PBKDF2_DEFAULT_ITERATIONS
    const salt = _toSaltBytes(canaryData.salt)
    const key = await deriveKey(password, salt, it)
    const ok = await verifyCanary(canaryData.canary, key)
    if (!ok) return false

    // 解锁成功即证明 canary 存在（本地或云端），E2E 必然已启用。
    // 修复：本地无 canary、仅云端有（换设备/清缓存后登录）时，checkE2EStatus 在未登录
    // 阶段已把 isE2EEnabled 判为 false，登录动作本身不刷新它。openBmModal 只看 isUnlocked
    // 会弹解锁，但解锁成功后 enabled 仍 false → BookmarkModal 字段继续锁定并引导「设置主
    // 密码」，用户明明已解锁却看不到密码字段。此处 unlock 成功即 setEnabled(true) 兜底，
    // 保证「已解锁 = 已启用」不变量始终成立。
    e2eStore.setEnabled(true)
    _setKey(key)
    e2eStore.setUnlocked(true)
    e2eStore.initVisibilityLock()
    // 补解密：unlock 前若 Realtime 推过远端密文条目（useSyncRealtime 仅在 isUnlocked=true 才解），
    // 那批条目残留密文态，UI 显示乱码。解锁后 key 就绪，补扫 store 解开密文还原视图。
    // await 而非 fire-and-forget：unlock 真正完成补解密再返，调用方拿到「已就绪」状态，
    // 避免 UI 立刻读 store 仍见密文的瞬时窗口。
    try { await decryptStoreItems() } catch (e) { console.warn('[e2e] decryptStoreItems after unlock failed:', e) }
    // 解锁成功：放行所有正在排队等待解锁的回调
    const pending = e2eStore.pendingUnlock ? e2eStore.pendingUnlock.splice(0) : []
    for (const resolve of pending) {
      try { resolve(true) } catch { /* ignore */ }
    }
    // 解锁后重推锁定期间积压队列：锁定态下带敏感字段的 upsert op 被 pushFromQueue 静默跳过
    // 留 syncOps 队列（见 syncPush lockedItemKeys 分支），unlock 前 key 不在内存、推不上去；
    // unlock 后 key 就绪，立即 fire 一次 push 把队列清空。否则这批 op 要等下次 autoSync
    // tick / 可见性回前台才被动推（autoSync 关掉的用户压根不会被推），徽章长期显「N 项待同步」
    // 误导成「同步坏了」。与 _reencryptCloudPush 末尾用法一致（enqueue + withLock push），
    // fire-and-forget：unlock 不必等云端返回，补解密已 await 保证视图可用即足够。
    if (_getUserId()) {
      // 缺陷6：enqueueDirtyAsOps 现为 async，等 IDB 入队完成再触发 push
      await enqueueDirtyAsOps()
      void withLock('linkvault-sync', pushFromQueue)
    }
    return true
  }

  /** 锁定（清除内存中的密钥 + 停止所有定时器） */
  function lock() {
    e2eStore.lock()
  }

  async function encryptField(value: string): Promise<string> {
    const key = _getKey()
    if (!key || !value || isThreePartCipher(value)) return value
    return encrypt(value, key)
  }

  async function decryptField(value: string): Promise<string> {
    const key = _getKey()
    if (!value) return value
    if (!key) {
      // 未解锁兜底：key 不在内存时报不出明文。明文（非三段）原样穿透给 UI 显示；
      // 三段密文（salt.iv.data）一旦原样进模板 {{ bookmark.notes }}/{{ bookmark.username }}
      // 会渲染成长串乱码——返空，与"已解锁但用错 key 解不开"语义一致（见下），UI 显空不显乱码。
      // 解锁后 decryptStoreItems 仍能用真 key 把真密文补解成明文，故不会丢数据。
      return isThreePartCipher(value) ? '' : value
    }
    // 走展示专用解密：解不开（三段但 GCM 认证失败 / key 不匹配）返 '' 而非返原密文。
    // decryptField 服务于 decryptItem / decryptStoreItems 还原视图给 UI 的展示语境——
    // decrypt（同步管线容错版）对"三段+失败"返原 ciphertext，会被模板 {{ bookmark.notes }}
    // 直接渲染成长串密文乱码（改密码后旧 key 密文用新 key 解、或异 E2E 状态密文进 store
    // 后用错 key 解时即落入此分支）。改走 decryptForDisplay 后解不开返空，与 password
    // 路径 decryptPasswordWithKey 语义一致。同步管线本身不调用本函数（先 decryptItem 再
    // merge，merge 不再解密），故此处改严格不影响同步容错。
    return decryptForDisplay(value, key)
  }

  async function encryptItem<T extends Record<string, unknown>>(
    type: EntityType,
    item: T,
    opts?: { changedFields?: string[] | null },
  ): Promise<T> {
    const key = _getKey()
    // E2E 启用但未解锁时禁止静默返回明文：若本次确有非空敏感字段需加密，则 throw，
    // 由调用方（_pushFromQueue）判定该条目静默排队等解锁。若敏感字段全空（如只改了
    // title/url 的书签、或无所谓敏感的 category），无需 key 即可明文推送——支持锁定态
    // 同步普通内容。未启用 E2E 时无 key 属正常路径，原样透传。
    // LOCK-FIX：判定与 syncPush._opNeedsUnlock 共用 _fieldsNeedUnlock，基于「本次真实
    // 变更字段」（opts.changedFields）而非「数据当前值」。全量 patch（saveBm）携带未改动
    // 的 username 时，仅移动/改标题的变更不再被误判需解锁；partial update 只上云
    // changedFields，username 明文不出本地，锁定态可安全推送。
    if (!key) {
      if (isE2EEnabled.value) {
        if (_fieldsNeedUnlock(type, item, opts?.changedFields)) {
          throw new Error('E2E 已启用但未解锁，无法加密后推送')
        }
      }
      return item
    }
    const fields = ENCRYPT_FIELDS[type]
    const result = { ...item } as Record<string, unknown>
    for (const f of fields) {
      const val = result[f]
      if (typeof val === 'string' && val) result[f] = await encryptField(val)
    }
    return result as T
  }

  /** 返回浅拷贝后的解密对象，不 mutate 入参；调用方必须使用返回值。 */
  async function decryptItem<T extends Record<string, unknown>>(type: EntityType, item: T): Promise<T> {
    const key = _getKey()
    if (!key) return item
    // 加密字段 + 旧密文遗留字段并集：前者是当前仍会加密的敏感字段，后者是云端已改明文
    // 但历史行里可能仍是密文的字段。crypto.decrypt 对非三段/解不开的输入原样返回，
    // 故明文串安全穿透，只有真旧密文被解开。两组并集去重逐字段 try decrypt。
    const fields = new Set<string>([...ENCRYPT_FIELDS[type], ...LEGACY_DECRYPT_FIELDS[type]])
    const result = { ...item } as Record<string, unknown>
    for (const f of fields) {
      const val = result[f]
      if (typeof val === 'string' && val) {
        const decrypted = await decryptField(val)
        // 解不开（decryptField 对三段但 GCM 认证失败 / 错 key 返 ''）时保留原密文，绝不置空：
        // 置空会经 merge assign 用空串覆盖本地 url/notes 并 saveAppData 落盘，push 再把空值
        // 推回云端覆盖明文，造成不可逆丢失（真实事故：登录后一批书签 url 变空白）。
        result[f] = decrypted !== '' ? decrypted : val
      }
    }
    return result as T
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
  }

  /**
   * 首次启用 E2E 时把存量「旧 base64 / 明文串」密码封装为 EncryptedPassword 对象（2026-12-06）。
   *
   * 根因：setupMasterPassword 只重推 username（ENCRYPT_FIELDS），password 走独立链路
   * （_serializePassword 对 string 原样上云）——开启前存的密码在本地 IDB 与云端一直是
   * base64（可直接解码 = 明文），开启后新存的才是密文，形成「半明文半密文」且 UI 显示已加密。
   * changeMasterPassword 的 reencryptPassword 已把 string 上锁成对象，这里对齐其规则。
   *
   * 中断安全：逐条 CAS 原地替换（值未被并发改动才写），每条独立可读——中途关页留下的
   * 是「部分对象 + 部分 base64」，两种形态展示链路（decryptPasswordWithKey）都能解，零丢失；
   * 剩余 string 在下次改主密码时由 reencryptPassword 补齐。分块 200 条让出事件循环，
   * 万级不卡主线程。返回本次封装条数；调用方负责落盘与推云（标脏已在此完成）。
   */
  async function _sealLegacyPasswords(key: CryptoKey): Promise<number> {
    const ds = useDataStore()
    const targets = ds.bookmarks.filter(b =>
      typeof b.password === 'string' && b.password !== '' && !isThreePartCipher(b.password))
    let sealed = 0
    for (let i = 0; i < targets.length; i += 200) {
      await Promise.all(targets.slice(i, i + 200).map(async (bm) => {
        const before = bm.password as string
        const plain = safeDecodePassword(before)
        if (!plain) return
        const [salt, iv, data] = (await encrypt(plain, key)).split('.')
        const cur = ds.bookmarkMap[bm.id] as unknown as Record<string, unknown> | undefined
        if (!cur || cur.password !== before) return // 期间被编辑/合并：以新值为准
        cur.password = { encrypted: true, salt, iv, data }
        cur.updatedAt = Math.max(Number(cur.updatedAt || 0), Date.now())
        ds._markDirty(bm.id)
        ds._trackChange(bm.id, 'password')
        sealed++
      }))
    }
    return sealed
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

  // ── 修改主密码（数据层重加密迁移）──
  // 根因：setup/reset 换 key 时生成新 salt+新 key 并直接覆盖 canaryData，但云端历史
  // 密文（username/notes/name + password 独立路径）仍是旧 key 加密 → 新 key 解不开 →
  // 数据永久丢失。本函数把「换 key」补成完整链路：旧 key 解全量历史密文 → 新 key 重
  // 加密 → 内存存明文（password 存 newKey 对象）→ push 走 syncPush 的 encryptItem(newKey)
  // 加密一次上传（无双重加密）→ 覆盖 canaryData（复用旧 recovery_* 不改 recovery key）。
  // 失败恢复：逐条幂等可重试——push 失败的 op 留 syncOps 队列下次 online 重试，重试时
  // 内存是明文+password 对象，encryptItem(newKey) 加密一次，幂等安全，无双重加密。
  // 不做整批回滚（对齐 syncPush 部分成功语义）；IDB 写失败才回滚 _setKey(oldKey)+store 还原。
  // 限制：reset（忘旧主密码、只有 recovery key）路径不动——rkKey 只加密 recovery_canary、
  // 从不加密业务数据，reset 拿不到旧 key，数据救不回是它的本来语义。
  /**
   * 修改主密码（数据层重加密迁移）。
   * @param overrideCanary 可选——「跟随迁移」时传入云端新 canary（其他设备改过主密码），
   *   复用其 salt/it 派生新 key（使本机 key 与其他设备完全一致），canaryData 原样覆盖云端。
   *   未提供时走常规改密：随机新 salt + 生成新 canary，并记录 prev_*（旧 canary，标记升级）。
   */
  async function changeMasterPassword(oldPw: string, newPw: string, overrideCanary?: Record<string, unknown>): Promise<boolean> {
    if (newPw.length < 8) return false
    const canaryData = await _getCanaryData() as Record<string, unknown> | null
    if (!canaryData?.canary || !canaryData?.salt) return false

    // ── 步骤 2：派生 oldKey ──
    // 已 unlock：复用全局 cryptoKey（省旧密码一步），但仍 verifyCanary 校验与当前 canary 一致
    let oldKey: CryptoKey
    if (e2eStore.isUnlocked && e2eStore.cryptoKey) {
      oldKey = e2eStore.cryptoKey as CryptoKey
      const verified = await verifyCanary(canaryData.canary as string, oldKey)
      if (!verified) return false
    } else {
      if (!oldPw) return false
      const oldIt = typeof canaryData.it === 'number' ? canaryData.it : PBKDF2_DEFAULT_ITERATIONS
      const oldSalt = _toSaltBytes(canaryData.salt)
      const derived = await deriveKey(oldPw, oldSalt, oldIt)
      if (!(await verifyCanary(canaryData.canary as string, derived))) return false
      oldKey = derived
    }

    // ── 步骤 3：派生 newKey（局部，未设进 cryptoKey）──
    // 跟随迁移（overrideCanary）复用云端 canary 的 salt/it → 派生 key 与其他设备完全一致；
    // 常规改密则随机新 salt。
    const newSalt = overrideCanary
      ? new Uint8Array(overrideCanary.salt as number[])
      : crypto.getRandomValues(new Uint8Array(32))
    const newIt = overrideCanary
      ? (typeof overrideCanary.it === 'number' ? overrideCanary.it : PBKDF2_DEFAULT_ITERATIONS)
      : PBKDF2_ITERATIONS
    const newKey = await deriveKey(newPw, newSalt, newIt)

    // ── 步骤 4：内存浅克隆四数组并重加密到「目标态副本」──
    // 目标态规则（与现有 push 链路对齐，避免双重加密）：
    //  - username/name/notes（ENCRYPT_FIELDS ∪ LEGACY_DECRYPT_FIELDS）：存「明文」（push 时
    //    syncPush encryptItem(newKey) 只加密 username；name/notes 走 legacy 明文迁移）
    //  - password：存 newKey 加密的 EncryptedPassword 对象（不在 ENCRYPT_FIELDS，push 不经 encryptItem，
    //    _serializePassword 仅重组三段串上传，故必须在内存就上锁成对象）
    //  - category/attribute：ENCRYPT_FIELDS 空，仅 bump updatedAt
    // 全部 bump updatedAt=now（否则 push 后远端 isRemoteNewer=false → skip → 迁移静默失败）
    const ds = useDataStore()
    const now = Date.now()
    const takeSnapshot = () => ({
      bookmarks: ds.bookmarks.slice(),
      siblingGroups: ds.siblingGroups.slice(),
      categories: ds.categories.slice(),
      customAttributes: ds.customAttributes.slice(),
    })
    type Snapshot = ReturnType<typeof takeSnapshot>
    // 快照指纹（元素引用 + id:updatedAt）：步骤 4 是一长串 await（逐字段 AES 解/加），
    // 期间用户仍可编辑（本地 CRUD 不受同步锁约束）。提交前指纹不一致 → 本轮作废重算，
    // 否则步骤 6 整表覆盖会把这段时间内的新增 / 修改静默抹掉（lost update）。
    const fingerprint = (snap: Snapshot): string[] =>
      [snap.bookmarks, snap.siblingGroups, snap.categories, snap.customAttributes].flatMap(arr =>
        (arr as Array<{ id: string; updatedAt?: unknown }>).map(it => `${it.id}:${String(it.updatedAt ?? '')}`))
    const snapshotUnchanged = (snap: Snapshot, fp: string[]): boolean => {
      const cur = takeSnapshot()
      const sameRefs = (['bookmarks', 'siblingGroups', 'categories', 'customAttributes'] as const).every(k => {
        const a = cur[k] as unknown[]
        const b = snap[k] as unknown[]
        return a.length === b.length && a.every((x, i) => x === b[i])
      })
      if (!sameRefs) return false
      const curFp = fingerprint(cur)
      return curFp.length === fp.length && curFp.every((x, i) => x === fp[i])
    }
    let origSnapshot: Snapshot = takeSnapshot() // 步骤 7 回滚用；锁内每轮重取

    const reencryptFieldToPlain = async (v: string): Promise<string> => {
      if (typeof v !== 'string' || !v) return v
      if (!isThreePartCipher(v)) return v // 明文原样
      const plain = await decryptForDisplay(v, oldKey)
      return plain === '' ? v : plain // 三段但 oldKey 解不开（脏数据）→ 保留原串
    }

    const reencryptPassword = async (p: unknown): Promise<unknown> => {
      if (p == null) return p
      // EncryptedPassword 对象 → 重组三段串 → oldKey 解 → newKey 加 → 拆回新对象
      if (typeof p === 'object' && (p as { encrypted?: boolean }).encrypted === true) {
        const ep = p as { salt?: string; iv?: string; data?: string }
        if (ep.salt && ep.iv && ep.data) {
          const cipher = `${ep.salt}.${ep.iv}.${ep.data}`
          const plain = await decryptForDisplay(cipher, oldKey)
          if (plain === '') return p // oldKey 也解不开 → 保留原对象
          const newCipher = await encrypt(plain, newKey)
          const [salt, iv, data] = newCipher.split('.')
          return { encrypted: true, salt, iv, data }
        }
        return p
      }
      if (typeof p === 'string') {
        if (isThreePartCipher(p)) {
          const plain = await decryptForDisplay(p, oldKey)
          if (plain === '') return p
          const newCipher = await encrypt(plain, newKey)
          const [salt, iv, data] = newCipher.split('.')
          return { encrypted: true, salt, iv, data }
        }
        // 旧 base64 / 明文 string：safeDecode 不需 key → newKey 上锁成对象
        const plain = safeDecodePassword(p)
        if (!plain) return p
        const newCipher = await encrypt(plain, newKey)
        const [salt, iv, data] = newCipher.split('.')
        return { encrypted: true, salt, iv, data }
      }
      return p
    }

    // 步骤 4 产物：目标态四数组。build 失败返回 null（store/IDB/canary 全未动，零损失）
    type Target = {
      bookmarks: Array<Record<string, unknown>>
      siblingGroups: Array<Record<string, unknown>>
      categories: Array<Record<string, unknown>>
      customAttributes: Array<Record<string, unknown>>
    }
    const buildTarget = async (snap: Snapshot): Promise<Target | null> => {
      try {
        const bookmarks = await Promise.all(snap.bookmarks.map(async b => {
          const nb: Record<string, unknown> = { ...b }
          nb.title = await reencryptFieldToPlain(b.title as string)
          nb.url = await reencryptFieldToPlain(b.url as string)
          nb.username = await reencryptFieldToPlain(b.username as string)
          nb.notes = await reencryptFieldToPlain(b.notes as string)
          if (b.password != null && b.password !== '') nb.password = await reencryptPassword(b.password)
          nb.updatedAt = now
          return nb
        }))
        const siblingGroups = await Promise.all(snap.siblingGroups.map(async g => {
          const ng: Record<string, unknown> = { ...g }
          ng.name = await reencryptFieldToPlain(g.name as string)
          ng.notes = await reencryptFieldToPlain(g.notes as string)
          ng.updatedAt = now
          return ng
        }))
        const categories = await Promise.all(snap.categories.map(async c => {
          const nc: Record<string, unknown> = { ...c }
          nc.name = await reencryptFieldToPlain(c.name as string)
          nc.updatedAt = now
          return nc
        }))
        const customAttributes = await Promise.all(snap.customAttributes.map(async a => {
          const na: Record<string, unknown> = { ...a }
          na.name = await reencryptFieldToPlain(a.name as string)
          na.updatedAt = now
          return na
        }))
        return { bookmarks, siblingGroups, categories, customAttributes }
      } catch {
        return null
      }
    }

    // 新 canaryData（步骤 7.5 写入）：无条件覆盖——即便后续 push 部分失败也必须覆盖，
    // 否则本机下次 unlock 用旧 canary 派生旧 key，解不开已落盘的新 key 密码对象。
    const buildNewCanaryData = (newCanary: string): Record<string, unknown> => overrideCanary
      // 跟随迁移：云端 canary 原样覆盖（含 prev_* 等全部字段），保证多设备 canaryData 完全一致
      //（_sameCanary 按 canary+salt 对比，不一致会被误报为多设备冲突）。
      ? { ...overrideCanary }
      : {
        canary: newCanary,
        salt: Array.from(newSalt),
        it: newIt,
        // prev_* 记录旧 canary：标记「这是主密码升级」供其他设备 detect 出 upgraded 场景
        //（走跟随迁移而非误判为多设备冲突），并保留旧派生参数供其他设备派生旧 key 解本机数据。
        prev_canary: canaryData.canary,
        prev_salt: canaryData.salt,
        prev_it: canaryData.it,
        // recovery_* 全部复用旧值（changeMasterPassword 不改 recovery key）
        recovery_canary: canaryData.recovery_canary,
        recovery_salt: canaryData.recovery_salt,
        recovery_it: canaryData.recovery_it,
      }
    let canaryOk = false

    // 2026-11-29 红队：步骤 4~8 全程持有 linkvault-sync 锁。
    // 旧实现只在步骤 8 内部才拿锁，步骤 4~7 期间（数秒：逐字段解密/重加密 + IDB 落盘）
    // pull / Realtime 照常合并：① 合并进 store 的远端变更随即被步骤 6 整表覆盖丢失；
    // ② 步骤 5 切到 newKey 后到步骤 6 之间合并进来的旧 key 密文，newKey 解不开、残留
    //    三段密文，又没经过步骤 4 的 oldKey 解密，步骤 8 整行 upsert 后在新 key 下永久不可解。
    // 锁内调用 _reencryptCloudPush({ lockHeld: true })：Web Locks 不可重入，不能再套 withLock。
    const committed = await withLock('linkvault-sync', async (): Promise<boolean> => {
      // ── 步骤 4：重加密到「目标态副本」；快照在 await 期间被本地编辑改动则重算（最多 3 轮）──
      let target: Target | null = null
      for (let attempt = 0; attempt < 3; attempt++) {
        origSnapshot = takeSnapshot()
        const fp = fingerprint(origSnapshot)
        const built = await buildTarget(origSnapshot)
        if (!built) return false
        if (snapshotUnchanged(origSnapshot, fp)) { target = built; break }
      }
      // 3 轮仍追不上本地编辑（极端高频写入）：放弃本次改密，旧 key / 旧数据原样保留
      if (!target) return false

      // ── 步骤 5：提前切全局 key 为 newKey，为步骤 8 push 时 encryptItem 用 newKey ──
      // 此处尚未 mutate store，失败回滚只需 _setKey(oldKey)（store 仍是旧态）
      // 步骤 5~6 之间无 await：快照校验通过后同步提交，不再给本地编辑插入的窗口
      _setKey(newKey)

      // ── 步骤 6：commit 目标态副本进 store（直接 mutate，绕 CRUD/历史/回声，对齐 decryptStoreItems）──
      ds.bookmarks = target.bookmarks as never
      ds.siblingGroups = target.siblingGroups as never
      ds.categories = target.categories as never
      ds.customAttributes = target.customAttributes as never
      ds._syncMaps()
      ds._bumpSearchVersion()
      _cancelPendingHist()

      // ── 步骤 7：落 IDB（内存是明文+password 对象，与现有架构一致）──
      // flushSaveAppData 内部 _dataSnapshot + safeParse + saveData
      const flushed = await flushSaveAppData()
      if (!flushed) {
        // IDB 写失败：回滚 _setKey(oldKey) + store 还原原引用 + 重建索引
        _setKey(oldKey)
        ds.bookmarks = origSnapshot.bookmarks as never
        ds.siblingGroups = origSnapshot.siblingGroups as never
        ds.categories = origSnapshot.categories as never
        ds.customAttributes = origSnapshot.customAttributes as never
        ds._syncMaps()
        return false
      }

      // ── 步骤 7.5：IDB 落盘成功后**立刻**覆盖 canaryData（2026-12-06 万级压测）──
      // 旧实现把 canary 写在步骤 8（全量推云）之后：万级数据推云要数分钟，期间关页/崩溃/
      // 断电 → IDB 已是新 key 的 EncryptedPassword 对象，canary 却仍是旧值 → 重开后旧密码
      // 能验 canary 却解不开密码、新密码验不过 canary，本地密码永久不可读（中断窗口 = 推送时长）。
      // 前移后窗口缩到「flush 返回 → 本地 canary 同步写入」之间的一次 await，且 push 失败仍覆盖
      // canary 的既有语义不变（推送失败的 op 留队列，重试时用的就是新 key）。
      canaryOk = await _saveCanaryData(buildNewCanaryData(await generateCanary(newKey)))

      // ── 步骤 8：push 覆盖云端（整行 upsert，带新 updatedAt 覆盖远端旧密文）──
      // 缺陷#3：_reencryptCloudPush 抛异常时绝不能跳过步骤 9 的 canary 覆盖——本地/IDB
      // 已是新 key，若 canary 仍停在旧值，下次 unlock 用旧 canary 派生旧 key 验证失败 →
      // 全库永久不可解。对齐 setupMasterPassword 的 try/catch 写法：push 异常仅告警并
      // 标记可重试，步骤 9 的 canary 写入是必经路径（保留「push 部分失败也覆盖」语义）。
      try {
        const pushed = await _reencryptCloudPush({ lockHeld: true })
        if (!pushed) {
          console.warn('[e2e] 改主密码后数据重加密推云未完成：已保留队列，待下次同步重试')
        }
      } catch (e) {
        console.warn('[e2e] 改主密码后数据重加密推云异常，标记可重试:', e)
        // 异常路径 pushFromQueue 可能未跑到，显式置 error 态确保有可重试标记
        const syncStore = useSyncStore()
        syncStore.setSyncStatus('error')
        syncStore.setSyncError('E2E 改主密码后存量数据重加密待重试')
      }
      return true
    })
    if (!committed) return false

    // ── 步骤 9：canaryData 已在步骤 7.5（落盘后、推云前）覆盖；此处只处理云端写入结果 ──
    if (!canaryOk) {
      // 本地 canary 已写（_saveCanaryData 总先写本地），本机可用；云端写失败 → 置
      // cloudCanaryStale：其他设备凭旧 canary/旧主密码能验通却解不开本设备 push 的新 key
      // 密文，业务数据对它们永久不可读。UI 读此标记给强提示，引导在其他设备用 Recovery
      // Key 走 resetWithRecoveryKey（清空重建空库），把"永久丢失卡死"降级为"需重置"。
      e2eStore.setCloudCanaryStale(true)
      console.warn('[e2e] canaryData 云端写入失败：本机可用，其他设备主密码需用 Recovery Key 重置')
    } else {
      e2eStore.setCloudCanaryStale(false)
    }

    try {
      await biometric.removeBiometric()
      e2eStore.setBiometricEnrolled(false)
    } catch { /* ignore */ }

    return true
  }

  /**
   * 跟随其他设备的主密码修改（多设备「同步修改」）。
   * 前置：云端 canary 带 prev_*（设备 A 改过主密码）且本机本地 canary 仍是旧值。
   * 用本机旧主密码 + 本地旧 canary 派生 oldKey 解本机数据；用「云端新 canary 的 salt + 新主密码」
   * 派生与 A 完全一致的 newKey 重加密，canaryData 原样覆盖云端 → 本机与 A 用同一把 key，互通。
   * 失败返回 false（如云端无 prev_*、本地 canary 已丢）。
   */
  async function followMasterPasswordChange(oldPw: string, newPw: string): Promise<boolean> {
    const cloud = await _getCloudCanary()
    if (!cloud?.prev_canary || !cloud?.salt) return false
    return changeMasterPassword(oldPw, newPw, cloud)
  }

  // 重加密 push：unsubscribeRealtime + 暂停 autoSync + setReencrypting → 清旧队列防
  // 旧密文 op 复活 → 标全部 dirty+newIds（强制整行 upsert）→ enqueueDirtyAsOps + pushFromQueue
  // lockHeld：调用方已持有 linkvault-sync（changeMasterPassword 步骤 4~8），此处不得再
  // withLock（Web Locks 不可重入，会自锁死）。
  async function _reencryptCloudPush(opts: { lockHeld?: boolean } = {}): Promise<boolean> {
    const syncStore = useSyncStore()
    const ds = useDataStore()
    const userId = _getUserId()
    if (!userId) return true // 未登录：本地已够，无需 push

    const wasAutoSync = syncStore.autoSync
    syncStore.setAutoSync(false)
    syncStore.setReencrypting(true)
    unsubscribeRealtime()

    let result = false
    try {
      await clearAllSyncOps()
      _clearAllPendingSync()
      // 标全部 id dirty + newIds：强制走整行 upsert（syncPush L215 isNew||!changedFields），
      // 带 bumped updatedAt 覆盖远端旧密文行。不写 _changedFields → 避开 partial patch
      for (const b of ds.bookmarks) { ds._markDirty(b.id); ds._newIds.add(b.id) }
      for (const g of ds.siblingGroups) { ds._markDirty(g.id); ds._newIds.add(g.id) }
      for (const c of ds.categories) { ds._markDirty(c.id); ds._newIds.add(c.id) }
      for (const a of ds.customAttributes) { ds._markDirty(a.id); ds._newIds.add(a.id) }
      // 缺陷6：等 IDB 入队完成再 push，避免 op 未落盘即被 drain
      await enqueueDirtyAsOps()
      const pushed = opts.lockHeld
        ? await pushFromQueue()
        : await withLock('linkvault-sync', () => pushFromQueue())
      // pushed=false：失败 op 留 syncOps 队列下次 online 重试（幂等，无双重加密）
      // canary 在调用方（changeMasterPassword 步骤 9）无条件覆盖，避免本机 unlock 失败
      result = !!pushed
    } finally {
      syncStore.setReencrypting(false)
      syncStore.setAutoSync(wasAutoSync)
      // 无条件重生 Realtime 订阅：autoSync 只控制是否自动触发 sync，不决定是否订阅
      // Realtime。autoSync=false 的用户原本仍有订阅，unsubscribe 仅为防回声，结束必须恢复，
      // 否则该用户实时推送永久丢失直到 reload。
      subscribeRealtime(pullChanges)
    }
    return result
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
