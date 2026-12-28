/**
 * syncPush — 队列 drain → port upsert/update/delete
 *
 * 含 _mergeOps、RE-2 锁定敏感字段、per-op 成败、死信 MAX_PUSH_RETRIES。
 */
import { toRaw } from 'vue'
import { useDataStore } from '../../stores/data.js'
import { useSyncStore } from '../../stores/sync.js'
import { useUIStore } from '../../stores/ui.js'
import { useE2ECipher } from './e2eCipher.js'
import {
  enqueueSyncOps, drainSyncOps, removeSyncOps, updateSyncOpRetry, syncOpsCount,
  type SyncOp,
} from '../../stores/storage.js'
import type { EntityType, SiblingGroup } from '../../types.js'
import { fieldHash } from '../../lib/fieldBase.js'
import { toRemoteRow, camelToSnake } from './useSyncMapping.js'
// EntityType used by _opNeedsUnlock callers / ENCRYPT_FIELDS path
import { _saveHistory, _getUserId } from './useSyncHistory.js'
import { getSyncRemotePort, type SyncPortResult } from './syncRemotePort.js'
import { _markPendingSync, _clearPendingSync, rememberDeadDelete, forgetDeadDelete, listDeadDeletes,
  rememberDeadUpsert, forgetDeadUpsert, isDeadUpsert, listDeadUpserts, hasSyncBaseline, carriesField, _confirmQueued, _noteWritten, _writtenHash,
} from './syncPending.js'
// 死信修改记录放在 syncPending（首屏共享包）：合并与冲突模块要用，直接引本文件会把整条推送链拉进首屏
export { rememberDeadUpsert, forgetDeadUpsert, isDeadUpsert, clearAllDeadUpserts, __resetDeadUpserts, type DeadUpsertEntry } from './syncPending.js'
import { recordSyncFailure, recordSyncSuccess, classifySyncError } from './syncCircuit.js'
import { isBusy } from './syncTraffic.js'
import { canPushCipher, flushPendingCanary } from './masterCanary.js'
import { isThreePartCipher } from '../../crypto.js'
import { isSyncAllowedFor } from '../../lib/dataOwner.js'
import { acknowledgeDirty } from '../../stores/persist.js'
import { dirtyRevision, persistDirty } from '../../stores/dirtyPersist.js'

/** 单条 sync op 最大推送重试次数 */
export const MAX_PUSH_RETRIES = 3

/**
 * 单批并发推送上限。
 * 旧实现把整批 op 一次性 Promise.all 打出去：首次注册/首次登录的用户要把本机
 * 累积的成百上千条书签全量 upsert 上云，瞬时并发数百请求直接触发 Supabase 限流
 * 与连接超时 → 大面积 push 失败 → 队列积压。而「云端空库 + 队列积压」正是
 * fullSync 全量对账把本地整库软删进回收站的触发条件（见 syncPull 的对账守卫）。
 * 分块限并发可显著降低首轮基线上传的失败率；串行化过度会拖慢日常增量，取 8。
 */
export const PUSH_CONCURRENCY = 8

/** 批量推送单批最大行数（同一张表且全量 upsert 的条目打包批量发送，显著减少网络 RTT 与并发压力） */
export const UPSERT_BATCH_SIZE = 20
const BATCH_BYTES = 256 * 1024

// _mergeOps 已按实体合并。同一小窗口内只让无依赖的书签越过组，
// 遇到引用、父子关系、其他表、局部更新或删除，先交还此前操作。
function* groupWrites(ops: SyncOp[]) {
  const groups: SyncOp[] = []
  const members = new Set<string>()
  let size = 0
  for (const op of ops) {
    const data = op.data
    const full = op.action === 'upsert' && data && (data._isNew || !data._changedFields)
    const group = full && op.table === 'sibling_groups' && Array.isArray(data?.bookmarkIds)
    const bookmark = full && op.table === 'bookmarks' && !data?.parentId
    if (size >= PUSH_CONCURRENCY * UPSERT_BATCH_SIZE || (!group && !bookmark) || members.has(op.itemId)) {
      yield* groups
      groups.length = size = 0
      members.clear()
    }
    size++
    if (group) {
      groups.push(op)
      for (const id of data!.bookmarkIds as string[]) members.add(id)
    } else {
      yield op
    }
  }
  yield* groups
}

/**
 * 锁定态判定所用的敏感字段表,复用 e2eFields 的 ENCRYPT_FIELDS 单一来源,
 * 通过 tableToEntityType 把表名映射到 EntityType 查表。避免两份硬编码漂移
 * (一处新增敏感字段另一处漏加 → 锁定态把仍加密的旧密文/明文敏感内容误推云)。
 */
import { ENCRYPT_FIELDS, _fieldsNeedUnlock } from '../../lib/e2eFields.js'
import { tableToEntityType, entityTypeToTable, SYNC_ENTITY_ORDER, type TableName } from './syncMappingTables.js'

/** 锁定态下该 upsert op 是否需要等解锁才能安全推送 */
export function _opNeedsUnlock(op: SyncOp): boolean {
  if (!op.data) return false
  const type = tableToEntityType[op.table as TableName]
  if (!type) return false
  // 与 e2eCipher.encryptItem 锁定判定共用 _fieldsNeedUnlock（单一来源），基于
  // op.data._changedFields（真实变更字段）判定，避免全量 patch 携带未改动 username
  // 时把仅移动/改标题的变更误判为需解锁。
  return _fieldsNeedUnlock(type, op.data as Record<string, unknown>, (op.data as Record<string, unknown>)._changedFields as string[] | null)
}

