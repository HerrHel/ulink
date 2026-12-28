/**
 * storage.ts — IndexedDB 持久化层（Dexie.js）
 * 作为 localStorage 的增强方案，突破 5MB 限制
 * P0: 结构化 ops_queue 实现 queue-based sync
 */
import Dexie from 'dexie'
import { cloneDeep } from '../lib/clone.js'
import { safeGetItem, safeJsonParse, safeRemoveItem, safeSetItem } from '../lib/storageSafe.js'

interface IDBRow {
  key: string
  value: unknown
  updatedAt: number
}

export type OpAction = 'upsert' | 'delete'
export type OpTable = 'bookmarks' | 'sibling_groups' | 'categories' | 'custom_attributes'

export interface SyncOp {
  id?: number
  action: OpAction
  table: OpTable
  itemId: string
  data: Record<string, unknown> | null
  ts: number
  retries: number
}

class LinkVaultDB extends Dexie {
  data!: Dexie.Table<IDBRow, string>
  syncOps!: Dexie.Table<SyncOp, number>

  constructor() {
    super('linkvault')
    this.version(1).stores({
      data: 'key',
    })
    // v2 曾引入 pendingOps 占位表（schema ++id,createdAt），但从未被任何业务代码消费——
    // enqueue/drain/remove/updateRetry/count/clear 全部走 syncOps（v3 引入）。
    // v3 仍声明 pendingOps 致其作为僵尸空表留存（AUDIT-R39）。v4 移除其声明：Dexie 声明式
    // schema 在升级时自动删除未在目标版本声明的表，新增显式 upgrade 双保险清理残留。
    this.version(2).stores({
      data: 'key',
      pendingOps: '++id,createdAt',
    })
    this.version(3).stores({
      data: 'key',
      pendingOps: '++id,createdAt',
      syncOps: '++id,itemId,table,ts',
    })
    this.version(4).stores({
      data: 'key',
      syncOps: '++id,itemId,table,ts',
    }).upgrade(async (tx) => {
      // pendingOps 是从未存有效 op 的空僵尸表，drop 即可，无数据需迁移。
      try { await tx.table('pendingOps').clear() } catch { /* 表已不存在则略过 */ }
    })
    this.on?.('versionchange', () => {
      this.close?.()
    })
  }
}

const db = new LinkVaultDB()

/** 整份快照的写入守卫：库里的版本不是 base 时，由 resolve 决定实际写什么 */
export interface WriteGuard {
  base: string
  next: string
  resolve: (current: unknown) => unknown
}

// 写入失败必须返回 false（而非 try/catch 后默默 resolve）：persist.saveData 的失败判定、
// app.ts 的「存储不可用」toast 都依赖本函数如实上报。旧实现 catch 后 console.warn 即 resolve，
// 上层 `await idbSet` 永不进 catch → saveData 恒返回 true → 用户在隐私模式/配额满时存的书签没落库
// 却无任何提示（commit 36f8b39e 在 app.ts 加的 toast 因底层吞错被架空）。改为返回 boolean。
export async function idbSet(key: string, value: unknown, guard?: WriteGuard): Promise<boolean> {
  try {
    if (guard) {
      // 核对与写入同一个事务：两个标签页同时保存也不会互相覆盖。
      // 版本单独存一行，平时不必为核对把整份数据读出来
      const verKey = key + ':ver'
      await db.transaction('rw', db.data, async () => {
        const ver = await db.data.get(verKey)
        const next = ver?.value === guard.base ? value : guard.resolve((await db.data.get(key))?.value)
        await db.data.put({ key, value: next, updatedAt: Date.now() })
        await db.data.put({ key: verKey, value: guard.next, updatedAt: Date.now() })
      })
      return true
    }
    await db.data.put({ key, value, updatedAt: Date.now() })
    return true
  } catch (e) {
    console.warn('[IDB] set error:', e)
    return false
  }
}

/** 读失败时抛错。「读不到」会被当成空库写回去的地方必须用它，不能用 idbGet */
export async function idbRead(key: string): Promise<any | null> {
  return (await db.data.get(key))?.value ?? null
}

export async function idbGet(key: string): Promise<any | null> {
  try {
    return await idbRead(key)
  } catch (e) {
    console.warn('[IDB] get error:', e)
    return null
  }
}

/** 只确认本次入队对应的快照。跨标签或新保存已推进版本时不得清空新标记。 */
export async function acknowledgeSnapshot(revision: string): Promise<void> {
  await db.transaction('rw', db.data, async () => {
    const row = await db.data.get('linkvault_v2')
    const data = row?.value as { _pendingSync?: string } | undefined
    if (!row || !data?._pendingSync) return
    const pending = safeJsonParse<{ revision?: string } | null>(data._pendingSync, null)
    if (pending?.revision !== revision) return
    data._pendingSync = '{}'
    await db.data.put(row)
  })
}

