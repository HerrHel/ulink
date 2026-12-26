/**
 * masterCanary.ts — 主密码校验数据的存取：本机 localStorage + 云端 user_security.master_canary
 *
 * 从 useE2E 拆出：上传加密内容前要先确认校验数据已在云端（否则其他设备打不开），
 * 推送模块因此也要用到这里，而它不能反过来引用 useE2E。
 */
import { ref } from 'vue'
import { useAuth } from './useAuth.js'
import { dbFrom } from '../../lib/dbApi.js'
import { useUIStore } from '../../stores/ui.js'
import { useE2EStore } from '../../stores/e2e.js'
import { safeGetItem, safeSetItem, safeRemoveItem, safeJsonParse } from '../../lib/storageSafe.js'
import { mergeLost, type MasterCanary } from '../../lib/masterKey.js'

const LOCAL_CANARY_KEY = 'lv_e2e_canary'

/** 云端「查询失败」的可见提示：绝不能把读不到当成云端没有，否则会覆盖掉真正的那份 */
export const canaryQueryError = ref<string | null>(null)

/** 还没找回的旧主密码份数（解锁后才数得出）；canaryRev 随本机校验数据变化，供界面重算 */
export const lostKeys = ref(0)
export const canaryRev = ref(0)

/** 清除可见提示：查询恢复时内部调用，亦供 UI 关闭提示 / 测试复位 */
export function clearCanaryQueryError(): void { canaryQueryError.value = null }

function _flagCanaryQueryError(where: string, detail?: unknown): void {
  canaryQueryError.value = '云端主密码状态读取失败，请检查网络后重试（已跳过本次同步/判定，未覆盖任何数据）'
  console.error(`[e2e] ${where}: 云端 canary 查询失败`, detail)
}

export function readLocalCanary(): MasterCanary | null {
  const obj = safeJsonParse<MasterCanary | null>(safeGetItem(LOCAL_CANARY_KEY), null)
  return obj && typeof obj === 'object' && typeof obj.canary === 'string' && Array.isArray(obj.salt) ? obj : null
}
export function writeLocalCanary(c: MasterCanary): boolean {
  const ok = safeSetItem(LOCAL_CANARY_KEY, JSON.stringify(c))
  canaryRev.value++
  return ok
}
export function removeLocalCanary(): void { safeRemoveItem(LOCAL_CANARY_KEY); canaryRev.value++ }

/** ok=false 表示查询失败；ok=true 且 canary=null 才是云端确实没有（或未登录） */
export async function getCloudCanary(where: string): Promise<{ ok: boolean; canary: MasterCanary | null }> {
  try {
    const userId = useAuth()?.user?.id
    if (!userId) return { ok: true, canary: null }
    const res = await Promise.resolve(dbFrom('user_security').select('master_canary').eq('user_id', userId).maybeSingle())
    if (res?.error) {
      _flagCanaryQueryError(where, res.error)
      return { ok: false, canary: null }
    }
    clearCanaryQueryError()
    return { ok: true, canary: (res?.data?.master_canary as MasterCanary) ?? null }
  } catch (e) {
    _flagCanaryQueryError(where, e)
    return { ok: false, canary: null }
  }
}

/** 整行写云端；c=null 用于撤回刚写入的一份 */
export async function saveCloudCanary(c: MasterCanary | null): Promise<boolean> {
  const userId = useAuth()?.user?.id
  if (!userId) return true
  try {
    const r = await dbFrom('user_security').upsert({ user_id: userId, master_canary: c }, { onConflict: 'user_id' })
    return !r?.error
  } catch {
    return false
  }
}

/** 两份校验数据是否同一把钥匙：校验串与派生盐一致 */
export function sameCanary(a: MasterCanary, b: MasterCanary): boolean {
  if (a.canary !== b.canary || !a.salt || !b.salt) return false
  const x = Object.values(a.salt), y = Object.values(b.salt)
  return x.length === y.length && x.every((v, i) => v === y[i])
}