/** 该 op 会把用主密码加密的内容写上云（账号、密码） */
function _carriesCipher(op: SyncOp): boolean {
  if (op.action !== 'upsert' || op.table !== 'bookmarks' || !op.data) return false
  const pw = op.data.password as { encrypted?: boolean } | string | null | undefined
  return _opNeedsUnlock(op) || (carriesField(op.data, 'password') && (typeof pw === 'string' ? isThreePartCipher(pw) : !!pw?.encrypted))
}

/** 脱敏 op.data 用于日志输出：复用 ENCRYPT_FIELDS 单一来源确定每类型敏感字段，
 *  值替换为 '[redacted]'，避免 push 失败 warn 把 password/username/notes 等明文
 *  打到控制台（本地调试无碍，但 devtools 共享/错误上报场景是隐私面）。
 *
 *  注意：脱敏集合 ≠ 加密集合。ENCRYPT_FIELDS 刻意把 password 排除（它走
 *  EncryptedPassword 独立链路），但**日志脱敏**必须也盖住 password——E2E 关闭时
 *  op.data.password 就是纯明文字符串，是本系统最敏感的单字段，绝不能漏进 warn。
 *  所以运行时在 ENCRYPT_FIELDS 基础上再补 password（仅日志面，不触碰加密语义）。 */
const REDACT_EXTRA_FIELDS: Partial<Record<EntityType, readonly string[]>> = {
  bookmark: ['password', 'notes'] as const,
  group: ['notes'] as const,
}

export function _redactOpData(op: SyncOp): Record<string, unknown> | null {
  if (!op.data) return null
  const type = tableToEntityType[op.table as TableName]
  const sens: readonly string[] | undefined = type ? [...ENCRYPT_FIELDS[type], ...(REDACT_EXTRA_FIELDS[type] || [])] : undefined
  const copy = { ...(op.data as Record<string, unknown>) }
  if (sens && sens.length > 0) {
    for (const f of sens) {
      if (f in copy && copy[f] != null && copy[f] !== '') copy[f] = '[redacted]'
    }
  }
  return copy
}

/**
 * 本轮已有结果是否构成「整轮断网」：非空、无一成功、且每条失败都归类为网络错误。
 * count=0（无匹配行）属于业务失败而非网络，不算断网。
 */
export function _isNetworkOutage(results: Array<{ op: SyncOp; result: SyncPortResult }>): boolean {
  if (!results.length) return false
  return results.every(r => !!r.result.error && classifySyncError(r.result.error.message || '') === 'network')
}

// 仅识别明确的临时过载，413 等载荷错误仍需拆批定位。
function overloaded({ error }: SyncPortResult): boolean {
  return isBusy(error)
}

export function _mergeOps(ops: SyncOp[]): SyncOp[] {
  const byItem = new Map<string, SyncOp[]>()
  for (const op of ops) {
    const key = `${op.table}:${op.itemId}`
    const list = byItem.get(key) || []
    list.push(op)
    byItem.set(key, list)
  }
  const merged: SyncOp[] = []
  for (const [, itemOps] of byItem) {
    const last = itemOps[itemOps.length - 1]
    if (last.action === 'delete') {
      const maxRetries = itemOps.reduce((m, o) => Math.max(m, o.retries || 0), 0)
      merged.push({ ...last, retries: maxRetries })
    } else {
      let maxRetries = 0
      let isNew = false
      let mergedChangedFields: Set<string> | null = new Set()
      let hasMetadata = false

      for (const o of itemOps) { 
        const r = o.retries || 0
        if (r > maxRetries) maxRetries = r

        if (o.data && ('_isNew' in o.data || '_changedFields' in o.data)) {
          hasMetadata = true
          if (o.data._isNew) isNew = true
          
          if (mergedChangedFields) {
            if (o.data._changedFields === null || o.data._changedFields === undefined) {
              mergedChangedFields = null
            } else if (Array.isArray(o.data._changedFields)) {
              for (const f of o.data._changedFields) mergedChangedFields.add(f)
            }
          }
        }
      }

      const finalData = last.data ? { ...last.data } : null
      if (finalData && hasMetadata) {
        finalData._isNew = isNew
        finalData._changedFields = mergedChangedFields ? Array.from(mergedChangedFields) : null
      }

      merged.push({ ...last, data: finalData, ts: itemOps[0].ts, retries: maxRetries })
    }
  }
  return merged.sort((a, b) => a.ts - b.ts)
}

import { settleGroupBase } from '../../lib/groupMembers.js'
import { isPlainNotes } from '../../lib/groupCards.js'

const opKey = (o: { table: string; itemId: string }) => `${o.table}:${o.itemId}`

/**
 * 待同步总数 = 队列里的 op + 已移出队列、等待补推的死信。
 * 只数队列会让界面在「有修改没上云」时显示已同步。
 */
export async function countPendingSync(): Promise<number> {
  const dead = [...listDeadUpserts(), ...listDeadDeletes()]
  if (!dead.length) return syncOpsCount()
  const ops = await drainSyncOps()
  const queued = new Set(ops.map(opKey))
  return ops.length + dead.filter(d => !queued.has(opKey(d))).length
}

async function refreshPendingCount() {
  useSyncStore().setPendingCount(await countPendingSync())
}

