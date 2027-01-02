/**
 * 账号注销（自助清除）
 *
 * 流程：
 *   0) requestPurgeCode 发验证码到账号邮箱，用户输入后才能继续（服务端强制，见 account 云函数）
 *   1) account 云函数验签 + 核对验证码 → 删对象存储图片 → 删 PG 内全部数据
 *   2) 本机数据（IndexedDB + localStorage）清空
 *   3) 登出并刷新页面
 *
 * 账号记录本身（CloudBase auth 账号）由云函数用本次验证码换来的本人授权当场删除；
 * 没删成的（accountPendingDeletion）由运营方在 3 个工作日内人工删除，与法律文档口径一致。
 */
import { getApiToken } from '../../lib/authDriver.js'
import { edgeFnUrl } from '../../lib/cloudbase.js'
import { clearAllLocalData } from '../../stores/storage.js'
import { useAuthStore } from '../../stores/auth.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useVaultStore } from '../../stores/vault.js'
import { useDataStore } from '../../stores/data.js'
import { getSyncRemotePort } from './syncRemotePort.js'
import { dropStash, getDataOwner, GUEST_OWNER, readStash, requestReload } from '../../lib/dataOwner.js'
import { showConfirm, toast } from '../../lib/toast.js'
import { t } from '../../i18n/index.js'

export type AccountDeletionError = 'unauthorized' | 'network' | 'not_configured' | 'failed' | 'code_invalid' | 'rate_limited'

/** 注销验证码：证明此刻操作的是账号本人 */
export interface PurgeProof {
  email: string
  verificationId: string
  code: string
}

export interface AccountDeletionResult {
  ok: boolean
  error?: AccountDeletionError
  /** 云端数据是否已清除 */
  dataDeleted?: boolean
  /** 图片是否已全部删除；false 时由每日维护任务补删 */
  imagesComplete?: boolean
  /** 登录账号没能当场删掉，待人工删除 */
  accountPendingDeletion?: boolean
}

/** 本页正在注销 / 正在处理已注销账号：避免重复弹窗 */
let _purging = false
let _leaving = false
let _lastCheck: { uid: string; at: number; closed: Promise<boolean> } | null = null

/** 当前登录账号是否已注销；查不到（离线、数据库未升级）按未注销处理 */
async function isAccountClosed(): Promise<boolean> {
  try {
    const r = await getSyncRemotePort().isAccountClosed?.()
    return !!r && !r.error && r.data === true
  } catch {
    return false
  }
}

/** 清空本机属于该账号的数据：落盘的、内存里的、密钥 */
export async function wipeLocalAccount(uid: string): Promise<void> {
  // 现场是另一个账号的数据（换仓失败、尚未换仓）：只删自己的分仓，不能碰对方的
  const owner = getDataOwner()
  if (owner !== uid && owner !== GUEST_OWNER) {
    await dropStash(uid).catch(() => {})
    return
  }
  try {
    await clearAllLocalData()
  } catch {
    /* 清不干净也要继续登出，之后会重载页面 */
  }
  // 安全加固：立即归零内存中的 E2E/Vault 密钥与数据，杜绝页面重载前内存滞留
  try { useE2EStore().lock() } catch { /* ignore */ }
  try { useVaultStore().lock() } catch { /* ignore */ }
  try {
    const { useUndoStore } = await import('../../stores/undo.js')
    useUndoStore().clearAllStacks()
  } catch { /* ignore */ }
  try {
    const ds = useDataStore()
    ds.bookmarks = []
    ds.siblingGroups = []
    ds.categories = []
    ds.customAttributes = []
    ds._syncMaps()
    ds._searchIndexDirty = true
    ds._bumpSearchVersion()
  } catch { /* ignore */ }
  try {
    const { useEntitlement } = await import('./useEntitlement.js')
    useEntitlement().clear()
  } catch { /* ignore */ }
}

/**
 * 账号在别的设备上注销后，本机的登录态还在。返回 true 表示确已注销，调用方须停止同步。
 *
 * 先退出登录，再问用户要不要清空本机数据：这台设备上可能有从没上传过的内容（私密空间、
 * 未同步的修改），直接清空就找不回来了。选择保留时归属不变，之后登录别的账号会照常换仓隔离。
 * force：服务端刚以「已注销」拒绝写入时跳过一分钟内的查询缓存。
 */