/** 同一把钥匙的两份合并：钥匙串与待找回项取并集，不丢任何一端加进来的 */
export function mergeCanary(base: MasterCanary, other: MasterCanary): MasterCanary {
  const out = { ...other, ...base }
  const keys = [...new Set([...(base.keys ?? []), ...(other.keys ?? [])])]
  const lost = mergeLost(base.lost, other.lost)
  if (keys.length) out.keys = keys
  if (lost.length) out.lost = lost
  // 恢复密钥的三段是一套，只能整套取自同一份
  const { rk_pub, rk_priv, rk_key } = base.rk_priv ? base : other
  if (rk_priv) Object.assign(out, { rk_pub, rk_priv, rk_key })
  return out
}

/** 记下待上传：写本机成功才算数。base = 云端此刻应有的那一版 */
export function stageCanary(next: MasterCanary, prev: MasterCanary | null): boolean {
  return writeLocalCanary({ ...next, unsynced: { base: prev?.unsynced ? prev.unsynced.base : prev?.canary ?? null } })
}

type Carry = (cloud: MasterCanary, local: MasterCanary) => Promise<Partial<MasterCanary> | null>
let _carry: Carry | null = null
/** 由 e2eKeyOps 注册（解锁时才加载，不占首屏）；返回 null 表示手里没有钥匙 */
export const setRecoveryCarry = (fn: Carry) => { _carry = fn }

let _flushing: Promise<boolean> | null = null

/**
 * 把还没上云的校验数据补传上去。返回 false = 还没传成，此时不要上传加密内容：
 * 其他设备拿着旧校验数据打不开。其他设备另有改动时不覆盖，交给冲突弹窗，返回 true。
 */
export function flushPendingCanary(): Promise<boolean> {
  if (!readLocalCanary()?.unsynced || !useAuth()?.user?.id) return Promise.resolve(true)
  return _flushing ??= _flush().finally(() => { _flushing = null })
}

async function _flush(): Promise<boolean> {
  const uid = useAuth()?.user?.id
  const cloud = await getCloudCanary('flushPendingCanary')
  const local = readLocalCanary()
  if (!local?.unsynced) return true
  if (!cloud.ok || useAuth()?.user?.id !== uid) return false
  const same = !!cloud.canary && sameCanary(cloud.canary, local)
  if (cloud.canary && !same && cloud.canary.canary !== local.unsynced.base) return true
  const { unsynced: _, ...mine } = local
  const next = (same ? mergeCanary(mine as MasterCanary, cloud.canary!) : mine) as MasterCanary
  if (cloud.canary?.rk_priv && !next.rk_priv) {
    // 其他设备刚绑定了恢复密钥：要用手里的钥匙接过来，锁着时等解锁再传，不能盖掉
    const add = await _carry?.(cloud.canary, local)
    if (!add) return false
    Object.assign(next, add)
  }
  if (!(await saveCloudCanary(next))) return false
  // 上传期间又改过主密码：留着标记，下次再传
  const now = readLocalCanary()
  if (now && sameCanary(now, local) && JSON.stringify(now) === JSON.stringify(local)) writeLocalCanary(next)
  useE2EStore().setCloudCanaryStale(false)
  return true
}

let _prompted = false

/**
 * 现在能不能上传加密内容。其他设备改过主密码而本机还没跟上时，用旧钥匙加密的内容传上去那边打不开；
 * 查不到云端状态时同样先留在队列里。两边各设各的主密码、用户选择保留本机的，不拦。
 */
export async function canPushCipher(): Promise<boolean> {
  if (!readLocalCanary() || !useAuth()?.user?.id) return true
  if (!(await flushPendingCanary())) return false
  const { ok, canary: cloud } = await getCloudCanary('canPushCipher')
  if (!ok) return false
  const local = readLocalCanary()
  if (!local || (cloud && sameCanary(cloud, local))) return true
  if (!cloud) return saveCloudCanary(local)
  if (!cloud.prev_canary) return true
  if (!_prompted) {
    _prompted = true
    const ui = useUIStore()
    ui.modals.e2eCanaryConflict = true
    ui.modals.e2eCanaryConflictUpgraded = true
  }
  return false
}
