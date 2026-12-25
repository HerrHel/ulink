/**
 * syncPending — in-flight 同步 id 集合（H3）
 *
 * drain dirty 入队后、op 真正 push 成功前，远端 newer 应转 conflict 而非静默 assign。
 */
import { safeGetItem, safeSetItem } from '../../lib/storageSafe.js'

const _pendingSyncIds = new Set<string>()

/**
 * 队列快照：上面的集合只在内存里，刷新页面即丢，而 op 还在 IDB 队列里没上云。
 * 每次拉取合并前按队列实况整体替换（不并入 _pendingSyncIds：多标签页共用队列，
 * 别的标签页推完不会来清本页的标记，并进去就再也放不掉）。
 */
interface QueuedChange {
  deleting: boolean
  versions: Set<number>
  members: boolean
  notes: boolean
  /** 改过的字段；null = 整行写入，分不清改了什么 */
  fields: Set<string> | null
  /** 各字段首次改动前的指纹（lib/fieldBase.ts） */
  base: Record<string, string>
  /** 队列里要写的值：云端已是其中之一，说明是本机写进去的、只是还没出队 */
  sent: Array<Record<string, unknown>>
}
let _queued = new Map<string, QueuedChange>()

export function _setQueuedOps(ops: Iterable<{ action: string; table: string; itemId: string; data?: Record<string, unknown> | null }>): void {
  _queued = new Map()
  for (const op of ops) {
    const q = _queued.get(op.itemId) ?? {
      deleting: false, versions: new Set<number>(), members: false, notes: false, fields: new Set<string>(), base: {}, sent: [],
    }
    // 按入队顺序遍历，以最后一条为准
    q.deleting = op.action === 'delete'
    const v = Number(op.data?.updatedAt)
    if (v) q.versions.add(v)
    if (op.data) {
      const changed = op.data._changedFields
      if (op.data._isNew || !Array.isArray(changed)) q.fields = null
      else for (const f of changed) q.fields?.add(f)
      // 先入队的更早，才是与云端一致的基准
      q.base = { ...(op.data._base as Record<string, string> | undefined), ...q.base }
      q.sent.push(op.data)
    }
    if (op.table === 'sibling_groups') {
      if (carriesField(op.data, 'bookmarkIds')) q.members = true
      if (carriesField(op.data, 'notes')) q.notes = true
    }
    _queued.set(op.itemId, q)
  }
}

/** 该 op 是否会写某个字段（整行，或局部更新里含它） */
export function carriesField(data: Record<string, unknown> | null | undefined, field: string): boolean {
  const fields = data?._changedFields
  return !!data && (!!data._isNew || !Array.isArray(fields) || fields.includes(field))
}

export function _queuedChange(id: string): QueuedChange | undefined {
  return _queued.get(id)
}

export function _isQueuedMembers(id: string): boolean {
  return !!_queued.get(id)?.members
}

export function _isQueuedNotes(id: string): boolean {
  return !!_queued.get(id)?.notes
}

/** 队列里最后一步是彻底删除：云端那行只是还没删到，不能重新插回本地 */
export function _isQueuedDelete(id: string): boolean {
  return !!_queued.get(id)?.deleting
}

/** 云端这一版就是本机队列里的写入（已写进云端、尚未出队就刷新），不是他端修改 */
export function _isQueuedVersion(id: string, updatedAt?: number): boolean {
  return !!updatedAt && !!_queued.get(id)?.versions.has(updatedAt)
}

// ── 「该账号在本机完成过拉取」标记 ──
// lastSyncAt 只在内存里，刷新后归 0，与首次登录无法区分：首次登录不判冲突（本地数据尚未上云），
// 刷新后却必须判。值为账号 id；键随账号换仓（dataOwner.ACCOUNT_SCOPED_KEYS），登出不清。
const SYNC_BASELINE_KEY = 'lv_sync_baseline'

export function markSyncBaseline(userId: string): void {
  if (!hasSyncBaseline(userId)) safeSetItem(SYNC_BASELINE_KEY, userId)
}

