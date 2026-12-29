/**
 * useCloudSync — 同步编排 facade
 *
 * 职责：debounced / full / initial + 生命周期
 * 实现拆分：
 * - syncMergeCore / syncLocalMerge — decision + store 副作用
 * - syncPush / syncPull — 队列推送 / 远端拉取
 * - syncRemotePort — IO
 * - syncShare — 公开分享（re-export 保兼容）
 * - useSyncRealtime / Conflict / History / Mapping
 */
import { computed, ref, toRef } from 'vue'
import { useAuth } from './useAuth.js'
import { t } from '../../i18n/index.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { ensureOwnerFor, getDataOwner, isSyncAllowedFor, requestReload, takeSeedPending } from '../../lib/dataOwner.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useSyncStore } from '../../stores/sync.js'
import {
  enqueueSyncOps, syncOpsCount, clearAllSyncOps, drainSyncOps, resetSyncOpRetries, type SyncOp,
} from '../../stores/storage.js'
import {
  resolveConflict, resolveAllConflicts, _remoteSnapshots,
} from './useSyncConflict.js'
import {
  fetchHistory, restoreFromHistory, _getUserId,
} from './useSyncHistory.js'
import {
  subscribeRealtime, unsubscribeRealtime,
} from './useSyncRealtime.js'
import { getSyncRemotePort } from './syncRemotePort.js'
import { getAuthDriver } from '../../lib/authDriver.js'
import {
  enqueueDirtyAsOps, pushFromQueue, reenqueueDeadDeletes, reenqueueDeadUpserts, isDeadUpsert, countPendingSync,
} from './syncPush.js'
import { pullChanges } from './syncPull.js'
import { _mergeIntoLocal } from './syncLocalMerge.js'
import { useE2ECipher } from './e2eCipher.js'
import { FROM_REMOTE, type AnyRemoteRow } from './useSyncMapping.js'
import { entityTypeToTable, SYNC_ENTITY_ORDER } from './syncMappingTables.js'
import { _clearAllPendingSync, _confirmQueued, _markPendingSync, _refreshQueued } from './syncPending.js'
import { loadOptionalChunk } from '../../lib/chunkLoadRecovery.js'
import { setGroupPublic, fetchPublicGroup } from './syncShare.js'
import { __resetSyncCircuit, canAttemptSync, takeSyncRecovered, getSyncCircuitSnapshot, recordSyncSuccess } from './syncCircuit.js'
import { withLock } from '../../lib/withLock.js'
import { saveAppData, flushSaveAppData } from '../../stores/app.js'
import { _permanentDeleteWithoutEcho } from './syncLocalMerge.js'
import type { EntityType } from '../../types.js'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'

export { setSyncRemotePort, createMemorySyncPort, getSyncRemotePort } from './syncRemotePort.js'
export { _isPendingSync, __testPendingSync } from './syncPending.js'
export { _mergeIntoLocal, _deleteWithoutEcho, _permanentDeleteWithoutEcho } from './syncLocalMerge.js'
export { _opNeedsUnlock } from './syncPush.js'
export { setGroupPublic, fetchPublicGroup } from './syncShare.js'

let detachListeners: (() => void) | undefined
let wakeGeneration = 0
let _initialized: { uid: string } | null = null
let _syncTimer: ReturnType<typeof setTimeout> | null = null
/** 身份认领只试一次（模块级，跨 initialSync 复用同一会话） */
let _claimTried = false
/**
 * 最近一次认领结果。刻意放模块级而不是 composable 内部：initialSync 有模块级
 * `_initialized` 幂等守卫，只有**第一个**实例真正跑同步；若 lastClaim 是每实例
 * 一个 ref，后创建的实例（例如登录弹窗里的那个）读到的永远是 null，提示就永远不弹。
 */
const _lastClaim = ref<{ count: number; moved: Record<string, number> } | null>(null)

// 测试钩子：initialSync 的 _initialized 是模块级幂等守卫（首次拉取+回推后置 true，
// 之后切账号/重登需 resetSyncState 配合重置它）。单测编排需逐用例从干净态起步，
// 导出此无副作用钩子复位守卫（与 __testPendingSync/setSyncRemotePort 同属测试注入面）。
export function __resetInitialSync(): void {
  _initialized = null
  _claimTried = false
  _lastClaim.value = null
}

function triggerAiSync(forceFull = false): void {
  void import('./useAiSync.js').then((m) => m.syncAiData(forceFull)).catch(() => {})
}