// ── 结构化同步队列（P0）──

/** 缺陷6：返回 boolean 如实上报 IDB 入队结果（旧实现吞错恒 resolve → op 永久丢失） */
export async function enqueueSyncOps(ops: Array<Omit<SyncOp, 'id' | 'retries'>>): Promise<boolean> {
  if (!ops.length) return true
  try {
    // op.data 多来自 Pinia reactive 对象经 { ...item } 浅 spread：顶层属性虽被拷出，
    // 但嵌套的 attributes / bookmarkIds / password 等仍是 reactive Proxy。
    // IndexedDB 结构化克隆算法拒绝 Proxy，整批 bulkAdd 抛 DataCloneError，
    // 导致 bookmarks/groups op 根本进不了队列（categories/attributes 字段全为
    // primitives 浅 spread 后即纯值，故不受影响）。入库前深度脱 reactive。
    const plain = ops.map(op => ({
      ...op,
      // 深度脱 reactive Proxy，避免 IndexedDB 结构化克隆 DataCloneError
      data: op.data ? cloneDeep(op.data) : null,
      ts: typeof op.ts === 'number' && Number.isFinite(op.ts) ? op.ts : Date.now(),
      retries: 0,
    }))
    // 不再对「刚入队、尚未推送」的 op 做数量裁剪：IndexedDB 没有 localStorage 的
    // 5MB 限制，按 id 删最老一批会静默丢掉首次全量同步的本地数据，随后被 pull
    // 对账误判为「远端已物理删」软删进回收站。死信清理由 pushFromQueue 按 retries 负责。
    await db.syncOps.bulkAdd(plain)
    return true
  } catch (e) {
    // 缺陷6：保留错误并明确返回 false，供 syncPush 判定、保留 dirty 标记与上报
    console.warn('[IDB] enqueueSyncOps error:', e)
    return false
  }
}

/** 读队列（不出队）。读失败时带 failed 标记：调用方不能当成「没有待推的修改」 */
export async function drainSyncOps(): Promise<SyncOp[] & { failed?: boolean }> {
  try {
    return await db.syncOps.orderBy('id').toArray()
  } catch (e) {
    console.warn('[IDB] drainSyncOps error:', e)
    return Object.assign([], { failed: true })
  }
}

export async function removeSyncOpsByItemId(itemId: string, table?: string): Promise<void> {
  if (!itemId) return
  try {
    const matched = await db.syncOps.where('itemId').equals(itemId).toArray()
    // 不同表可能复用同一 id（种子里分类 'ai' 与属性 'ai' 就是结构性碰撞）。
    // 旧实现按裸 id 全删，会把另一张表尚未推送的 op 一并抹掉 → 本地编辑永不上云。
    const targets = table ? matched.filter((op) => op.table === table) : matched
    await db.syncOps.bulkDelete(targets.map((op) => op.id).filter((id): id is number => typeof id === 'number'))
  } catch (e) {
    console.warn('[IDB] removeSyncOpsByItemId error:', e)
  }
}

export async function removeSyncOps(ids: number[]): Promise<void> {
  if (!ids.length) return
  try {
    await db.syncOps.bulkDelete(ids)
  } catch (e) {
    console.warn('[IDB] removeSyncOps error:', e)
  }
}

/** 更新某条 op 的重试计数（失败时累计，用于判定是否达上限移除） */
export async function updateSyncOpRetry(id: number, retries: number): Promise<void> {
  try {
    await db.syncOps.update(id, { retries })
  } catch (e) {
    console.warn('[IDB] updateSyncOpRetry error:', e)
  }
}

/** 全部排队 op 的重试计数归零（重建同步队列用）：保留内容，只给它们重新上云的机会 */
export async function resetSyncOpRetries(): Promise<void> {
  try {
    await db.syncOps.toCollection().modify({ retries: 0 })
  } catch (e) {
    console.warn('[IDB] resetSyncOpRetries error:', e)
  }
}

export async function syncOpsCount(): Promise<number> {
  try {
    return await db.syncOps.count()
  } catch (e) { console.warn('[IDB] syncOpsCount error:', e); return 0 }
}

/** A4-002：重置本地数据时清空待推送同步队列，避免旧 op 复活云端数据 */
export async function clearAllSyncOps(): Promise<void> {
  try {
    await db.syncOps.clear()
  } catch (e) {
    console.warn('[IDB] clearAllSyncOps error:', e)
  }
}

/**
 * 整体替换同步队列（按账号分仓换仓用）：保留每条 op 的 retries，去掉自增 id 重新编号。
 * 失败返回 false，调用方据此中止换仓。
 */
