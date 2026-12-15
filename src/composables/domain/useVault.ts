/**
 * useVault.ts — 保险柜（私密空间）独立加密管理
 *
 * 与 useE2E 同构但解耦：保险柜有独立主密码 + 独立 canary + 独立派生密钥，
 * 与全局 E2E 完全独立。即便全局 E2E 被攻破，保险柜仍独立安全。
 *
 * 职责：
 * - 保险柜主密码设置/验证/缓存
 * - 保险柜 Recovery Key 生成与验证
 * - 独立加密密钥派生与管理（密钥缓存移至 vaultStore）
 *
 * 私密空间 = 一套独立本地数据集（linkvault_vault_v1），与主页互不可见。
 *
 * 加密 2.0（P1，2026-12-09，docs/VAULT_CLOUD_SYNC_DESIGN.md §2）：数据集本身在本机静态加密。
 * - 校验串升级为 v2：在原有 canary / salt / recovery_* 之外，增加 kid 与两份包装后的数据密钥
 *   wrapped_pw（密码派生的 KEK 包装）、wrapped_rk（恢复密钥派生的 KEK 包装）。
 * - 解锁 = 用密码解出 VDEK 放进 vaultStore（persist 经 vaultKeyRing 取用）；
 *   恢复密钥重置 = 用恢复密钥解出同一把 VDEK 再用新密码包装，**数据保留**（旧版重置后数据本就是明文才得以保留）。
 * - v1 校验串在首次密码解锁时就地升级；若云端已有其他设备升级好的 v2 且同一密码能解开，沿用那把 VDEK
 *   （多设备收敛，P2 上云需要）。v1 升级拿不到恢复密钥，wrapped_rk 缺失，解锁弹窗随后请用户补绑一次。
 * - 私密数据集里 username / password 仍是全局 E2E 密文（双层），不做特殊处理。
 */
import { computed } from 'vue'
import { useAuth } from './useAuth.js'
import { useVaultStore } from '../../stores/vault.js'
import { dbFrom } from '../../lib/dbApi.js'
import { deriveKey, generateCanary, verifyCanary, PBKDF2_ITERATIONS, PBKDF2_DEFAULT_ITERATIONS } from '../../crypto.js'
import { safeGetItem, safeSetItem, safeRemoveItem, safeJsonParse } from '../../lib/storageSafe.js'
import { useVaultBiometric } from './useVaultBiometric.js'
import { reportError } from '../../lib/errorReporter.js'
import {
  generateVdek, wrapVdek, unwrapVdek, unwrapVdekRaw, importVdek, isWrappedKey, isVaultEnvelope,
  encryptSnapshot, decryptSnapshot, type VaultDataKey, type WrappedKey,
} from '../../lib/vaultCrypto.js'
import * as persist from '../../stores/persist.js'
import { idbGet, idbSet } from '../../stores/storage.js'
import { STORAGE_KEY_VAULT } from '../../config/constants.js'

const LOCAL_CANARY_KEY = 'lv_vault_canary'
/** 私密数据集 IDB 键（与 stores/persist.ts 的 _keys.vault.idb 一致） */
const VAULT_IDB_KEY = 'linkvault_vault_v1'

// 层二 cancel token：组件层在 watch 负向分支调 vault.cancelSetup() 推进 _setupGen，
// setupVaultPassword/resetVaultWithRecoveryKey 在每个 await 后判 gen 一致跳过副作用。
let _setupGen = 0

// ── 本地 canary 读写（键独立于 lv_e2e_canary） ──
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
  // 契约消费：透传 safeSetItem 结果（配额满/禁写→false），供 _saveCanaryData 判定
  return safeSetItem(LOCAL_CANARY_KEY, JSON.stringify(canaryData))
}

function _removeLocalCanary() {
  safeRemoveItem(LOCAL_CANARY_KEY)
}

// ── Recovery Key 工具（与 useE2E 同实现） ──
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
 * 获取当前保险柜 canary data（含本地 + 云端读写切换）。
 * 登录用户的保险柜 canary 额外存 Supabase user_security.vault_canary 列用于多设备共享。
 * 与 useE2E 的 master_canary 列分离。
 */