/** 把内存 dirtyIds 转为持久化 ops（H3 标记 pending） */
// 缺陷6：改为 async 并等待 IDB 入队结果，失败时回填 dirty 标记避免离线写永久丢失
export async function enqueueDirtyAsOps(): Promise<void> {
  const ui = useUIStore()
  if (ui.curSpace !== 'main') return
  const ds = useDataStore()
  const userId = _getUserId()
  if (!userId) return
  // 同步总闸：本地数据不归属当前账号（换号后尚未换仓 / 本实例是旧账号的内存）时
  // 不入队，标记原样保留在内存与落盘里，归属账号重新登录后再推
  if (!isSyncAllowedFor(userId)) return

  const revision = dirtyRevision(ds)
  const dirty = ds.drainDirtyIds()
  const deleted = ds.drainDeletedIds()
  const _newIds = ds.drainNewIds()
  const changedFields = ds.drainChangedFields()

  const ops: Array<Omit<SyncOp, 'id' | 'retries'>> = []

  const localByType: Record<EntityType, Array<{ id: string; updatedAt?: number }>> = {
    category: ds.categories,
    bookmark: ds.bookmarks,
    group: ds.siblingGroups,
    attribute: ds.customAttributes,
  }
  for (const type of SYNC_ENTITY_ORDER) {
    const table = entityTypeToTable[type]
    // 只读遍历，入库前仍由 enqueueSyncOps 深拷贝，避免逐行克隆 Proxy 再回退 JSON。
    for (const item of toRaw(localByType[type])) {
      if (!dirty.has(item.id)) continue
      ops.push({
        action: 'upsert', table, itemId: item.id,
        data: {
          ...toRaw(item), _userId: userId, _isNew: _newIds.has(item.id),
          // 该项还有没上云的死信修改时推整行：只推本次字段，成功后会清掉死信记录，先前那批字段就丢了
          _changedFields: changedFields.has(item.id) && !isDeadUpsert(table, item.id, Number.MAX_SAFE_INTEGER)
            ? [...changedFields.get(item.id)!] : null,
          _base: changedFields.get(item.id)?.base,
        },
        ts: item.updatedAt || Date.now(),
      })
    }
  }

  for (const [id, table] of deleted) {
    ops.push({ action: 'delete', table, itemId: id, data: null, ts: Date.now() })
  }

  if (ops.length) {
    // 仅为实际入队的有效 op 标记 pendingSync，避免脏集中的幽灵孤儿 ID 导致 pending 泄漏永不清除
    _markPendingSync(ops.map(o => o.itemId))
    // 缺陷6：必须 await IDB 写完；失败时 op 未入队，若不回填 dirty，离线写后
    // 立刻关页变更永久丢失、徽章显示 0、重连后本地变更被远端覆盖。
    const ok = await enqueueSyncOps(ops)
    if (!ok) {
      // 回填 drain 掉的标记，让后续同步重新入队（可重试）；该批 op 未入队，
      // 清掉其 pending 避免 pull 侧误以为正在同步而跳过合并（不破坏 pending 语义）。
      for (const id of dirty) ds._markDirty(id)
      for (const id of _newIds) ds._newIds.add(id)
      for (const [id, table] of deleted) ds._deletedIds.set(id, table)
      for (const id of dirty) {
        const fields = changedFields.get(id)
        // 整行待推的仍按整行推；入队期间又改过的字段并进来，不能被回填冲掉
        if (!fields) { ds._changedFields.delete(id); continue }
        const later = ds._changedFields.get(id)
        for (const f of later ?? []) fields.add(f)
        if (later?.base) fields.base = { ...later.base, ...fields.base }
        ds._changedFields.set(id, fields)
      }
      _clearPendingSync(new Set(ops.map(o => o.itemId)))
      console.error('[sync] enqueueSyncOps 失败：本地变更未入队，已保留 dirty 标记等待重试')
    }
    else _confirmQueued(ops.map(o => o.itemId))
    // 入队成功 → 落盘标记随之清空；失败 → 回填后的标记重新落盘
    if (ok && revision) {
      try { await acknowledgeDirty(revision) }
      catch { /* 已持久入队，保留旧标记供下次恢复 */ }
    }
    if (userId === _getUserId() && isSyncAllowedFor(userId) && ui.curSpace === 'main') persistDirty(ds)
    void refreshPendingCount()
  }
}

/** 死信再次补推前的冷却：持续被服务端拒绝的条目不至于每分钟重试一轮 */
export const DEAD_RETRY_COOLDOWN_MS = 10 * 60 * 1000

/** 死信产生时本地值的时间戳。基线补推行的 updatedAt 是推送时刻，会晚于本地项，取较早者才能匹配回本地项 */
function deadUpdatedAt(op: SyncOp): number {
  const pushed = Number(op.data?.updatedAt) || op.ts || Date.now()
  const local = _localItem(op.table, op.itemId)?.updatedAt
  return local ? Math.min(pushed, local) : pushed
}

function _localItem(table: string, id: string): { id: string; updatedAt?: number } | undefined {
  const ds = useDataStore()
  const type = tableToEntityType[table as TableName]
  if (!type) return undefined
  const maps: Record<EntityType, Record<string, { id: string; updatedAt?: number }>> = {
    bookmark: ds.bookmarkMap, group: ds.groupMap, category: ds.categoryMap, attribute: ds.attributeMap,
  }
  return maps[type][id]
}

/**
 * 把移出队列的修改（非 delete 死信）按本地当前值整行重新入队，返回入队条数。
 * 默认受冷却限制（后台触发）；force=true 用于用户手动同步与故障恢复。
 * 入队同时标 pending：随后的 pull 遇到他端更新时转冲突，不会静默覆盖。
 */
export async function reenqueueDeadUpserts(force = false): Promise<number> {
  const userId = _getUserId()
  if (!userId || useUIStore().curSpace !== 'main' || !isSyncAllowedFor(userId)) return 0
  const due = listDeadUpserts().filter(d => force || Date.now() - d.ts >= DEAD_RETRY_COOLDOWN_MS)
  if (!due.length) return 0
  const queued = new Set((await drainSyncOps()).map(opKey))
  const now = Date.now()
  const ops: Array<Omit<SyncOp, 'id' | 'retries'>> = []
  for (const d of due) {
    if (queued.has(opKey(d))) continue
    const item = _localItem(d.table, d.itemId)
    if (!item) { forgetDeadUpsert(d.table, d.itemId); continue }
    ops.push({
      action: 'upsert', table: d.table as SyncOp['table'], itemId: d.itemId,
      // 用当前时间作 updated_at_num（同基线补推）：尚未更新的旧版客户端按它增量拉取，过旧会漏掉
      data: { ...toRaw(item), _userId: userId, _isNew: false, _changedFields: null, updatedAt: now },
      ts: now,
    })
  }
  if (!ops.length) return 0
  _markPendingSync(ops.map(o => o.itemId))
  if (!(await enqueueSyncOps(ops))) {
    _clearPendingSync(ops.map(o => o.itemId))
    console.warn('[sync] 死信修改补推入队失败，留待下次重试')
    return 0
  }
  _confirmQueued(ops.map(o => o.itemId))
  return ops.length
}