export function hasSyncBaseline(userId: string | null | undefined): boolean {
  return !!userId && safeGetItem(SYNC_BASELINE_KEY) === userId
}

export function _isPendingSync(id: string): boolean {
  return _pendingSyncIds.has(id) || _queued.has(id)
}

export function _markPendingSync(ids: Iterable<string>): void {
  for (const id of ids) { _pendingSyncIds.add(id); _inQueue.delete(id) }
}

/** 已确认写进队列的 pending。队列由各标签页共用：别的标签页替本页推完出队时，本页的 pending 要跟着放掉 */
const _inQueue = new Map<string, object>()
export function _confirmQueued(ids: Iterable<string>): void {
  const token = {}
  for (const id of ids) _inQueue.set(id, token)
}

/** 读队列并更新快照；读取失败时抛错（当成空队列会用云端旧值盖掉没上云的修改） */
export async function _refreshQueued<T extends { itemId: string; action: string; table: string; data?: Record<string, unknown> | null }>(
  drain: () => Promise<T[] & { failed?: boolean }>,
): Promise<T[]> {
  const before = [..._inQueue]
  const ops = await drain()
  if (ops.failed) throw new Error('本机同步队列读取失败')
  _setQueuedOps(ops)
  for (const [id, token] of before) {
    if (_queued.has(id) || _inQueue.get(id) !== token) continue
    _pendingSyncIds.delete(id)
    _inQueue.delete(id)
  }
  return ops
}

// ── 本机最近写进云端的值 ──
// 推送时会带上比入队快照更新的笔记，之后的编辑记下的「改动前」就与云端对不上，
// 会把自己刚写的内容当成他端修改。这里记住写过什么，云端仍是它就不算他端改动。
const _written = new Map<string, Record<string, string>>()
export function _noteWritten(id: string, values: Record<string, string>): void {
  _written.set(id, { ..._written.get(id), ...values })
}
/** 云端现值是否就是本机写的；一旦不是（他端改过），该项记录作废 */
export function _isOwnWrite(id: string, field: string, hash: string): boolean {
  const w = _written.get(id)
  if (!w || w[field] === undefined) return false
  if (w[field] === hash) return true
  delete w[field]
  return false
}
export const _writtenHash = (id: string, field: string): string | undefined => _written.get(id)?.[field]
export const _writtenFields = (id: string): string[] => Object.keys(_written.get(id) ?? {})

export function _clearPendingSync(ids: Iterable<string>): void {
  for (const id of ids) {
    _pendingSyncIds.delete(id)
    _queued.delete(id)
    _inQueue.delete(id)
  }
}

/**
 * 清空全部 in-flight pending id（登出/切账号时调用）。
 * 审计 R1：登出不清 _pendingSyncIds 致旧账号残留 pending 标记跨账号串留，与 IDB syncOps
 * 残留 op 一起在 B 登录 initialSync 时被推到 B 云端。登出需一并清队列与 pending 标记。
 */
export function _clearAllPendingSync(): void {
  _pendingSyncIds.clear()
  _queued.clear()
  _inQueue.clear()
  _written.clear()
}

/** 测试专用：模拟已 drain 待推送；beforeEach 需 clear */
export const __testPendingSync = {
  add: (id: string) => _pendingSyncIds.add(id),
  clear: () => _clearAllPendingSync(),
  /** 单测断言用：死信 clear 后应 false */
  has: (id: string) => _pendingSyncIds.has(id),
  delete: (id: string) => _pendingSyncIds.delete(id),
}

// ── 死信 delete 墓碑（补偿队列）────────────────────────────────────
// delete op 达重试上限被物理出队后，本地已无该实体，常规 _enqueueMissingToCloud
// 无法为它补推；而云端若仍存活该行，fullSync/pull 会把删除项插回本地（删除复活）。
// 因此把「本地已彻底删除、但 DELETE 尚未成功上云」的 id 持久化，用于：
//   1) resync/initial/full/online 时重新入队；
//   2) pull 合并时跳过远端对应行，直到 DELETE 真正成功。
export interface DeadDeleteEntry {
  table: string
  itemId: string
  ts: number
}