export function useCloudSync() {
  const _auth = useAuth()
  const isLoggedIn = computed(() => _auth.isLoggedIn)
  /** 最近一次身份认领的结果（模块级共享，理由见 _lastClaim 注释） */
  const lastClaim = _lastClaim
  const syncStore = useSyncStore()

  /** 内存里已改、还没排进推送队列的条数（队列里的另计 pendingCount） */
  const unqueuedCount = computed(() => {
    const ds = useDataStore()
    return ds._dirtyIds.size + ds._deletedIds.size + ds._newIds.size
  })

  const syncLabel = computed(() => {
    if (syncStore.syncStatus === 'syncing') return t('sync.syncing')
    if (syncStore.syncStatus === 'error') {
      // 配额触顶与泛失败分流：让用户第一眼看到「云端满了」而不是误以为本地同步坏了
      if (syncStore.syncErrorKind === 'quota') return t('sync.quotaFull')
      if (syncStore.syncErrorKind === 'auth') return t('sync.authExpired')
      return t('sync.failed')
    }
    if (unqueuedCount.value > 0) return t('sync.pendingCount', { n: unqueuedCount.value })
    if (syncStore.lastSyncAt) {
      const diff = Date.now() - syncStore.lastSyncAt
      if (diff < 60000) return t('sync.justNow')
      if (diff < 3600000) return t('sync.minutesAgo', { n: Math.floor(diff / 60000) })
      return t('sync.hoursAgo', { n: Math.floor(diff / 3600000) })
    }
    return t('sync.never')
  })

  async function refreshPendingCount() {
    syncStore.setPendingCount(await countPendingSync())
  }

  /**
   * 编辑后的即时推送（前面没有拉取）。先读一次待推条目所在的表，并入他端刚做的修改：改的不是同一项
   * 就各取所需，同一项都改了则转冲突，不会静默盖掉。只推新建或彻底删除时不多发请求。须在同步锁内调用。
   */
  async function pushWithRemoteCheck(): Promise<boolean> {
    const userId = _getUserId()
    const current = () => useUIStore().curSpace === 'main' && _getUserId() === userId && isSyncAllowedFor(userId)
    if (userId && syncStore.lastSyncAt && navigator.onLine && current()) {
      const ops = await drainSyncOps()
      const types = SYNC_ENTITY_ORDER.map(type => ({
        type,
        ids: new Set(ops.filter(o => o.table === entityTypeToTable[type] && o.action === 'upsert' && !o.data?._isNew).map(o => o.itemId)),
      })).filter(x => x.ids.size)
      const port = getSyncRemotePort()
      const since = syncStore.pullSince(useE2EStore().isUnlocked)
      const results = await Promise.all(types.map(x => port.selectSince(entityTypeToTable[x.type], userId, since)))
      if (!current()) return false
      if (results.some(r => r.error)) {
        // 核对不了就不推；完整拉取一次以登记错误与熔断，成功则已合并完毕
        if (!(await pullChanges())) return false
      } else {
        const e2e = useE2ECipher()
        const rows = await Promise.all(types.map(async ({ type, ids }, i) => {
          const items = (results[i].data as Array<{ id: string }> ?? []).filter(r => ids.has(r.id))
            .map(r => FROM_REMOTE[type](r as AnyRemoteRow)).filter(r => !!r)
          return Promise.all(items.map(r => e2e.decryptItem(type, r as { id: string } & Record<string, unknown>)))
        }))
        const ds = useDataStore()
        const unknown = (id: string | null | undefined, map: Record<string, unknown>) => !!id && id !== CAT_ALL && id !== CAT_UNCATEGORIZED && !map[id]
        const unseen = (rows.flat() as Array<{ categoryId?: string; parentId?: string | null; bookmarkIds?: string[] }>).some(r =>
          unknown(r.categoryId, ds.categoryMap) || unknown(r.parentId, ds.bookmarkMap) || r.bookmarkIds?.some(id => unknown(id, ds.bookmarkMap)))
        // 他端把它移进了本机还没见过的分类 / 父书签：只并这几行会被当成失效引用清掉，先完整拉取
        if (unseen) return (await pullChanges()) ? pushFromQueue() : false
        try { await _refreshQueued(drainSyncOps) } catch { return false }
        if (!current()) return false
        const local = { category: ds.categories, bookmark: ds.bookmarks, group: ds.siblingGroups, attribute: ds.customAttributes }
        let changed = false
        types.forEach(({ type, ids }, i) => {
          _mergeIntoLocal<{ id: string }>(local[type], rows[i], type, false, () => { changed = true }, { freshIds: ids })
        })
        if (changed) {
          ds._syncMaps()
          await saveAppData()
        }
      }
    }
    return pushFromQueue()
  }

  async function debouncedSync(): Promise<void> {
    if (!syncStore.autoSync || !isLoggedIn.value) return
    // #11: enqueueDirtyAsOps 内部是异步 IDB 写，未 await 就调度推送会读到空队列，
    // 而 drainDirtyIds() 已清标记 → 编辑永不上云。await 完成后再布置 timer
    //（对照 syncImmediate 的正确写法）。
    await enqueueDirtyAsOps()
    if (_syncTimer) clearTimeout(_syncTimer)
    _syncTimer = setTimeout(() => {
      _syncTimer = null
      // 熔断 open 期间跳过推送：本地队列照常积压，探活到期后由事件触发补推
      if (globalThis.navigator?.onLine === false || !canAttemptSync()) return
      void withLock('linkvault-sync', pushWithRemoteCheck)
    }, 750)
  }

  /** 绕过 750ms防抖即刻推送（用于清空回收站/单项彻底删除等高危操作） */
  async function syncImmediate(): Promise<boolean> {
    if (!isLoggedIn.value) return false
    await enqueueDirtyAsOps()
    if (_syncTimer) {
      clearTimeout(_syncTimer)
      _syncTimer = null
    }
    if (!canAttemptSync()) return false
    return withLock('linkvault-sync', pushWithRemoteCheck)
  }

  /**
   * 熔断门内的后台同步轮：open 期间跳过网络调用（本地写入不受影响），
   * 探活成功从熔断恢复后自动 resyncAllToCloud 把死信/积压一次追平——
   * 宕机期间 op 重试 3 次即移出队列，恢复后立即补推，不等死信冷却。
   */
  async function guardedBackgroundSync(round: () => Promise<void>): Promise<void> {
    if (!canAttemptSync()) return
    await round()
    // #14: half-open 探活轮若因空队列提前 return（syncPush:249）/ E2E 锁定
    // return false（syncPull:93-96）等路径提前收尾，push/pull 都不会调
    // recordSyncSuccess/Failure，_state 永久停在 half-open → canAttemptSync()
    // 恒 false、自动同步彻底停摆。选「一轮结束后检查快照复位」这一更稳的做法：
    // 仍为 half-open（本轮既未登记成功也未登记失败）即按探活成功复位。
    // 失败轮已被 recordSyncFailure 转回 open、成功轮已转 closed，二者都不误入此分支。
    if (getSyncCircuitSnapshot().state === 'half-open') {
      recordSyncSuccess()
    }
    if (takeSyncRecovered()) {
      console.info('[sync] 云端已恢复，自动重建同步队列补推（含死信恢复）')
      // 失败静默：resyncAllToCloud 内部 push/pull 失败已各自落 error 状态与熔断计数
      void resyncAllToCloud().catch(() => {})
    }
  }

  /**
   * 定时轮询的一轮（由 useSyncRealtime 在 linkvault-sync 锁内调用）。
   * 除了拉取也负责补推：上传失败的 op 若只等下次编辑 / 切前台，用户停在页面上就一直不上云。
   * 拉取失败时不推，避免拿可能过期的本地值去覆盖云端。
   */
  let lastAiPoll = -Infinity
  async function pollRound(): Promise<boolean> {
    let ok = false
    await guardedBackgroundSync(async () => {
      await reenqueueDeadDeletes()
      if (syncStore.autoSync) await reenqueueDeadUpserts()
      ok = await pullChanges()
      if (ok && syncStore.autoSync) {
        await enqueueDirtyAsOps()
        await pushFromQueue()
      }
    })
    if (Date.now() - lastAiPoll >= 60_000) {
      lastAiPoll = Date.now()
      triggerAiSync(false)
    }
    return ok && !getSyncRemotePort().slowPoll
  }

  async function fullSync(): Promise<boolean> {
    if (!isLoggedIn.value) return false
    if (_syncTimer) {
      clearTimeout(_syncTimer)
      _syncTimer = null
    }
    // #11: 与 syncImmediate 同口径，先 await 入队完成再进入 withLock（否则 pull/push
    // 会在异步 IDB 写落地前跑，读到空队列而 drain 已清 dirty → 编辑永不上云）
    await enqueueDirtyAsOps()
    return withLock('linkvault-sync', async () => {
      // R-RESURRECT：与 _onOnline 同口径，先 pull 后 push。
      // 旧顺序先推后拉——离线积压的 op.data 是入队时的存活快照，会把远端新写入的
      // 软删墓碑盖掉（删除复活，且复活行 updated_at_num 回退，删除端 gt 增量永远看不到）。
      // 先 pull 让 dirty/pending 项经 decideRemoteApply 转 conflict/软删，再推剩余 op。
      // 死信 delete 先重新入队：pull 合并对墓碑 id 会跳过远端行，随后 push 补删。
      await reenqueueDeadDeletes(true)
      await reenqueueDeadUpserts(true)
      const pulled = await pullChanges(true)
      // 拉取失败就不推：不知道他端有没有改同一条，推上去会静默盖掉。队列保留，等下一轮。
      // 私密空间下不同步，pull 直接返回 false，不算拉取失败
      if (!pulled && useUIStore().curSpace === 'main') return false
      // full=true：手动全量同步才跑全量 ID 对账（selectAllIds × 4 + full-absent-delete +
      // reconcileDelete），兜底远端物理删除。freq 降频（81e926a3）把对账入口整个改成
      // `if(full)`，但生产无任何调用方传 true——不在此补上，对账就是不可达死代码。
      // 安全：_mergeIntoLocal 的 full-absent-delete 与 reconcileDelete 都各自要求
      // lastSyncAt>0 + 非 dirty + 非 pending，fresh(未首登)状态不会误删本地。
      const pushed = await pushFromQueue()
      if (!pushed) return pushed
      triggerAiSync(true)
      return true
    })
  }

  /**
   * 探测云端已有 id，把本地「云端缺失 / 本地脏 / 新建 / 软删」的项补入推送队列。
   * 返回入队条数。
   *
   * initialSync（首次登录建基线）与 resyncAllToCloud（死信恢复）共用同一套补推判据，
   * 避免两处语义漂移。
   *
   * 判据说明：
   * - `!remoteIds.has(id)`：云端没有 → 必须补推（首次登录、或此前推送失败未上云）。
   * - `_dirtyIds / _newIds`：本地改过/新建 → 即使云端已有也要推（覆盖远端旧值）。
   * - `deletedAt`：软删项以 upsert 携带 deleted_at 的形式同步（不走 delete action），
   *   故软删项同样要入队，否则回收站状态无法同步到云端。
   * - 墓园（032 graveyard）：任意端已彻底删除的条目永不当「云端缺失」补推——
   *   存活快照重推会被服务端 032 触发器静默拦截，反复入队只是制造死 op；
   *   本地残墓由 fullSync 的 full-absent-delete 对账清理。
   */
  async function _enqueueMissingToCloud(userId: string): Promise<number | false> {
    // 同步总闸：「云端缺失」判据会把本地全量当基线补推，本地数据必须归属当前账号
    if (!isSyncAllowedFor(userId)) return 0
    const ds = useDataStore()
    const port = getSyncRemotePort()
    const [bmIds, gIds, cIds, aIds, graveyard] = await Promise.all([
      port.selectAllIds('bookmarks', userId),
      port.selectAllIds('sibling_groups', userId),
      port.selectAllIds('categories', userId),
      port.selectAllIds('custom_attributes', userId),
      port.selectGraveyardIds(userId),
    ])

    // id 探测 fail-closed：探测失败的表跳过补推。旧行为把探测失败当「该表云端为空」，
    // 整表本地项按「云端缺失」入队——他端刚删除的墓碑会被旧存活快照整批复活
    // （push 是无条件 upsert 覆盖）。fail-closed 代价仅是该表本轮不补推，下轮重试。
    const probeFailed = new Set<SyncOp['table']>()
    const remoteIdsByTable = new Map<SyncOp['table'], Set<string>>()
    const probes: Array<[SyncOp['table'], typeof bmIds]> = [
      ['bookmarks', bmIds],
      ['sibling_groups', gIds],
      ['categories', cIds],
      ['custom_attributes', aIds],
    ]
    for (const [table, r] of probes) {
      if (r.error) {
        console.warn(`[sync] id probe failed, skip ${table} backfill this round:`, r.error)
        probeFailed.add(table)
        continue
      }
      const set = new Set<string>()
      for (const row of r.data || []) set.add((row as { id: string }).id)
      remoteIdsByTable.set(table, set)
    }

    // 墓园 id 集（table:id）。探测失败 fail-open：服务端 032 触发器仍会拦截存活重推。
    const graveyardKeys = new Set<string>()
    if (graveyard.error) {
      console.warn('[sync] graveyard probe failed (server guard remains as backstop):', graveyard.error)
    } else {
      for (const row of graveyard.data || []) graveyardKeys.add(`${row.table_name}:${row.item_id}`)
    }

    // 墓园本地物理收敛：他端已彻底删除的条目，本机必须彻底永久抹除（含回收站与存活态），
    // 避免本机因旧缓存残留而在回收站发霉，或在网络故障/时钟偏差时以软删快照复活
    if (graveyardKeys.size > 0) {
      const purgeConfigs: Array<[SyncOp['table'], Array<{ id: string }>, EntityType]> = [
        ['bookmarks', ds.bookmarks, 'bookmark'],
        ['sibling_groups', ds.siblingGroups, 'group'],
        ['categories', ds.categories, 'category'],
        ['custom_attributes', ds.customAttributes, 'attribute'],
      ]
      let localPurged = false
      for (const [table, items, type] of purgeConfigs) {
        for (let i = items.length - 1; i >= 0; i--) {
          const item = items[i]
          if (graveyardKeys.has(`${table}:${item.id}`)) {
            _permanentDeleteWithoutEcho(ds, type, item.id)
            localPurged = true
          }
        }
      }
      if (localPurged) {
        ds._syncMaps()
        await saveAppData()
      }
    }

    // 登录过别的账号的浏览器里注册新号，换仓后是空书架。四张表与墓园都查成功且全空、本地也没有
    // 任何条目，才算全新账号，补上与首次使用相同的初始书签；任何一项查失败都留到下轮再判断。
    if (!probeFailed.size && !graveyard.error) {
      const empty = () => ![...remoteIdsByTable.values()].some(s => s.size) && !graveyardKeys.size
        && !ds.bookmarks.length && !ds.siblingGroups.length
      // 先加载再取标记：分包没下载到时标记还在，下轮再补
      const stash = empty() ? await loadOptionalChunk(() => import('./useAccountStash.js')).catch(() => null) : undefined
      if (stash !== null && isSyncAllowedFor(userId) && takeSeedPending(userId) && stash && empty()
        && stash.seedNewAccount()) await saveAppData()
    }

    // 先把本地 dirty/new 走标准入队（出队 dirty 标记 + 打 pending）。基线补推行用 now 作
    // updated_at_num（见下方 #13），若这些条目推送后仍留在 _dirtyIds/_newIds 里，紧随其后的
    // pull 会看到「远端更新 + 本地 dirty」而判冲突——全新设备首次登录即弹出「同步冲突」，
    // 冲突对象是启动时刚补齐的官网示例书签（E2E cloudbase-sync 实测复现）。
    // 走 enqueueDirtyAsOps 后它们变为 pending，push 成功即释放，pull 按常规 assign 合并。
    // 入队失败时该函数会回填 dirty，下方 shouldPush 仍按 dirty 判据补推，不丢数据。
    await enqueueDirtyAsOps()

    const allOps: Array<Omit<SyncOp, 'id' | 'retries'>> = []
    const now = Date.now()
    const shouldPush = (table: SyncOp['table'], id: string, deletedAt?: number, updatedAt = 0) => {
      if (graveyardKeys.has(`${table}:${id}`)) return false
      const tableRemotes = remoteIdsByTable.get(table)
      return ds._dirtyIds.has(id) || ds._newIds.has(id) || !!deletedAt
        || (!probeFailed.has(table) && (!tableRemotes || !tableRemotes.has(id)))
        // #10: 非 delete 死信（本地 updatedAt 领先云端却推送失败出队、dirty 已 drain）。
        // clearAllSyncOps 后上面几项全 false，靠此记录把「云端已有该 id」的分叉补回来，
        // 否则本地新值/云端旧值永久分叉、手动全量同步也补不回。
        || isDeadUpsert(table, id, updatedAt)
    }

    const pushIf = <T extends { id: string; updatedAt?: number; deletedAt?: number }>(
      items: T[], table: SyncOp['table'],
    ) => {
      for (const item of items) {
        if (!shouldPush(table, item.id, item.deletedAt, item.updatedAt || 0)) continue
        allOps.push({
          action: 'upsert', table, itemId: item.id,
          // #13: 基线补推行必须用当前时间作 updated_at_num。尚未更新的旧版客户端按它增量
          // 拉取，直接展开 item.updatedAt（可能是几周前的历史时间戳）会让那些设备一条都拉不到。
          // 只覆盖「推云的行」副本，绝不回写 ds 里的 item.updatedAt（用户真实时间戳不改动）。
          // 显式标成整行：与队列里同一项的局部修改合并时，_mergeOps 据此取整行，
          // 否则会退化成对云端不存在的行做局部更新，永远匹配不到。
          data: { ...item, _userId: userId, _isNew: false, _changedFields: null, updatedAt: now },
          ts: now,
        })
      }
    }
    pushIf(ds.bookmarks, 'bookmarks')
    pushIf(ds.siblingGroups, 'sibling_groups')
    pushIf(ds.categories, 'categories')
    pushIf(ds.customAttributes, 'custom_attributes')
    // 分批入队，避免一次性写入超大事务；队列已不再做数量裁剪，故不会丢 op
    // #12: 每批检查入队结果，IDB 写失败（配额满/隐私模式）即中止本轮补推并
    // 返回 false —— 静默不入队却让调用方继续 push/pull 报 success 会让基线数据永久不上云。
    for (let i = 0; i < allOps.length; i += 200) {
      if ((await enqueueSyncOps(allOps.slice(i, i + 200))) === false) {
        console.error('[sync] 基线补推入队失败（IDB 不可写），中止本轮补推待重试')
        return false
      }
    }
    return allOps.length
  }

  /**
   * 重建同步：保留排队内容、重试次数归零，再按「云端缺失」补齐本地数据并推送。
   *
   * 不清空队列：已入队的修改和彻底删除此时已没有 dirty 标记，清掉就再也补不回来
   * （修改永远停在本机，删掉的条目被拉回来）。
   *
   * 存在意义 —— 修复「op 进死信后本地数据永久无法上云」：
   * pushFromQueue 的 op 失败重试到 MAX_PUSH_RETRIES 即被 removeSyncOps 永久移除，
   * 而 fullSync 只推**队列里剩下**的 op，不会重新入队本地数据。于是某批数据一旦
   * 连续推送失败，就再没有第二次机会上云——用户看到的现象是「同步一直失败，
   * 但重试也没用」。
   *
   * 触发该场景的典型 bug（已修）：新账户首次全量推送时，首装种子数据的全局固定 id
   * （b1~b5/sb1/sb2、all/uncategorized/email/...、requires-login 等共 15 项）撞上
   * 别的用户已占的行 → ON CONFLICT DO UPDATE → UPDATE 策略 USING (auth.uid()=user_id)
   * 为假 → `new row violates row-level security policy (USING expression)`。
   * 根因修复见迁移 027（主键 id → (user_id, id)）与 syncRemotePort 不再写死 onConflict；
   * 本函数则负责让**已受损**账户重新拿到上云机会，无需手动重新编辑每条数据。
   *
   * 安全：先拉后推（同 fullSync），他端已有更新时转冲突而不是被旧修改覆盖；
   * 入队按云端 id 探测，已在云端且本地未改的项不重复推，幂等且省流量。
   */
  async function resyncAllToCloud(): Promise<boolean> {
    if (!isLoggedIn.value) return false
    const userId = _getUserId()
    if (!userId) return false
    if (!isSyncAllowedFor(userId)) return false
    if (_syncTimer) {
      clearTimeout(_syncTimer)
      _syncTimer = null
    }
    return withLock('linkvault-sync', async () => {
      await resetSyncOpRetries()
      // pending 标记按队列实际内容重建：多余的会让远端更新一直合不进来，缺少的会被远端静默覆盖
      _clearAllPendingSync()
      const queuedIds = (await drainSyncOps()).map(o => o.itemId)
      _markPendingSync(queuedIds)
      _confirmQueued(queuedIds)
      await reenqueueDeadDeletes(true)
      await reenqueueDeadUpserts(true)
      // 拉取失败时本地可能落后云端，不补推也不报成功；队列原样保留，由定时同步继续
      if (!(await pullChanges(false))) {
        await refreshPendingCount()
        return false
      }
      // #12: 补推入队失败（IDB 不可写）即中止本轮，不继续 push/pull 报 success、
      // 不推进后续 pull 的增量游标
      if ((await _enqueueMissingToCloud(userId)) === false) {
        // 前面的拉取已把状态置为成功，这里必须改回失败，否则界面误报
        syncStore.setSyncStatus('error')
        syncStore.setSyncError(t('sync.failed'))
        syncStore.setSyncErrorKind('server')
        return false
      }
      // 与 initialSync 一致：首轮失败退避 1s 重试一轮，给瞬时故障留恢复窗口
      let pushed = await pushFromQueue()
      if (!pushed && (await syncOpsCount())) {
        await new Promise(r => setTimeout(r, 1000))
        pushed = await pushFromQueue()
      }
      await refreshPendingCount()
      return pushed
    })
  }

  /**
   * 确保本地数据归属当前登录账号（见 lib/dataOwner.ts）。
   * 返回 true 可继续同步；false 表示页面正在重载（已换仓）或换仓失败——调用方立即停手，
   * 不得再做任何读写本地数据 / 云端的动作（包括 E2E 校验值比对与上传）。
   *
   * 必须在 withLock('linkvault-sync') 之外调用（内部自己拿锁；Web Locks 不可重入）。
   */
  async function ensureLocalOwner(): Promise<boolean> {
    const userId = _getUserId()
    if (!userId) return true
    // 账号可能已在其他设备注销。本机数据已归属它时服务端会拒绝写入，后台核对即可；
    // 否则必须等结果：不能把游客数据并进一个已注销的账号，也不必为它换仓
    const closed = import('./useAccountDeletion.js').then(m => m.checkClosedAccount(userId)).catch(() => false)
    if (getDataOwner() === userId && isSyncAllowedFor(userId)) {
      syncStore.ownerBlocked = false
      return true
    }
    if (await closed || _getUserId() !== userId) return false
    // 换仓前把本实例未落盘的编辑写进「原归属账号」的现场，随后整体入仓
    let saved = false
    try { saved = await flushSaveAppData() } catch { /* 保护尚未落盘的旧账号编辑 */ }
    if (_getUserId() !== userId) return false
    if (!saved) {
      unsubscribeRealtime()
      syncStore.ownerBlocked = true
      syncStore.setSyncStatus('error')
      syncStore.setSyncError(t('sync.ownerSwitchFailed'))
      return false
    }
    if (_syncTimer) {
      clearTimeout(_syncTimer)
      _syncTimer = null
    }
    const r = await withLock('linkvault-sync', async () => {
      if (_getUserId() !== userId) return null
      return ensureOwnerFor(userId)
    })
    if (!r) return false
    if (r === 'failed') unsubscribeRealtime()
    syncStore.ownerBlocked = r === 'failed'
    if (r === 'same' || r === 'adopted') return _getUserId() === userId
    if (r === 'switched' || r === 'stale') {
      requestReload()
      return false
    }
    // failed：现场与归属均已回滚，同步总闸保持关闭，下次启动 / 登录再试
    syncStore.setSyncStatus('error')
    syncStore.setSyncError(t('sync.ownerSwitchFailed'))
    return false
  }

  async function initialSync(): Promise<void> {
    const uid = _getUserId()
    if (!uid || _initialized?.uid === uid || !isLoggedIn.value) return
    const session = { uid }
    const current = () => uid === _getUserId() && _initialized === session && !syncStore.ownerBlocked
    _initialized = session

    if (!(await ensureLocalOwner()) || !current()) {
      if (_initialized === session) _initialized = null
      return
    }

    await withLock('linkvault-sync', async () => {
      if (!current()) return
      // CloudBase 专属：老用户首次登录时，把历史数据从 Supabase 时代的 uuid 认领到
      // 当前 CloudBase sub。**必须早于任何按 user_id 的读写**——否则 RLS 会把还没
      // 改写的行全部过滤掉，用户看到空书架，随后对账还会把本地数据当「云端已删」。
      if (!_claimTried) {
        _claimTried = true
        try {
          const r = await getAuthDriver().claimLegacyIdentity()
          if (r.error) {
            console.warn('[sync] claim legacy identity failed:', r.error)
          } else if (r.claimed) {
            const moved = r.moved || {}
            const total = Object.values(moved).reduce((a, b) => a + b, 0)
            lastClaim.value = { count: total, moved }
            console.info('[sync] legacy identity claimed:', moved)
          }
        } catch (e) {
          console.warn('[sync] claim legacy identity error:', e)
        }
      }

      const userId = _getUserId()
      if (!userId || !current()) return

      const pulled = await pullChanges(false)
      // R-RESURRECT：pull 失败（离线/限流/解密中断）时本地视图可能落后云端——此刻
      // 按「云端缺失」补推会把 A 端已删除的条目以旧存活快照推回云端（复活）。故
      // pull 成功才补推；失败侧的本地脏数据由 _onOnline/_onVisibilityChange 的
      // 常规增量链路补上，不因跳过本轮补推而丢失。
      // 跨账号：ensureLocalOwner 已保证本地数据归属当前账号（否则早已换仓重载），
      // 这里的补推只会推当前账号自己的数据。
      if (!current()) return
      if (pulled) {
        // 死信 delete 补偿：重新入队后再统一推送（墓碑已在 pull 合并时阻止复活）
        await reenqueueDeadDeletes()
        // #12: 补推入队失败即中止本轮，不继续后续 push/pull 报 success
        if ((await _enqueueMissingToCloud(userId)) === false) return
      }

      // 首轮基线上传失败退避重试：首次登录/注册的用户要把本机长期积累的成百上千条
      // 数据一次性上云，瞬时故障（限流、握手、冷启动）概率远高于日常增量。
      // pushFromQueue 内部按 MAX_PUSH_RETRIES 累计重试计数，3 次即进死信永久出队——
      // 若首轮全军覆没，这些数据就再没机会上云，而云端空库又会触发对账删除的误判链
      // （见 syncPull 守卫）。故在编排层补两轮退避重试，给瞬时故障留恢复窗口。
      // 仅补 1 轮退避重试，不再多补：pushFromQueue 每次失败都会给 op 累加 retries，
      // 达到 MAX_PUSH_RETRIES 即进死信永久出队。补 2 轮会让首轮故障一次性吃满 3 次
      // 机会、op 直接死信（本地数据再无上云机会，且队列清空会让对账的「队列未清空」
      // 守卫失效）。留一轮给后续常规同步，兼顾瞬时故障恢复与死信语义。
      if (!current()) return
      let pushed = await pushFromQueue()
      if (!pushed && (await syncOpsCount())) {
        await new Promise(r => setTimeout(r, 1000))
        if (!current()) return
        pushed = await pushFromQueue()
      }
      if (!current()) return
      const repulled = await pullChanges(false)
      // 首次拉取失败时上面的推送会被拦下；这次拉成功了就补推，不必等下一轮定时同步
      if (!pulled && repulled && current()) await pushFromQueue()
    })

    if (!current()) return
    subscribeRealtime(pollRound)
    triggerAiSync(false)
    await refreshPendingCount()
  }

  // 等锁、慢拉取期间合并唤醒。只留一次尾随同步，联网事件优先，手动操作独立。
  type Wake = 'online' | 'visible'
  let active: { uid: string; generation: number; next?: Wake } | undefined
  function wake(reason: Wake) {
    const uid = _getUserId()
    if (!uid || syncStore.ownerBlocked || !isLoggedIn.value) return
    if (active?.uid === uid && active.generation === wakeGeneration) {
      if (active.next !== 'online') active.next = reason
      return
    }
    const job: NonNullable<typeof active> = { uid, generation: wakeGeneration }
    active = job
    const current = () => job.generation === wakeGeneration && isLoggedIn.value &&
      !syncStore.ownerBlocked && uid === _getUserId()
    const online = reason === 'online'
    if (syncStore.realtimeStatus !== 'connected' && (online || syncStore.realtimeStatus !== 'connecting')) {
      unsubscribeRealtime()
      subscribeRealtime()
    }
    const run = async () => {
      const saved = online ? Promise.resolve(enqueueDirtyAsOps()).then(() => true, () => false) : true
      if (getSyncCircuitSnapshot().msUntilRetry > 0) {
        await saved
        return
      }
      // 离线积压的快照可能已在他端删除，必须先拉后推。拿到锁后再判熔断。
      await withLock('linkvault-sync', async () => {
        if (!await saved || !current()) return
        await guardedBackgroundSync(async () => {
          await reenqueueDeadDeletes()
          if (!current()) return
          if (online || syncStore.autoSync) await reenqueueDeadUpserts()
          if (!current() || !await pullChanges() || !current()) return
          if (!online && !syncStore.autoSync) return
          if (!online) await enqueueDirtyAsOps()
          if (current()) await pushFromQueue()
        })
      })
    }
    void run().catch(() => {}).finally(() => {
      if (active !== job) return
      active = undefined
      if (job.next && current()) wake(job.next)
    })
    triggerAiSync(false)
  }
  function _onOnline() { wake('online') }
  function _onVisibilityChange() {
    if (document.visibilityState === 'visible') wake('visible')
  }

  function detach() {
    wakeGeneration++
    active = undefined
    window.removeEventListener('online', _onOnline)
    document.removeEventListener('visibilitychange', _onVisibilityChange)
  }

  function initOnlineListener() {
    const removePrevious = detachListeners ?? detach
    removePrevious()
    detachListeners = detach
    window.addEventListener('online', _onOnline)
    document.addEventListener('visibilitychange', _onVisibilityChange)
    if (isLoggedIn.value && !syncStore.ownerBlocked) {
      subscribeRealtime(pollRound)
    }
  }

  function destroyOnlineListener() {
    // useAppLifecycle 卸载时会重新调用 useCloudSync，必须移除注册时的闭包。
    detachListeners?.()
    detachListeners = undefined
    unsubscribeRealtime(true)
  }

  /**
   * 登出 + 清同步态（UI 唯一入口）。
   *
   * 为什么要包一层：`auth.signOut()` 在远端失败时返回 false（本地已登出，见 auth store
   * 的「本地登出权威」语义），而调用点原来写的是 `if (ok) await resetSyncState()` ——
   * 离线登出就会跳过清理，把 A 账号残留的 syncOps / _pendingSyncIds 留给 B 账号 push
   * 上云（审计 R1 的原样复现）。清理必须无条件执行，返回值只用于决定是否提示。
   */
  async function signOutAndReset(): Promise<boolean> {
    const ok = await _auth.signOut()
    try {
      await resetSyncState()
    } catch { /* 清理失败也不能让登出流程中断；下次登录 initialSync 仍会走 pull */ }
    return ok
  }

  async function resetSyncState() {
    wakeGeneration++
    _initialized = null
    _claimTried = false
    _lastClaim.value = null
    // 跨账号残留的远端快照会让「内容去重」判定串号（A 的快照参与 B 的 pull 决策），
    // 登出/切账号必须清掉。
    _remoteSnapshots.clear()
    if (_syncTimer) {
      clearTimeout(_syncTimer)
      _syncTimer = null
    }
    syncStore.resetSyncState()
    unsubscribeRealtime()
    // 审计 R1：登出不清 IDB syncOps 队列与模块级 _pendingSyncIds 致跨账号残留——A 登录断网
    // push 失败的 op 留在队列（storage.ts 的 db 是模块级单例跨账号共享），onLogout 调本函数
    // 不清，B 登录 initialSync→pushFromQueue→drainSyncOps 拉出 A 残留 op（op.data 含旧账号
    // 书签内容）用 B userId 推到 B 云端 → A 的书签出现在 B 云端。登出/切账号必须清队列与 pending。
    await clearAllSyncOps()
    _clearAllPendingSync()
    syncStore.setPendingCount(0)
    // A 账号留下的死信墓碑（localStorage + 2s 内存缓存）会被 B 的 reenqueueDeadDeletes
    // 用 B 的 userId 推上云，并让 isDeadDelete 在 pull 里跳过 B 的同 id 行；
    // 残留的 open 熔断还会挡住 B 的自动同步。两者都必须随登出复位。
    try {
      const { clearAllDeadDeletes } = await import('./syncPending.js')
      const { clearAllDeadUpserts } = await import('./syncPush.js')
      clearAllDeadDeletes()
      clearAllDeadUpserts()
    } catch { /* 模块不可用时忽略，不阻断登出 */ }
    __resetSyncCircuit()
  }

  function requestSyncAfterResolve() {
    void debouncedSync().catch(e => console.warn('[sync] 冲突解决后触发同步失败:', e))
  }

  return {
    syncStatus: toRef(syncStore, 'syncStatus'),
    lastSyncAt: toRef(syncStore, 'lastSyncAt'),
    syncError: toRef(syncStore, 'syncError'),
    syncErrorKind: toRef(syncStore, 'syncErrorKind'),
    autoSync: toRef(syncStore, 'autoSync'),
    pendingCount: toRef(syncStore, 'pendingCount'),
    pendingLockedCount: toRef(syncStore, 'pendingLockedCount'),
    realtimeStatus: toRef(syncStore, 'realtimeStatus'),
    syncLabel, unqueuedCount,
    lastClaim,

    pushToCloud: pushFromQueue, pullFromCloud: pullChanges, fullSync,
    debouncedSync, syncImmediate, initialSync, ensureLocalOwner, resetSyncState, signOutAndReset, resyncAllToCloud,
    initOnlineListener, destroyOnlineListener,
    refreshPendingCount,

    subscribeRealtime: () => subscribeRealtime(pollRound),
    unsubscribeRealtime,
    fetchHistory: (itemId: string) => fetchHistory(itemId),
    restoreFromHistory: (historyId: number, itemId: string, itemType: 'bookmark' | 'group') =>
      restoreFromHistory(historyId, itemId, itemType),

    conflicts: toRef(syncStore, 'conflicts'),
    conflictBannerDismissed: toRef(syncStore, 'conflictBannerDismissed'),
    // 保留本地时要把本地版本推上云。debouncedSync 自带登录 / 自动同步门控，不满足时不做事；
    // 触发失败不能打断冲突解决。
    resolveConflict: (idOrKey: string, keepLocal: boolean, type?: EntityType) => {
      if (resolveConflict(idOrKey, keepLocal, type)) requestSyncAfterResolve()
    },
    resolveAllConflicts: (keepLocal: boolean) => {
      if (resolveAllConflicts(keepLocal)) requestSyncAfterResolve()
    },
    resetConflictBannerDismissed: syncStore.resetConflictBanner,

    // 分享 API 实现见 syncShare；保留 facade 字段兼容旧调用方
    setGroupPublic, fetchPublicGroup,
  }
}