/** 已在本会话补推过的死信 delete key（防 online/visible 高频触发重复入队；再次失败后按冷却放行） */
const _deadDeletesQueued = new Set<string>()

/**
 * 把死信 delete 墓碑重新入队（幂等）。
 * force=true 用于手动同步与重建队列，不看会话去重与冷却；仍在队列里的不重复入队。
 * 返回本次实际入队条数。
 */
export async function reenqueueDeadDeletes(force = false): Promise<number> {
  const list = listDeadDeletes()
  if (!list.length) {
    _deadDeletesQueued.clear()
    return 0
  }
  // 墓碑已被成功删除清除的，同步清理本地去重集合
  const retained = new Set(list.map(opKey))
  for (const key of _deadDeletesQueued) {
    if (!retained.has(key)) _deadDeletesQueued.delete(key)
  }
  const due = list.filter((d) => force || !_deadDeletesQueued.has(opKey(d)) || Date.now() - d.ts >= DEAD_RETRY_COOLDOWN_MS)
  if (!due.length) return 0
  const queued = new Set((await drainSyncOps()).filter(o => o.action === 'delete').map(opKey))
  const pending = due.filter(d => !queued.has(opKey(d)))
  if (!pending.length) return 0
  const ok = await enqueueSyncOps(pending.map((d) => ({
    action: 'delete' as const,
    table: d.table as SyncOp['table'],
    itemId: d.itemId,
    data: null,
    ts: d.ts,
  })))
  if (!ok) {
    console.warn('[sync] 死信 delete 补偿入队失败，留待下次重试')
    return 0
  }
  for (const d of pending) _deadDeletesQueued.add(`${d.table}:${d.itemId}`)
  return pending.length
}