const DEAD_DELETES_KEY = 'lv_sync_dead_deletes'
const MAX_DEAD_DELETES = 1000
const DEAD_DELETE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
// pull 会对每条远端行调用 isDeadDelete；不能每行都 JSON.parse 一次 localStorage。
// 短 TTL 缓存兼顾「跨标签页写入」与主线程开销（同一次 pull 内只解析一次）。
let _deadDeletesCache: DeadDeleteEntry[] | null = null
let _deadDeletesCacheAt = 0
const DEAD_DELETES_CACHE_MS = 2000

function _readDeadDeletes(): DeadDeleteEntry[] {
  if (_deadDeletesCache && Date.now() - _deadDeletesCacheAt < DEAD_DELETES_CACHE_MS) {
    return _deadDeletesCache
  }
  try {
    const raw = safeGetItem(DEAD_DELETES_KEY)
    if (!raw) {
      _deadDeletesCache = []
      _deadDeletesCacheAt = Date.now()
      return _deadDeletesCache
    }
    const list = JSON.parse(raw)
    if (!Array.isArray(list)) {
      _deadDeletesCache = []
      _deadDeletesCacheAt = Date.now()
      return _deadDeletesCache
    }
    const now = Date.now()
    _deadDeletesCache = list.filter((d): d is DeadDeleteEntry =>
      !!d && typeof d.table === 'string' && typeof d.itemId === 'string' &&
      typeof d.ts === 'number' && now - d.ts < DEAD_DELETE_MAX_AGE_MS,
    )
    _deadDeletesCacheAt = Date.now()
    return _deadDeletesCache
  } catch {
    return []
  }
}

function _writeDeadDeletes(list: DeadDeleteEntry[]): void {
  const capped = list.slice(-MAX_DEAD_DELETES)
  _deadDeletesCache = capped
  _deadDeletesCacheAt = Date.now()
  safeSetItem(DEAD_DELETES_KEY, JSON.stringify(capped))
}

export function rememberDeadDelete(table: string, itemId: string): void {
  if (!table || !itemId) return
  const list = _readDeadDeletes().filter((d) => !(d.table === table && d.itemId === itemId))
  list.push({ table, itemId, ts: Date.now() })
  _writeDeadDeletes(list)
}

export function forgetDeadDelete(table: string, itemId: string): void {
  if (!table || !itemId) return
  _writeDeadDeletes(_readDeadDeletes().filter((d) => !(d.table === table && d.itemId === itemId)))
}

export function isDeadDelete(table: string, itemId: string): boolean {
  return _readDeadDeletes().some((d) => d.table === table && d.itemId === itemId)
}

/** 换账号/登出：清死信墓碑（含 2s 内存缓存），防 A 的墓碑被 B 用新 userId 推上云 */
export function clearAllDeadDeletes(): void {
  _writeDeadDeletes([])
}

export function listDeadDeletes(): DeadDeleteEntry[] {
  const list = _readDeadDeletes()
  _writeDeadDeletes(list)
  return list
}

// ── 非 delete 死信（upsert）补偿记录（#10）──────────────────────────────
// delete 死信走上面的 rememberDeadDelete（本地已无该实体，pull 需跳过远端行）。
// 非 delete（upsert）死信不同：本地实体仍在、只是本轮编辑推送失败出队，dirty 已被
// drain 清空。若不持久化，clearAllSyncOps()（熔断恢复/重建队列）后 _enqueueMissingToCloud
// 见「云端已有该 id 且本地非 dirty」判 false，这条领先远端的本地新值永久分叉、补不回来。
// 故独立记录（不与 delete 墓碑共用 key/语义，避免 pull 误把存活行当已删跳过），
// 由 _enqueueMissingToCloud 据此补推；push 成功后 forget。
const DEAD_UPSERTS_KEY = 'lv_sync_dead_upserts'
const MAX_DEAD_UPSERTS = 1000
const DEAD_UPSERT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