function _getCanaryData(): Promise<Record<string, unknown> | null> {
  const local = _readLocalCanary()
  if (local) return Promise.resolve(local)
  try {
    const auth = useAuth()
    if (!auth || !auth.user) return Promise.resolve(null)
    const userId = auth.user?.id
    if (!userId) return Promise.resolve(null)
    return Promise.resolve(dbFrom('user_security')
      .select('vault_canary')
      .eq('user_id', userId)
      .maybeSingle())
      .then(res => res.data?.vault_canary as Record<string, unknown> ?? null)
      .catch(() => null)
  } catch {
    return Promise.resolve(null)
  }
}

async function _saveCanaryData(canaryData: Record<string, unknown>): Promise<boolean> {
  const localOk = _writeLocalCanary(canaryData)
  const auth = useAuth()
  const userId = auth?.user?.id
  if (!userId) return localOk
  try {
    const r = await dbFrom('user_security').upsert({
      user_id: userId,
      vault_canary: canaryData,
    }, { onConflict: 'user_id' })
    // 缺陷8：对齐 useE2E._saveCanaryData，本地 canary 写结果也要参与判定
    if (r?.error) _reportCanarySaveError(r.error)
    return !r?.error && localOk
  } catch (e) {
    _reportCanarySaveError(e)
    return false
  }
}

/**
 * 云端写失败必须上报：2026-12-09 发现线上 user_security 缺 vault_canary 列，已登录用户设置私密空间
 * 每次失败，但这里原先静默返回 false，error_logs 里没有任何记录。只报错误码与消息，不带 canary 内容。
 */
/** 只读云端校验串（忽略本地），v1 升级时用来判断其他设备是否已升级过 */
async function _getCloudCanary(): Promise<Record<string, unknown> | null> {
  try {
    const userId = useAuth()?.user?.id
    if (!userId) return null
    const res = await dbFrom('user_security').select('vault_canary').eq('user_id', userId).maybeSingle()
    const v = (res as { data?: { vault_canary?: unknown } | null })?.data?.vault_canary
    return v && typeof v === 'object' ? v as Record<string, unknown> : null
  } catch {
    return null
  }
}

/**
 * 本地优先保存：本地写成功即算成功，云端尽力（失败上报）。用于 v1→v2 就地升级与补绑恢复密钥——
 * P1 的数据只在本机，能否解开取决于本机校验串；云端稍后再推不影响本机可用性。
 */
async function _saveCanaryLocalFirst(canaryData: Record<string, unknown>): Promise<boolean> {
  if (!_writeLocalCanary(canaryData)) return false
  const userId = useAuth()?.user?.id
  if (userId) {
    try {
      const r = await dbFrom('user_security').upsert({ user_id: userId, vault_canary: canaryData }, { onConflict: 'user_id' })
      if (r?.error) _reportCanarySaveError(r.error)
    } catch (e) { _reportCanarySaveError(e) }
  }
  return true
}

type CanaryV2 = Record<string, unknown> & { v: 2; kid: string; wrapped_pw: WrappedKey; wrapped_rk?: WrappedKey }

function _isV2(c: Record<string, unknown> | null): c is CanaryV2 {
  return !!c && c.v === 2 && typeof c.kid === 'string' && c.kid.length > 0 && isWrappedKey(c.wrapped_pw)
}

function _itOf(v: unknown): number {
  return typeof v === 'number' ? v : PBKDF2_DEFAULT_ITERATIONS
}

