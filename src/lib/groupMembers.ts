/**
 * groupMembers — 组成员名单的三方合并
 *
 * 组成员整份存在 bookmarkIds 里。只看「本地」和「云端」两份名单，分不清「被移出」和
 * 「他端没见过」：取并集会让移出失效，取一方会丢掉另一方的添加。因此在本机首次改动名单时
 * 记下改动前的那份（= 与云端一致的基准），合并时只把本机真正加、减的成员作用到云端名单上。
 *
 * 不变量：没有基准 = 本机没有未上云的成员改动。推送成功或采用云端版本后清除。
 */
import { safeGetItem, safeSetItem, safeRemoveItem, safeJsonParse } from './storageSafe.js'
import { isWriteAllowed } from './dataOwner.js'

const K_GROUP_BASE = 'lv_sync_group_base'

type Bases = Record<string, string[]>

const read = (): Bases => safeJsonParse<Bases | null>(safeGetItem(K_GROUP_BASE), null) || {}

function write(bases: Bases): void {
  if (!isWriteAllowed()) return
  if (Object.keys(bases).length) safeSetItem(K_GROUP_BASE, JSON.stringify(bases))
  else safeRemoveItem(K_GROUP_BASE)
}

export function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i])
}

let _paused = false
/** 执行由云端触发的本机改动：其中的成员增减不是用户做的，不记基准 */
export function withoutGroupBase(fn: () => void): void {
  _paused = true
  try { fn() } finally { _paused = false }
}

/** 本机改动成员前调用；已有基准时不覆盖（连续多次改动共用第一份）。私密空间不同步，不记 */
export function recordGroupBase(space: string, id: string, prev: readonly string[], next: readonly string[]): void {
  if (_paused || space !== 'main' || sameMembers(prev, next)) return
  const bases = read()
  if (Array.isArray(bases[id])) return
  bases[id] = [...prev]
  write(bases)
}

export function getGroupBase(id: string): string[] | null {
  const base = read()[id]
  return Array.isArray(base) ? base : null
}

/** 云端名单已知为 cloud、本机为 local：一致则清除基准，否则以云端名单为新基准 */
export function settleGroupBase(id: string, cloud: readonly string[], local: readonly string[]): void {
  const bases = read()
  if (sameMembers(cloud, local)) {
    if (!bases[id]) return
    delete bases[id]
  } else bases[id] = [...cloud]
  write(bases)
}

export function clearGroupBases(): void {
  safeRemoveItem(K_GROUP_BASE)
}

/** 把 base → local 的增减作用到 remote 上；云端没动过时原样保留本机顺序 */
export function mergeMembers(base: readonly string[], local: readonly string[], remote: readonly string[]): string[] {
  if (sameMembers(base, remote)) return [...local]
  const inBase = new Set(base), inLocal = new Set(local), inRemote = new Set(remote)
  return [
    ...remote.filter(id => inLocal.has(id) || !inBase.has(id)),
    ...local.filter(id => !inBase.has(id) && !inRemote.has(id)),
  ]
}