export async function replaceAllSyncOps(ops: SyncOp[]): Promise<boolean> {
  try {
    await db.transaction('rw', db.syncOps, async () => {
      await db.syncOps.clear()
      if (ops.length) {
        await db.syncOps.bulkAdd(ops.map(({ id: _id, ...rest }) => ({
          ...rest,
          data: rest.data ? cloneDeep(rest.data) : null,
          retries: typeof rest.retries === 'number' ? rest.retries : 0,
        })))
      }
    })
    return true
  } catch (e) {
    console.warn('[IDB] replaceAllSyncOps error:', e)
    return false
  }
}

/** 按前缀列出 IDB data 表的键（账号分仓索引自检用） */
export async function idbKeysWithPrefix(prefix: string): Promise<string[]> {
  try {
    return (await db.data.where('key').startsWith(prefix).primaryKeys()) as string[]
  } catch (e) {
    console.warn('[IDB] idbKeysWithPrefix error:', e)
    return []
  }
}

/**
 * 清空本机全部持久化数据（账号注销用）
 *
 * 注销流程：云端数据由 account 云函数清除后，本机也必须清干净，
 * 否则下次登录同一账号会把旧数据重新拉回，用户以为"没删掉"。
 * 同时清理 localStorage 中的 lv_* 键（历史版本、偏好、UI 状态等）。
 */
export async function clearAllLocalData(): Promise<void> {
  try { indexedDB.deleteDatabase('ulink-search-cache') } catch { /* 可丢弃的派生数据 */ }
  // 注销只清「当前账号」：本机其他账号的分仓、损坏数据原件、导入撤销快照都是别人的本地数据，
  // 不能连带抹掉；分仓索引同理只去掉自己那条。
  const owner = safeGetItem('lv_data_owner') || ''
  try {
    const keep: string[] = []
    for (const prefix of ['lv_acct_stash:', 'linkvault_corrupt:', 'linkvault_preimport:']) {
      for (const k of await idbKeysWithPrefix(prefix)) {
        const rest = k.slice(prefix.length)
        if (rest !== owner && !rest.startsWith(owner + ':')) keep.push(k)
      }
    }
    if (keep.length) {
      await db.data.where('key').noneOf(keep).delete()
    } else {
      await db.data.clear()
    }
  } catch (e) {
    console.warn('[IDB] clearAllLocalData (data) error:', e)
  }
  try {
    await db.syncOps.clear()
  } catch (e) {
    console.warn('[IDB] clearAllLocalData (syncOps) error:', e)
  }
  try {
    const doomed: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k === 'lv_acct_stash_index') continue
      if (k && (k.startsWith('lv_') || k.startsWith('linkvault_') || k.startsWith('ulink_'))) doomed.push(k)
    }
    for (const k of doomed) localStorage.removeItem(k)
    const idx = safeJsonParse<Record<string, unknown>>(safeGetItem('lv_acct_stash_index'), {})
    if (owner in idx) {
      delete idx[owner]
      safeSetItem('lv_acct_stash_index', JSON.stringify(idx))
    }
  } catch (e) {
    console.warn('[IDB] clearAllLocalData (localStorage) error:', e)
  }
}

// ── 本地版本历史（C2：下放给本地用户，存储于 localStorage）──

export interface LocalHistoryVersion {
  id: number
  data: Record<string, unknown>
  created_at: string
}

export const localHistoryKey = (itemId: string): string => 'lv_hist:' + itemId

export function removeLocalHistory(itemId: string): void {
  safeRemoveItem(localHistoryKey(itemId))
}

/**
 * 测试专用：清空持久层（data 表 + syncOps 队列）。
 * fake-indexeddb 模块级共享、跨用例不清库；switchSpace 等用例依赖「目标空间无
 * IDB 数据」的初始态，前序用例 saveData 落下的数据会让 loadFromIDB 优先命中，
 * 永远轮不到 localStorage 兜底路径（data.test.ts 的 vault→main 用例即此因挂）。
 * 用例间显式清库保证隔离。与 __testHistDebounce/__testPendingSync 同惯例。
 */
export const __testStorage = {
  async clearAll(): Promise<void> {
    try { await db.data.clear() } catch { /* ignore */ }
    try { await db.syncOps.clear() } catch { /* ignore */ }
  },
}

export function fetchLocalHistory(itemId: string): LocalHistoryVersion[] {
  const arr = safeJsonParse<LocalHistoryVersion[] | null>(safeGetItem(localHistoryKey(itemId)), null)
  return Array.isArray(arr) ? arr : []
}

/** 按 historyId 取本地某版本 data，供 restore 回退用 */
export function getLocalHistoryVersion(itemId: string, historyId: number): Record<string, unknown> | null {
  const arr = fetchLocalHistory(itemId)
  const v = arr.find(x => x.id === historyId)
  return v?.data ?? null
}