/** 从队列批量推送到远端 port */
export async function pushFromQueue(): Promise<boolean> {
  const ui = useUIStore()
  if (ui.curSpace !== 'main') return true
  const syncStore = useSyncStore()
  const userId = _getUserId()
  if (!userId) return false
  // 同步总闸（见 lib/dataOwner.ts）：队列里的 op 属于本地归属账号，绝不以别的账号身份推送
  const stillCurrent = () => ui.curSpace === 'main' && _getUserId() === userId && isSyncAllowedFor(userId)
  if (!stillCurrent()) return false
  if (!navigator.onLine) { syncStore.setSyncError('网络离线'); syncStore.setSyncErrorKind('network'); return false }

  // 刷新后还没成功拉取过：不知道他端有没有改同一条，此时推送会静默覆盖。op 留在队列，
  // 等拉取成功（定时同步 / 切前台 / 手动同步都会先拉）再推。首次登录没有标记，不受影响。
  if (!syncStore.lastSyncAt && hasSyncBaseline(userId)) return false

  const e2eGuard = useE2ECipher()
  const isLocked = e2eGuard.isE2EEnabled.value && !e2eGuard.isUnlocked.value
  const initialKey = e2eGuard.getKey()
  const initialEnabled = e2eGuard.isE2EEnabled.value
  const preparationValid = () => stillCurrent() && e2eGuard.getKey() === initialKey &&
    e2eGuard.isE2EEnabled.value === initialEnabled

  if (e2eGuard.isE2EEnabled.value) await flushPendingCanary()
  const rawOps = await drainSyncOps()
  if (!stillCurrent()) return false
  if (rawOps.failed) return false
  if (!rawOps.length) return true

  // 未解决冲突的实体暂停推送：否则本地存活快照会把远端刚写入的墓碑覆盖掉（删除复活）。
  // 它们原地留在队列里（读队列不出队）：重新入队会排到用户刚做的新修改后面，把新修改盖掉。
  const conflictIds = new Set(syncStore.conflicts.map(c => c.id))
  const pushableRawOps = rawOps.filter(o => !conflictIds.has(o.itemId))
  if (!pushableRawOps.length) {
    syncStore.setSyncStatus('idle')
    await refreshPendingCount()
    return true
  }

  const ops = _mergeOps(pushableRawOps)
  syncStore.setSyncStatus('syncing')
  syncStore.setSyncError(null)
  syncStore.setSyncErrorKind(null)

  try {
    const ds = useDataStore()
    // 大队列的字段合并、版本历史、序列化均可能连续占满主线程。仅在超出时间片时让出。
    let yieldAt = performance.now() + 16
    let prepared = 0
    const shouldYield = () => ++prepared % 128 === 0 && performance.now() >= yieldAt
    const resume = async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      yieldAt = performance.now() + 16
      return preparationValid()
    }
    // 组成员与笔记里的卡片取推送这一刻的：入队后可能已并入他端的增减，旧快照会把它们撤销
    for (const op of ops) {
      if (shouldYield() && !await resume()) return false
      if (op.action !== 'upsert' || !op.data) continue
      // 并入过他端的修改后，修改时间不能退回入队时的：旧版客户端按它判断新旧
      if (op.data._changedFields && !op.data._isNew) {
        op.data.updatedAt = Math.max(Number(op.data.updatedAt) || 0, _localItem(op.table, op.itemId)?.updatedAt || 0)
      }
      const group = op.table === 'sibling_groups'
      const live = group ? ds.groupMap[op.itemId] : op.table === 'bookmarks' ? ds.bookmarkMap[op.itemId] : undefined
      // 标签同理：合并时可能已并入他端加的标签
      if (live?.attributes && carriesField(op.data, 'attributes')) op.data.attributes = { ...live.attributes }
      if (group) {
        const g = live as SiblingGroup | undefined
        if (g?.bookmarkIds && carriesField(op.data, 'bookmarkIds')) op.data.bookmarkIds = [...g.bookmarkIds]
        if (isPlainNotes(g?.notes) && carriesField(op.data, 'notes')) op.data.notes = g.notes
      }
      if (live) {
        const written: Record<string, string> = {}
        for (const f of ['attributes', ...(group ? ['notes'] : [])]) {
          if (carriesField(op.data, f)) written[f] = fieldHash(f, op.data[f])
        }
        _noteWritten(op.itemId, written)
      }
    }
    const lockedItemKeys = new Set<string>()
    if (isLocked) {
      for (const op of rawOps) {
        if (op.action === 'upsert' && _opNeedsUnlock(op)) {
          lockedItemKeys.add(`${op.table}:${op.itemId}`)
        }
      }
    }
    // 云端主密码校验数据还没跟上、或已被其他设备换掉：加密内容先留在队列里
    if (e2eGuard.isE2EEnabled.value) {
      const cipher = rawOps.filter(o => !conflictIds.has(o.itemId) && !lockedItemKeys.has(`${o.table}:${o.itemId}`) && _carriesCipher(o))
      if (cipher.length && !(await canPushCipher())) for (const op of cipher) lockedItemKeys.add(`${op.table}:${op.itemId}`)
      if (!stillCurrent()) return false
    }
    const historyItems: Array<{ id: string; type: string; data: Record<string, unknown> }> = []
    const histE2e = useE2ECipher()
    const deadByKey = new Map(listDeadUpserts().map(d => [opKey(d), d]))
    const existingByType: Record<'bookmark' | 'group', (id: string) => unknown> = {
      bookmark: (id) => ds.bookmarkMap[id],
      group: (id) => ds.groupMap[id],
    }
    for (const op of ops) {
      if (shouldYield() && !await resume()) return false
      if (op.action === 'upsert') {
        const type = tableToEntityType[op.table as TableName]
        if (type !== 'bookmark' && type !== 'group') continue
        const itemKey = `${op.table}:${op.itemId}`
        if (lockedItemKeys.has(itemKey)) continue
        // 死信补推且之后没有新编辑：首次推送时已记过这一版，重复记会挤掉真正的历史版本
        const dead = deadByKey.get(itemKey)
        const existing = existingByType[type](op.itemId) as { updatedAt?: number } | undefined
        if (dead && existing?.updatedAt === dead.updatedAt) continue
        if (existing) {
          // HISTORY-E2E：history 是**整条上云**（supabase data_history，见 _saveHistory），
          // 加密口径必须是「全字段」而非本次 changedFields —— 快照里含 existing 的
          // username/notes，若按 changedFields 放宽，锁定态改标题就会把未改动的敏感字段
          // 明文写进云端历史，等于绕过 E2E。故此处不传 changedFields，锁定态下含非空
          // 敏感字段的条目一律 skip（等解锁后再补记）。
          //
          // 用 _fieldsNeedUnlock 预判（与 encryptItem 无 key 分支同判定，changedFields=null
          // 即全字段扫描），把「锁定态预期跳过」从抛异常 + warn 改成静默 continue：
          // 旧实现每条 upsert 都构造一次 Error 并打满控制台（锁定态同步时刷屏
          // `[sync] history encrypt skipped`），噪声掩盖真实异常。try/catch 保留作兜底，
          // 解锁态的加密异常仍照旧 warn。
          if (isLocked && _fieldsNeedUnlock(type as EntityType, existing as Record<string, unknown>, null)) continue
          try {
            const encData = await histE2e.encryptItem(type as EntityType, { ...(existing as Record<string, unknown>) })
            historyItems.push({ id: op.itemId, type, data: encData })
          } catch (err) {
            console.warn(`[sync] history encrypt skipped table=${op.table} id=${op.itemId}`, err)
          }
        }
      }
    }
    if (!preparationValid()) return false
    _saveHistory(userId, historyItems).catch(() => {})

    // 收集的是「任务工厂」而非已启动的 Promise：每个工厂返回一组 op 结果。
    // 同一张表且是全量 upsert 的条目打包成批（最高 UPSERT_BATCH_SIZE 行），减少并发与 HTTP 往返。
    type RowResult = { op: SyncOp; result: SyncPortResult }
    type BatchResult = RowResult[] & { retryRows?: (probe?: boolean) => Promise<RowResult[]> }
    const taskFactories: Array<() => Promise<BatchResult>> = []
    const succeededIds: number[] = []
    // encFailedOps 保留对应 merged op 引用：retry 决策需用 merged.retries（即 _mergeOps 算的
    // maxRetries），而非末条 raw.retries（与 _mergeOps 不对称会致死信计数漂移，见 cleanup 段）。
    const encFailedOps: Array<{ table: string; itemId: string; error: string; op: SyncOp }> = []
    const e2e = useE2ECipher()
    const port = getSyncRemotePort()

    let pendingUpsertBatch: Array<{ op: SyncOp; row: Record<string, unknown> }> = []
    let batchBytes = 2
    let queryBytes = 0
    const encoder = new TextEncoder()

    let paused = false
    const flushUpsertBatch = () => {
      if (!pendingUpsertBatch.length) return
      const batch = pendingUpsertBatch
      pendingUpsertBatch = []
      batchBytes = 2
      queryBytes = 0
      if (batch.length === 1) {
        const item = batch[0]
        taskFactories.push(() => port.upsert(item.op.table, item.row)
          .then(r => [{ op: item.op, result: r }])
          .catch(e => [{ op: item.op, result: { data: null, error: { message: String(e?.message || e) } } }]))
      } else {
        taskFactories.push(async () => {
          const table = batch[0].op.table
          const rows = batch.map(b => b.row)
          const batchRes: SyncPortResult = await port.upsert(table, rows).catch(e => ({
            data: null,
            error: { message: String(e?.message || e) },
          }))
          // 回查只命中部分 ID 时无法定位缺失项，逐条确认后才能出队。
          if (!batchRes.error && (batchRes.count == null || batchRes.count === rows.length)) {
            return batch.map(b => ({ op: b.op, result: batchRes }))
          }
          // 每批只占一个并发位，避免批量失败时 8 个请求扩张成 160 个。
          if (overloaded(batchRes)) {
            paused = true
            return batch.map(b => ({ op: b.op, result: batchRes }))
          }
          const retryRows = async (probe = false) => {
            const confirmed = new Set(batchRes.error ? [] : batchRes.confirmedIds)
            const results: RowResult[] = []
            for (const b of batch) {
              if (confirmed.has(b.op.itemId)) {
                results.push({ op: b.op, result: { data: null, error: null, count: 1 } })
                continue
              }
              if (paused || !stillCurrent()) break
              const result = await port.upsert(b.op.table, b.row)
                .catch(e => ({ data: null, error: { message: String(e?.message || e) } }))
              results.push({ op: b.op, result })
              if (overloaded(result)) paused = true
              // 单条坏数据也可能表现为网络异常，用第二行交叉验证。
              if (probe && results.length === 2 && _isNetworkOutage(results)) {
                return batch.map(item => ({ op: item.op, result: batchRes }))
              }
            }
            return results
          }
          if (!stillCurrent()) return []
          // 网络类错误先看同一并发窗口的结果。业务错误和部分命中仍逐行确认。
          if (batchRes.error && classifySyncError(batchRes.error.message || '') === 'network') {
            return Object.assign(batch.map(b => ({ op: b.op, result: batchRes })), { retryRows })
          }
          return retryRows()
        })
      }
    }

    for (const op of groupWrites(ops)) {
      if (shouldYield() && !await resume()) return false
      if (op.action === 'delete') {
        flushUpsertBatch()
        taskFactories.push(() => port.delete(op.table, op.itemId, userId)
          .then(r => [{ op, result: r }])
          .catch(e => [{ op, result: { data: null, error: { message: String(e?.message || e) } } }]))
        continue
      }
      if (!op.data) continue
      if (lockedItemKeys.has(`${op.table}:${op.itemId}`)) continue

      const data = { ...op.data }
      const changedFields = data._changedFields as string[] | null
      const isNew = data._isNew as boolean || false
      delete data._changedFields
      delete data._base
      delete data._userId
      delete data._isNew

      const itemType = tableToEntityType[op.table as TableName]
      if (!itemType) continue

      let row: Record<string, unknown>
      try {
        // LOCK-FIX：传真实变更字段给 encryptItem —— 锁定态下仅移动/改标题的 partial
        // 更新（changedFields 不含敏感字段）不再被 encryptItem 的「当前值扫描」误拦截，
        // 可安全明文推送（partial 只上云 changedFields，username 明文不出本地）。
        const encryptedData = await e2e.encryptItem(itemType, data, { changedFields })
        row = toRemoteRow(itemType, { ...encryptedData, _userId: userId }, isNew) as unknown as Record<string, unknown>
      } catch (err) {
        encFailedOps.push({ table: op.table, itemId: op.itemId, error: `加密/序列化失败: ${err instanceof Error ? err.message : String(err)}`, op })
        console.warn(`[sync] 加密阶段失败 table=${op.table} id=${op.itemId}`, err)
        continue
      }

      if (isNew || !changedFields) {
        // 单行超限仍按原路径单发，不截断笔记。序列化异常也隔离到单行。
        let bytes = BATCH_BYTES
        try { bytes = encoder.encode(JSON.stringify(row)).length + 1 } catch { /* 单发 */ }
        // 写后回查走 GET，给过滤条件和编码预留空间。
        const idBytes = encoder.encode(op.itemId).length * 3 + 4
        if (pendingUpsertBatch.length && (queryBytes + idBytes > 4096 || pendingUpsertBatch[0].op.table !== op.table || batchBytes + bytes > BATCH_BYTES)) {
          flushUpsertBatch()
        }
        queryBytes += idBytes
        batchBytes += bytes
        pendingUpsertBatch.push({ op, row })
        if (pendingUpsertBatch.length >= UPSERT_BATCH_SIZE) {
          flushUpsertBatch()
        }
      } else {
        flushUpsertBatch()
        const partial: Record<string, unknown> = { id: op.itemId, user_id: userId, updated_at_num: row.updated_at_num }
        for (const f of changedFields) {
          const snakeKey = camelToSnake(f)
          if (snakeKey !== 'id' && snakeKey !== 'user_id' && snakeKey in row) {
            partial[snakeKey] = row[snakeKey]
          }
        }
        const { id, ...updateData } = partial
        taskFactories.push(() => port.update(op.table, id as string, userId, updateData)
          .then(r => [{ op, result: r }])
          .catch(e => [{ op, result: { data: null, error: { message: String(e?.message || e) } } }]))
      }
    }
    flushUpsertBatch()

    // 同 table:itemId 的全部 raw op（多值）——merge 把多条 raw 合并为 1 条 merged op
    // （_mergeOps: data=last, retries=max），cleanup 必须把同 key 的全部 raw 一并处理：
    // 成功则同 key 全部 raw 出队（否则其余成 orphan 留队无限重推 + badge 永驻「N 项待同步」），
    // 失败则同 key 全部 raw 同步 retry+1（用 merged.retries=max 而非末条 raw.retries，
    // 与 _mergeOps 死信判定对称，否则持续编辑的坏 op 多绕几轮才进死信）。
    const rawsByKey = new Map<string, SyncOp[]>()
    for (const ro of pushableRawOps) {
      const k = `${ro.table}:${ro.itemId}`
      const arr = rawsByKey.get(k) || []
      arr.push(ro)
      rawsByKey.set(k, arr)
    }
    const rawsOf = (table: string, itemId: string) => rawsByKey.get(`${table}:${itemId}`) ?? []

    // 分块限并发执行：整批一次性 Promise.all 会在首次全量上传（数百条）时打爆
    // 远端限流。注意 tasks.length 语义被后续「是否推送过任务」判断复用，保持同名。
    const results: Array<{ op: SyncOp; result: SyncPortResult }> = []
    // 断网判定按「块」（PUSH_CONCURRENCY 个并发任务）做（2026-12-06 万级压测）：
    // 一整块全是网络类失败 = 网络已断。该块的失败 op 不计重试、不进死信（outageKeys），
    // 剩余任务不再发出——未发出的 op 原样留在 IDB 队列（drain 非破坏性）、retries 不变、
    // pending 不释放。旧实现断网也给每条 op retries+1，3 轮断网（地铁里切几次前后台即可）
    // 就把万级队列全部打进死信，而非 delete 死信补推记录上限只有 MAX_DEAD_UPSERTS 条，
    // 超出部分的本地新值永久上不了云；且断网后仍会对着断开的网络打出上万个请求。
    // 块内有任一成功或非网络错误 = 孤立失败，照原语义计数——单条「伪网络错误」（如网关 413
    // 不带 CORS 头被浏览器报成 Failed to fetch）照常累计到死信，不会永远卡在队里。
    const outageKeys = new Set<string>()
    for (let i = 0; i < taskFactories.length; i += PUSH_CONCURRENCY) {
      if (!preparationValid()) return false
      const chunk = taskFactories.slice(i, i + PUSH_CONCURRENCY)
      const chunkResults = await Promise.all(chunk.map(f => f()))
      if (!stillCurrent()) return false
      const deferred = chunkResults.map((list, index) => ({ index, retry: list.retryRows })).filter(d => d.retry)
      if (chunkResults.some(list => list.some(r => overloaded(r.result)))) paused = true
      if (!paused && deferred.length) {
        // 整块像断网时只拆第一批探测，排除网关拒绝批量载荷。确实离线则其余保留原错误，留队不扣重试。
        if (chunkResults.every(_isNetworkOutage)) {
          const probe = deferred.shift()!
          chunkResults[probe.index] = await probe.retry!(true)
          if (!stillCurrent()) return false
          if (_isNetworkOutage(chunkResults[probe.index])) deferred.length = 0
        }
        await Promise.all(deferred.map(async ({ index, retry }) => { chunkResults[index] = await retry!() }))
        if (!stillCurrent()) return false
      }
      const flat: Array<{ op: SyncOp; result: SyncPortResult }> = []
      for (const list of chunkResults) {
        for (const r of list) { results.push(r); flat.push(r) }
      }
      if (paused || _isNetworkOutage(flat)) {
        for (const r of flat) outageKeys.add(`${r.op.table}:${r.op.itemId}`)
        break
      }
    }
    const tasks = results
    const isOutageFailure = (op: SyncOp) => outageKeys.has(`${op.table}:${op.itemId}`)

    const failedOps: Array<{ table: string; itemId: string; error: string; op?: SyncOp }> = [
      ...encFailedOps.map(f => ({ ...f })),
    ]
    const deadIds: number[] = []
    // 收集 retry+1 后的 raw id 写回队列（非死信路径）
    const retryUpdateOps: Array<{ id: number; retries: number }> = []
    for (const r of results) {
      // 无匹配 update/upsert 视失败：Supabase 不命中行时返 { data:null, error:null }，
      // 仅靠 error 会被误判成功而永久出队，丢本地变更。port 层透传 count：0=无匹配行
      //（#27: upsert 也带 count/select 返回，RLS 静默 0 行同样落入此处判失败）。
      // 例外：delete 的 count=0 表示远端行本就不存在，删除目标已达成，按成功处理。
      const noMatch = r.result.count === 0 && r.op.action !== 'delete'
      if (r.result.error || noMatch) {
        // r.op 是 _mergeOps 产出的 merged op（含 retries=max），用它做死信判定与下轮 retry 计数
        // 断网块内的失败不计重试（见上方 outageKeys 注释）：nextRetry 停在原值，不会达到死信上限
        const outage = isOutageFailure(r.op)
        const nextRetry = (r.op.retries || 0) + (outage ? 0 : 1)
        const keyRaws = rawsOf(r.op.table, r.op.itemId)
        failedOps.push({
          table: r.op.table,
          itemId: r.op.itemId,
          error: noMatch ? 'update 未匹配远端行（行已删/不存在/RLS 拒绝）' : r.result.error!.message,
          op: r.op,
        })
        if (nextRetry >= MAX_PUSH_RETRIES) {
          console.warn(`[sync] op 达到重试上限(${MAX_PUSH_RETRIES})，移出队列 table=${r.op.table} id=${r.op.itemId}`)
          // delete 死信必须留墓碑：本地已无该实体，常规补推找不到它；墓碑用于后续重新入队
          // 并在 pull 时忽略云端存活行，避免彻底删除项被拉回。
          if (r.op.action === 'delete') {
            rememberDeadDelete(r.op.table, r.op.itemId)
          } else {
            // #10: 非 delete 死信也持久化 —— 本地实体仍在、dirty 已 drain，不记录则
            // clearAllSyncOps 后 _enqueueMissingToCloud 见「云端已有该 id」判 false，
            // 这条领先远端的本地新值永久分叉、手动全量同步也补不回来。
            rememberDeadUpsert(
              r.op.table, r.op.itemId,
              deadUpdatedAt(r.op),
            )
          }
          for (const rw of keyRaws) if (rw.id != null) deadIds.push(rw.id)
        } else if (!outage) {
          for (const rw of keyRaws) if (rw.id != null) retryUpdateOps.push({ id: rw.id, retries: nextRetry })
        }
        continue
      }
      const keyRaws = rawsOf(r.op.table, r.op.itemId)
      for (const rw of keyRaws) if (rw.id != null) succeededIds.push(rw.id)
    }
    for (const f of encFailedOps) {
      const nextRetry = (f.op.retries || 0) + 1
      const keyRaws = rawsOf(f.table, f.itemId)
      if (nextRetry >= MAX_PUSH_RETRIES) {
        // #10: 加密阶段失败达上限同样是非 delete 死信，持久化供后续补推
        rememberDeadUpsert(f.table, f.itemId, deadUpdatedAt(f.op))
        for (const rw of keyRaws) if (rw.id != null) deadIds.push(rw.id)
      } else {
        for (const rw of keyRaws) if (rw.id != null) retryUpdateOps.push({ id: rw.id, retries: nextRetry })
      }
    }
    for (const { id, retries } of retryUpdateOps) await updateSyncOpRetry(id, retries)

    if (succeededIds.length) {
      await removeSyncOps(succeededIds)
      await refreshPendingCount()
    }
    if (deadIds.length) {
      await removeSyncOps(deadIds)
      await refreshPendingCount()
    }
    for (const r of results) {
      const noMatch = r.result.count === 0 && r.op.action !== 'delete'
      if (!r.result.error && !noMatch) {
        ds._newIds.delete(r.op.itemId)
        // #10: 推送成功即清除该 id 的非 delete 死信（分叉已愈合）
        if (r.op.action === 'delete') forgetDeadDelete(r.op.table, r.op.itemId)
        else forgetDeadUpsert(r.op.table, r.op.itemId)
        // 入队后又改、但这次已一并带上去的内容：改动基准换成刚写进云端的这一版
        const base = ds._changedFields.get(r.op.itemId)?.base
        for (const f of ['attributes', 'notes']) {
          const sent = _writtenHash(r.op.itemId, f)
          if (base?.[f] !== undefined && sent !== undefined && carriesField(r.op.data, f)) base[f] = sent
        }
        const pushedIds = r.op.table === 'sibling_groups' && carriesField(r.op.data, 'bookmarkIds') ? r.op.data?.bookmarkIds : null
        if (Array.isArray(pushedIds)) {
          settleGroupBase(r.op.itemId, pushedIds as string[], ds.groupMap[r.op.itemId]?.bookmarkIds || (pushedIds as string[]))
        }
      }
    }

    const releasedIds = new Set<string>()
    for (const r of results) {
      const noMatch = r.result.count === 0 && r.op.action !== 'delete'
      if (!r.result.error && !noMatch) releasedIds.add(r.op.itemId)
      else {
        const nextRetry = (r.op.retries || 0) + (isOutageFailure(r.op) ? 0 : 1)
        if (nextRetry >= MAX_PUSH_RETRIES) releasedIds.add(r.op.itemId)
      }
    }
    _clearPendingSync(releasedIds)
    for (const f of encFailedOps) {
      const nextRetry = (f.op.retries || 0) + 1
      if (nextRetry >= MAX_PUSH_RETRIES) {
        releasedIds.add(f.itemId)
        _clearPendingSync([f.itemId])
      }
    }

    if (failedOps.length) {
      for (const f of failedOps.slice(0, 5)) {
        console.warn(`[sync] push 失败 table=${f.table} id=${f.itemId} error=${f.error}`)
      }
      const first = failedOps[0]
      // 页面一直开着、账号在别处注销了：服务端拒绝写入，核对后退出登录
      if (failedOps.some(f => f.error?.includes('account_closed'))) {
        void import('./useAccountDeletion.js').then(m => m.checkClosedAccount(userId, true)).catch(() => {})
      }
      if (first?.op?.data) console.warn(`[sync] 首条失败 op 原始 data:`, _redactOpData(first.op))
      syncStore.setSyncStatus('error')
      syncStore.setSyncError(`${failedOps.length} 项推送失败：${failedOps[0].error}`)
      // 熔断计数按「轮」记录：一轮内无论多少 op 失败都只记一次，错误分类取首条
      syncStore.setSyncErrorKind(classifySyncError(failedOps[0].error || ''))
      recordSyncFailure(failedOps[0].error || '')
      return false
    }

    if (lockedItemKeys.size > 0 && tasks.length === 0) {
      // 全部 op 都因锁定被跳过、留队列待解锁重推。
      syncStore.setSyncStatus('idle')
      syncStore.setPendingLockedCount(lockedItemKeys.size)
      return true
    }
    // 部分跳过（isLocked 但有非敏感 op 仍成功推送）：跳过的那批留队列，计数如实反映。
    syncStore.setPendingLockedCount(lockedItemKeys.size)
    if (tasks.length > 0) {
      // 注意：不能在此推进拉取进度（lastSyncAt 与增量起点 pullSince）。
      // 若某轮 pull 失败、随后的 push 成功把游标推到现在，失败期间未拉到的远端变更
      // 将永久落在 gt 过滤之外（只有 fullSync 能救）。两者只由 pull 成功推进。
      syncStore.setSyncErrorKind(null)
      recordSyncSuccess()
    }
    syncStore.setSyncStatus('success')
    return true
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : '同步失败'
    syncStore.setSyncStatus('error')
    syncStore.setSyncError(msg)
    syncStore.setSyncErrorKind(classifySyncError(msg))
    recordSyncFailure(msg)
    console.warn('[sync] push failed:', e)
    return false
  }
}