export interface DeadUpsertEntry {
  table: string
  itemId: string
  /** 死信产生时本地项的 updatedAt（补推时判断本地值是否仍领先） */
  updatedAt: number
  ts: number
}

let _deadUpsertsCache: DeadUpsertEntry[] | null = null
let _deadUpsertsCacheAt = 0
const DEAD_UPSERTS_CACHE_MS = 2000

function _readDeadUpserts(): DeadUpsertEntry[] {
  if (_deadUpsertsCache && Date.now() - _deadUpsertsCacheAt < DEAD_UPSERTS_CACHE_MS) {
    return _deadUpsertsCache
  }
  try {
    const raw = safeGetItem(DEAD_UPSERTS_KEY)
    if (!raw) {
      _deadUpsertsCache = []
      _deadUpsertsCacheAt = Date.now()
      return _deadUpsertsCache
    }
    const list = JSON.parse(raw)
    if (!Array.isArray(list)) {
      _deadUpsertsCache = []
      _deadUpsertsCacheAt = Date.now()
      return _deadUpsertsCache
    }
    const now = Date.now()
    _deadUpsertsCache = list.filter((d): d is DeadUpsertEntry =>
      !!d && typeof d.table === 'string' && typeof d.itemId === 'string' &&
      typeof d.updatedAt === 'number' && typeof d.ts === 'number' &&
      now - d.ts < DEAD_UPSERT_MAX_AGE_MS,
    )
    _deadUpsertsCacheAt = Date.now()
    return _deadUpsertsCache
  } catch {
    return []
  }
}

function _writeDeadUpserts(list: DeadUpsertEntry[]): void {
  const capped = list.slice(-MAX_DEAD_UPSERTS)
  _deadUpsertsCache = capped
  _deadUpsertsCacheAt = Date.now()
  safeSetItem(DEAD_UPSERTS_KEY, JSON.stringify(capped))
}

/** 记录一条非 delete 死信（幂等，同 key 覆盖） */
export function rememberDeadUpsert(table: string, itemId: string, updatedAt: number): void {
  if (!table || !itemId) return
  const list = _readDeadUpserts().filter((d) => !(d.table === table && d.itemId === itemId))
  list.push({ table, itemId, updatedAt, ts: Date.now() })
  _writeDeadUpserts(list)
}

/** 换账号/登出：清死信补推记录（含 2s 内存缓存），跨账号残留会误判本地值是否领先 */
export function clearAllDeadUpserts(): void {
  _writeDeadUpserts([])
}

/** 推送成功后清除死信 */
export function forgetDeadUpsert(table: string, itemId: string): void {
  if (!table || !itemId) return
  const before = _readDeadUpserts()
  if (!before.some((d) => d.table === table && d.itemId === itemId)) return
  _writeDeadUpserts(before.filter((d) => !(d.table === table && d.itemId === itemId)))
}

/**
 * 该 id 是否为「本地 updatedAt 领先云端却推送失败」的死信。
 * 仅当本地项 updatedAt 不早于死信记录（仍是那次未上云的编辑或之后的新编辑）时补推，
 * 避免本地已被远端覆盖/回滚到更旧值时误把旧值推回。
 */
export function isDeadUpsert(table: string, itemId: string, updatedAt: number): boolean {
  return _readDeadUpserts().some((d) =>
    d.table === table && d.itemId === itemId && updatedAt >= d.updatedAt,
  )
}

/** 测试专用：清空非 delete 死信（与 __testPendingSync / __resetSyncCircuit 同惯例） */
export function __resetDeadUpserts(): void {
  _deadUpsertsCache = []
  _deadUpsertsCacheAt = Date.now()
  safeSetItem(DEAD_UPSERTS_KEY, '[]')
}

/** 当前全部死信修改（只读使用） */
export function listDeadUpserts(): DeadUpsertEntry[] {
  return _readDeadUpserts()
}