export async function checkClosedAccount(uid: string, force = false): Promise<boolean> {
  if (_purging || _leaving) return _leaving
  // 一次启动会从多个入口核对，共用同一次查询
  if (force || _lastCheck?.uid !== uid || Date.now() - _lastCheck.at > 60_000) {
    _lastCheck = { uid, at: Date.now(), closed: isAccountClosed() }
  }
  if (!(await _lastCheck.closed)) return false
  const auth = useAuthStore()
  // 查询期间本页发起了注销、换了账号或已在处理
  if (_purging || _leaving || auth.user?.id !== uid) return _leaving
  _leaving = true
  try {
    await auth.signOut({ keepLocal: true })
    const live = getDataOwner() === uid
    if (!live && !(await readStash(uid).catch(() => null))) {
      toast(t('settings.accountClosed'), false)
      return true
    }
    if (!(await showConfirm(t('settings.accountClosedWipe'), true))) return true
    // 弹窗期间可能换了账号：只清仍属于已注销账号的那份
    if (getDataOwner() === uid) {
      await wipeLocalAccount(uid)
      requestReload()
    } else await dropStash(uid)
    return true
  } finally {
    _leaving = false
  }
}

/** 往账号邮箱发注销验证码 */
export async function requestPurgeCode(email: string): Promise<{ verificationId?: string; error?: AccountDeletionError }> {
  const endpoint = edgeFnUrl('account')
  if (!endpoint) return { error: 'not_configured' }
  const token = await getApiToken()
  if (!token) return { error: 'unauthorized' }
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'purge_code', email }),
      signal: AbortSignal.timeout(20000),
    })
    const body = (await res.json().catch(() => ({}))) as { verificationId?: string }
    if (res.ok && body.verificationId) return { verificationId: body.verificationId }
    return { error: res.status === 401 ? 'unauthorized' : res.status === 429 ? 'rate_limited' : 'failed' }
  } catch {
    return { error: 'network' }
  }
}

export async function purgeAccount(proof: PurgeProof): Promise<AccountDeletionResult> {
  const endpoint = edgeFnUrl('account')
  if (!endpoint) return { ok: false, error: 'not_configured' }

  const token = await getApiToken()
  if (!token) return { ok: false, error: 'unauthorized' }
  _purging = true
  try {
    return await _purge(endpoint, token, proof)
  } finally {
    _purging = false
  }
}

async function _purge(endpoint: string, token: string, proof: PurgeProof): Promise<AccountDeletionResult> {
  // 清本机时登录态可能已失效，先记下是谁
  const uid = useAuthStore().user?.id ?? getDataOwner()
  let result: AccountDeletionResult
  const abortCtrl = new AbortController()
  const timer = setTimeout(() => abortCtrl.abort(), 35000) // 云函数自身 30 秒超时，等它给出结果
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'purge', ...proof }),
      signal: abortCtrl.signal,
    })
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean
      dataDeleted?: boolean
      imagesComplete?: boolean
      accountPendingDeletion?: boolean
    }
    if (res.ok && body.ok === true) {
      result = {
        ok: true,
        dataDeleted: body.dataDeleted === true,
        imagesComplete: body.imagesComplete !== false,
        accountPendingDeletion: body.accountPendingDeletion === true,
      }
    } else if (res.status === 401) {
      result = { ok: false, error: 'unauthorized' }
    } else if (res.status === 403 || res.status === 429) {
      result = { ok: false, error: res.status === 403 ? 'code_invalid' : 'rate_limited' }
    } else {
      result = { ok: false, error: 'failed' }
    }
  } catch {
    result = { ok: false, error: 'network' }
  } finally {
    clearTimeout(timer)
  }

  // 没收到成功回执不代表没删：超时 / 断线时云端可能已经清完，以服务端登记为准
  if (!result.ok && result.error !== 'unauthorized' && await isAccountClosed()) {
    result = { ok: true, dataDeleted: true, imagesComplete: false, accountPendingDeletion: true }
  }
  if (!result.ok) return result

  // 云端已清 → 本机也清干净，避免下次登录把旧数据拉回来
  await wipeLocalAccount(uid)
  try {
    await useAuthStore().signOut()
  } catch {
    /* ignore */
  }
  return result
}