/** 用新密码（+ 可选恢复密钥）为给定 VDEK 生成完整 v2 校验串 */
async function _buildCanaryV2(
  password: string, raw: Uint8Array, kid: string, recoveryKey?: string,
): Promise<{ canaryData: CanaryV2; kek: CryptoKey }> {
  const salt = crypto.getRandomValues(new Uint8Array(32))
  const it = PBKDF2_ITERATIONS
  const kek = await deriveKey(password, salt, it)
  const canaryData: CanaryV2 = {
    v: 2,
    kid,
    canary: await generateCanary(kek),
    salt: Array.from(salt),
    it,
    wrapped_pw: await wrapVdek(kek, raw, kid),
  }
  if (recoveryKey) {
    const rkSalt = crypto.getRandomValues(new Uint8Array(32))
    const rkIt = PBKDF2_ITERATIONS
    const rkKey = await deriveKey(_parseRecoveryKey(recoveryKey), rkSalt, rkIt)
    canaryData.recovery_canary = await generateCanary(rkKey)
    canaryData.recovery_salt = Array.from(rkSalt)
    canaryData.recovery_it = rkIt
    canaryData.wrapped_rk = await wrapVdek(rkKey, raw, kid)
  }
  return { canaryData, kek }
}

/**
 * 旧版明文私密数据就地加密（需已 setKey）：loadFromIDB 读到明文且有密钥时会自动以密文回写；
 * IDB 没有而 localStorage 有旧缓存时，读出后加密保存（保存成功会删掉 localStorage 明文）。
 * 失败只上报不抛：数据仍在原处，下次解锁会再试。
 */
async function _migrateLegacyVaultData(): Promise<void> {
  try {
    const fromIdb = await persist.loadFromIDB('vault')
    if (fromIdb) return
    if (safeGetItem(STORAGE_KEY_VAULT)) {
      const legacy = persist.loadFromLocalStorage('vault')
      await persist.saveData(legacy, 'vault')
    }
  } catch (e) {
    reportError({ message: `私密空间旧数据加密迁移失败：${(e as Error)?.name ?? 'Error'}`, component: 'vault' })
  }
}

function _reportCanarySaveError(err: unknown): void {
  const e = err as { code?: string; message?: string } | null
  reportError({
    message: `私密空间校验串写入云端失败：${e?.code ?? ''} ${e?.message ?? String(err)}`.trim(),
    component: 'vault',
  })
}


/** 必须证明手中的恢复密钥能解开当前数据密钥，不能仅检查勾选框。 */
export async function confirmVaultRecovery(uid: string, dk: VaultDataKey, recovery: string, guard: () => void) {
  const c = _readLocalCanary()
  if (!_isV2(c) || c.kid !== dk.kid || !isWrappedKey(c.wrapped_rk)) throw new Error('recovery')
  const probe = await encryptSnapshot(dk, true)
  async function verify(candidate: CanaryV2) {
    try {
      const rk = await deriveKey(_parseRecoveryKey(recovery.trim()), _toSaltBytes(candidate.recovery_salt), _itOf(candidate.recovery_it))
      const key = await unwrapVdek(rk, candidate.wrapped_rk!, candidate.kid)
      await decryptSnapshot(key, probe)
    } catch { throw new Error('recovery') }
  }
  await verify(c)
  guard()
  const res = await dbFrom('user_security').select('vault_canary').eq('user_id', uid).maybeSingle()
  guard()
  if (res.error) throw new Error('network')
  const cloud = res.data?.vault_canary
  if (cloud != null) {
    if (!_isV2(cloud) || cloud.kid !== dk.kid) throw new Error('mismatch')
    await verify(cloud)
    return
  }
  // 先离线建柜、后登录。仅补空值，不能覆盖另一设备刚创建的密钥。
  const written = await (res.data
    ? dbFrom('user_security').update({ vault_canary: c }).eq('user_id', uid).is('vault_canary', null)
    : dbFrom('user_security').insert({ user_id: uid, vault_canary: c }))
  if (written.error) throw new Error('network')
}

export function useVault() {
  const vaultStore = useVaultStore()
  const biometric = useVaultBiometric()
  const isVaultEnabled = computed(() => vaultStore.isVaultEnabled)
  const isVaultUnlocked = computed(() => vaultStore.isVaultUnlocked)
  const isVaultBiometricEnrolled = computed(() => vaultStore.isVaultBiometricEnrolled)

  /** 设置数据密钥到 Store（同步进 vaultKeyRing）并启动定时器 */
  function _setKey(dk: VaultDataKey) {
    vaultStore.setKey(dk)
    vaultStore.resetLockTimer()
  }

  /** 检查用户是否已设置保险柜主密码 */
  async function checkVaultStatus(): Promise<boolean> {
    const hasLocal = !!_readLocalCanary()
    if (hasLocal) { vaultStore.setEnabled(true); vaultStore.setBiometricEnrolled(biometric.isBiometricEnrolled()); return true }
    const data = await _getCanaryData()
    vaultStore.setEnabled(!!data)
    if (data) vaultStore.setBiometricEnrolled(biometric.isBiometricEnrolled())
    return isVaultEnabled.value
  }

  /** 生成 Recovery Key（在设置保险柜主密码前调用） */
  function generateRecoveryKey(): string {
    const raw = _generateRandomKey(24)
    return _formatRecoveryKey(raw)
  }

  /** 设置保险柜主密码（首次）：生成 VDEK、包装、保存 v2 校验串，并把旧版明文私密数据就地加密 */
  async function setupVaultPassword(password: string, recoveryKey?: string): Promise<boolean | 'cancelled'> {
    const gen = _setupGen
    const vdek = await generateVdek()
    if (gen !== _setupGen) return 'cancelled'
    let canaryData: CanaryV2
    try {
      canaryData = (await _buildCanaryV2(password, vdek.raw, vdek.kid, recoveryKey)).canaryData
    } finally {
      vdek.raw.fill(0)
    }
    if (gen !== _setupGen) return 'cancelled'

    const ok = await _saveCanaryData(canaryData)
    if (gen !== _setupGen) {
      _removeLocalCanary()
      return 'cancelled'
    }
    if (!ok) {
      _removeLocalCanary()
      return false
    }

    vaultStore.setEnabled(true)
    _setKey({ key: vdek.key, kid: vdek.kid })
    vaultStore.setUnlocked(true)
    vaultStore.initVisibilityLock()
    await _migrateLegacyVaultData()
    return true
  }

  /**
   * 使用 Recovery Key 重置保险柜主密码。
   * - v2 且有 wrapped_rk：用恢复密钥解出原 VDEK，用新密码重新包装 → 私密数据完整保留。
   * - 没有 wrapped_rk（v1 升级后尚未补绑恢复密钥）：原 VDEK 无法取回。本机若已有密文私密数据，
   *   未传 acceptDataLoss 时返回 'needs_data_loss_confirm' 由界面确认；确认后把旧密文挪到
   *   `linkvault_vault_v1.orphan.<时间戳>` 保留（不删除），以新 VDEK 开一个空私密空间。
   */
  async function resetVaultWithRecoveryKey(
    recoveryKey: string, newPassword: string, opts: { acceptDataLoss?: boolean } = {},
  ): Promise<boolean | 'cancelled' | 'needs_data_loss_confirm'> {
    const gen = _setupGen
    const canaryData = await _getCanaryData() as Record<string, unknown> | null
    if (!canaryData?.recovery_canary || !canaryData?.recovery_salt) return false
    if (gen !== _setupGen) return 'cancelled'

    const rkKey = await deriveKey(_parseRecoveryKey(recoveryKey), _toSaltBytes(canaryData.recovery_salt), _itOf(canaryData.recovery_it))
    const ok = await verifyCanary(canaryData.recovery_canary as string, rkKey)
    if (!ok) return false
    if (gen !== _setupGen) return 'cancelled'

    let raw: Uint8Array
    let kid: string
    let orphan: unknown = null
    if (_isV2(canaryData) && isWrappedKey(canaryData.wrapped_rk)) {
      try {
        raw = await unwrapVdekRaw(rkKey, canaryData.wrapped_rk, canaryData.kid)
      } catch {
        return false
      }
      kid = canaryData.kid
    } else {
      const existing = await idbGet(VAULT_IDB_KEY)
      if (isVaultEnvelope(existing)) {
        if (!opts.acceptDataLoss) return 'needs_data_loss_confirm'
        orphan = existing
      }
      const fresh = await generateVdek()
      raw = fresh.raw
      kid = fresh.kid
    }
    if (gen !== _setupGen) { raw.fill(0); return 'cancelled' }

    let nextCanary: CanaryV2
    let dk: VaultDataKey
    try {
      nextCanary = (await _buildCanaryV2(newPassword, raw, kid, recoveryKey)).canaryData
      dk = { key: await importVdek(raw), kid }
    } finally {
      raw.fill(0)
    }
    if (gen !== _setupGen) return 'cancelled'

    const prevLocalCanary = _readLocalCanary()
    const ok2 = await _saveCanaryData(nextCanary)
    if (gen !== _setupGen) {
      if (prevLocalCanary) _writeLocalCanary(prevLocalCanary)
      else _removeLocalCanary()
      return 'cancelled'
    }
    if (!ok2) {
      if (prevLocalCanary) _writeLocalCanary(prevLocalCanary)
      else _removeLocalCanary()
      return false
    }

    if (orphan) {
      // 旧密文挪到旁路键保留（以后若想起旧密码仍有机会取回），主键清空以免与新密钥不匹配
      await idbSet(`${VAULT_IDB_KEY}.orphan.${Date.now()}`, orphan)
      await idbSet(VAULT_IDB_KEY, null)
    }

    vaultStore.setEnabled(true)
    _setKey(dk)
    vaultStore.setUnlocked(true)
    vaultStore.initVisibilityLock()
    await biometric.removeBiometric()
    vaultStore.setBiometricEnrolled(false)
    await _migrateLegacyVaultData()
    return true
  }

  /**
   * v1 校验串就地升级为 v2（首次密码解锁时）。优先沿用云端已有的 v2（同一密码能解开时），
   * 否则生成新 VDEK，沿用原 salt / canary / recovery_*，wrapped_rk 留空待补绑。
   */
  async function _upgradeV1(password: string, kek: CryptoKey, v1: Record<string, unknown>): Promise<VaultDataKey | null> {
    const cloud = await _getCloudCanary()
    if (_isV2(cloud)) {
      try {
        const ck = await deriveKey(password, _toSaltBytes(cloud.salt), _itOf(cloud.it))
        if (await verifyCanary(cloud.canary as string, ck)) {
          const dk = await unwrapVdek(ck, cloud.wrapped_pw, cloud.kid)
          if (!_writeLocalCanary(cloud)) return null
          return dk
        }
      } catch { /* 云端 v2 解不开：退回本地新建 */ }
    }
    const vdek = await generateVdek()
    let next: CanaryV2
    try {
      next = { ...v1, v: 2, kid: vdek.kid, wrapped_pw: await wrapVdek(kek, vdek.raw, vdek.kid) } as CanaryV2
      delete next.wrapped_rk
    } finally {
      vdek.raw.fill(0)
    }
    if (!(await _saveCanaryLocalFirst(next))) return null
    return { key: vdek.key, kid: vdek.kid }
  }

  /** 解锁保险柜（验证密码 → 解出数据密钥；v1 校验串就地升级；旧明文数据就地加密） */
  async function unlockVault(password: string): Promise<boolean> {
    const uid = useAuth()?.user?.id
    let canaryData = await _getCanaryData() as Record<string, unknown> | null
    if (!canaryData || typeof canaryData.canary !== 'string') return false

    let kek = await deriveKey(password, _toSaltBytes(canaryData.salt), _itOf(canaryData.it))
    let refreshed = false
    if (!(await verifyCanary(canaryData.canary, kek))) {
      if (!uid || !_isV2(canaryData)) return false
      const cloud = await _getCloudCanary()
      if (!_isV2(cloud) || cloud.kid !== canaryData.kid || cloud.canary === canaryData.canary) return false
      kek = await deriveKey(password, _toSaltBytes(cloud.salt), _itOf(cloud.it))
      if (!(await verifyCanary(cloud.canary as string, kek))) return false
      canaryData = cloud
      refreshed = true
    }

    let dk: VaultDataKey | null
    if (_isV2(canaryData)) {
      try {
        dk = await unwrapVdek(kek, canaryData.wrapped_pw, canaryData.kid)
      } catch {
        reportError({ message: '私密空间数据密钥解包失败（校验串通过但包装体损坏）', component: 'vault' })
        return false
      }
      // 本机只有云端校验串时把它钉到本地：之后云端被别的设备改写也不影响本机密文的配对
      if (uid !== useAuth()?.user?.id) return false
      if (refreshed || !_readLocalCanary()) _writeLocalCanary(canaryData)
    } else {
      dk = await _upgradeV1(password, kek, canaryData)
      if (!dk) return false
    }

    // 解锁成功即证明 canary 存在（本地或云端），保险柜必然已启用，保证「已解锁 = 已启用」不变量
    vaultStore.setEnabled(true)
    _setKey(dk)
    vaultStore.setUnlocked(true)
    vaultStore.initVisibilityLock()
    await _migrateLegacyVaultData()
    return true
  }

  /** 是否需要补绑恢复密钥：v2 但缺 wrapped_rk，且当初设置过恢复密钥（有 recovery_canary） */
  async function needsRecoveryBinding(): Promise<boolean> {
    const c = _readLocalCanary()
    return _isV2(c) && !isWrappedKey(c.wrapped_rk) && typeof c.recovery_canary === 'string'
  }

  /**
   * 补绑恢复密钥：用密码解出 VDEK 原始字节，再用恢复密钥包装一份写回校验串。
   * 绑定后，忘记密码时用恢复密钥重置也能保留私密数据。返回 false = 密码或恢复密钥不对。
   */
  async function bindRecoveryKey(password: string, recoveryKey: string): Promise<boolean> {
    const c = _readLocalCanary()
    if (!_isV2(c) || typeof c.recovery_canary !== 'string' || !c.recovery_salt) return false
    const rkKey = await deriveKey(_parseRecoveryKey(recoveryKey), _toSaltBytes(c.recovery_salt), _itOf(c.recovery_it))
    if (!(await verifyCanary(c.recovery_canary, rkKey))) return false
    const kek = await deriveKey(password, _toSaltBytes(c.salt), _itOf(c.it))
    let raw: Uint8Array
    try {
      raw = await unwrapVdekRaw(kek, c.wrapped_pw, c.kid)
    } catch {
      return false
    }
    try {
      const next: CanaryV2 = { ...c, wrapped_rk: await wrapVdek(rkKey, raw, c.kid) }
      return await _saveCanaryLocalFirst(next)
    } finally {
      raw.fill(0)
    }
  }

  /** 锁定保险柜（清除内存中的密钥 + 停止所有定时器）。离开私密空间或超时时调用。 */
  function lockVault() {
    vaultStore.lock()
  }

  // ── 指纹解锁方法（Facade 转发 + Store 同步）──
  const isBiometricAvailableFn = biometric.isBiometricAvailable

  async function enrollBiometricFn(masterPassword: string): Promise<boolean> {
    const ok = await biometric.enrollBiometric(masterPassword)
    if (ok) vaultStore.setBiometricEnrolled(true)
    return ok
  }

  const unlockWithBiometricFn = biometric.unlockWithBiometric

  async function removeBiometricFn(): Promise<void> {
    await biometric.removeBiometric()
    vaultStore.setBiometricEnrolled(false)
  }

  return {
    isVaultEnabled, isVaultUnlocked, isVaultBiometricEnrolled,
    checkVaultStatus, generateRecoveryKey,
    setupVaultPassword, resetVaultWithRecoveryKey,
    unlockVault, lockVault,
    needsRecoveryBinding, bindRecoveryKey,
    isBiometricAvailable: isBiometricAvailableFn,
    enrollBiometric: enrollBiometricFn,
    unlockWithBiometric: unlockWithBiometricFn,
    removeBiometric: removeBiometricFn,
    // 层二 cancel token：组件层在 watch 负向分支调此函数推进 _setupGen，short circuit
    cancelSetup: () => { _setupGen++ },
  }
}
