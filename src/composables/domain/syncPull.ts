/**
 * syncPull — selectSince + decrypt + merge + soft-delete + reconcile
 */
import { sameVersions } from './syncPortCore.js'
import { isSyncAllowedFor } from '../../lib/dataOwner.js'
import { useDataStore } from '../../stores/data.js'
import { useSyncStore } from '../../stores/sync.js'
import { saveAppData } from '../../stores/app.js'
import { useUIStore } from '../../stores/ui.js'
import { useE2ECipher } from './e2eCipher.js'
import type { EntityType } from '../../types.js'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'
import { FROM_REMOTE, type AnyRemoteRow } from './useSyncMapping.js'
import { entityTypeToTable, SYNC_ENTITY_ORDER } from './syncMappingTables.js'
import { _getUserId } from './useSyncHistory.js'
import { getSyncRemotePort } from './syncRemotePort.js'
import { drainSyncOps, enqueueSyncOps, type SyncOp } from '../../stores/storage.js'
import { _mergeIntoLocal, _deleteWithoutEcho, dropDeletedMembers, _permanentDeleteWithoutEcho } from './syncLocalMerge.js'
import { _isPendingSync, _refreshQueued, markSyncBaseline } from './syncPending.js'
import { countPendingSync } from './syncPush.js'
import { _partitionRemoteDuplicates, _referencedBookmarkIds, _remoteTombstoneOps } from './syncDedup.js'
import { recordSyncFailure, recordSyncSuccess, classifySyncError } from './syncCircuit.js'

// 写盘失败后重拉可能得到相同的内存内容，仍须重试持久化再推进水位。
const needsSave = new WeakSet<object>()

/** 拉取远端变更（full=true 时 since=0 且启用 full-absent 对账） */
export async function pullChanges(full = false): Promise<boolean> {
  const ui = useUIStore()
  if (ui.curSpace !== 'main') return false
  const syncStore = useSyncStore()
  const userId = _getUserId()
  if (!userId) return false
  // 同步总闸：不把当前账号的云端数据合并进别的账号的本地数据（否则换回原账号时会被推上去）
  if (!isSyncAllowedFor(userId)) return false
  if (!navigator.onLine) { syncStore.setSyncError('网络离线'); syncStore.setSyncErrorKind('network'); return false }

  syncStore.setSyncStatus('syncing')
  syncStore.setSyncError(null)
  syncStore.setSyncErrorKind(null)

  try {
    const startedAt = Date.now()
    const startedMono = performance.now()
    const { isUnlocked, getKey } = useE2ECipher()
    const unlocked = isUnlocked.value
    const keyAtStart = getKey()
    const since = full ? 0 : syncStore.pullSince(unlocked)
    const freshFrom = syncStore.freshSince(unlocked)
    const port = getSyncRemotePort()

    // 空账号没有可用增量游标，继续按原频率检查，避免每 20 秒全表读取。
    if (!since && port.selectDelta) port.slowPoll = true
    const inlineDeletes = port.inlineSoftDeletes || (full && port.versionedIds)
    // 各批查询并行发出。软删批次与（full 时的）全量 ID 对账必须在 _mergeIntoLocal
    // 之前拿到：对账守卫需要「云端该类型是否曾有过数据」的判据（allIds + softDeleted
    // 双路），否则首次注册用户（云端空库）的本地整库会被对账删光。
    const [sinceResults, softDelResults, reconcileQueries] = await Promise.all([
      since > 0 && port.selectDelta
        ? port.selectDelta(SYNC_ENTITY_ORDER.map(type => entityTypeToTable[type]), userId, since)
        : Promise.all(SYNC_ENTITY_ORDER.map(type => port.selectSince(entityTypeToTable[type], userId, since))),
      inlineDeletes
        ? Promise.resolve(SYNC_ENTITY_ORDER.map(() => ({ data: [], error: null })))
        : Promise.all(SYNC_ENTITY_ORDER.map(type => port.selectSoftDeleted(entityTypeToTable[type], userId, since))),
      full
        ? Promise.all(SYNC_ENTITY_ORDER.map(type => port.selectAllIds(entityTypeToTable[type], userId, true)))
        : Promise.resolve(null),
    ])
    const receivedMono = performance.now()
    // 空表必须明确返回 []。缺表或 null 不能作为推进同步游标的依据。
    if (sinceResults.length !== SYNC_ENTITY_ORDER.length) throw Error('同步响应不完整')
    for (const r of sinceResults) {
      if (r.error) throw new Error(r.error.message)
      if (!Array.isArray(r.data)) throw Error('同步响应不完整')
    }
    // #2: 软删批次任一表查询失败必须整轮中止。旧实现只在逐表循环里
    // `console.warn + continue`，末尾仍 setLastSyncAt / recordSyncSuccess —— 该表的
    // 墓碑时间戳落在下次 gt(since) 之外，删除永久复活且 UI 显示「同步成功」。
    // 与 sinceResults 同一 fail-fast 口径：throw 走 catch（不推进游标、不记成功），
    // 且在任何本地 merge / 入队之前拦下，避免留下半轮写入。
    for (const r of softDelResults) {
      if (r.error) throw new Error(r.error.message)
      if (!Array.isArray(r.data)) throw Error('同步响应不完整')
    }

    const ds = useDataStore()
    const e2e = useE2ECipher()

    // 四张表是分开读的：他端恰好在分类读完之后新建分类并移入书签，这里就认不得它，
    // 随后的清理会把书签打回「未分类」并推上云。遇到没见过的分类就补读一次。
    const catIdx = SYNC_ENTITY_ORDER.indexOf('category')
    const knownCats = new Set((sinceResults[catIdx].data ?? []).map(r => (r as { id: string }).id))
    if (sinceResults.some((r, i) => i !== catIdx && ((r.data ?? []) as Array<{ category_id?: string | null }>).some(({ category_id: c }) =>
      c && c !== CAT_ALL && c !== CAT_UNCATEGORIZED && !knownCats.has(c) && !ds.categoryMap[c]))) {
      const again = await port.selectSince('categories', userId, since)
      if (again.error) throw new Error(again.error.message)
      if (!Array.isArray(again.data)) throw Error('同步响应不完整')
      sinceResults[catIdx] = again
    }

    // 单表分页稳定仍不能保证正文、软删和独立清单是同一批版本。漂移只重读该表一次。
    if (port.versionedIds && reconcileQueries) {
      for (const [i, type] of SYNC_ENTITY_ORDER.entries()) {
        const manifest = reconcileQueries[i]
        if (manifest.error) throw Error(manifest.error.message)
        if (!Array.isArray(manifest.data)) throw Error('同步响应不完整')
        if (sameVersions(sinceResults[i].data, manifest.data)) continue
        const table = entityTypeToTable[type]
        const [rows, ids] = await Promise.all([
          port.selectSince(table, userId, 0), port.selectAllIds(table, userId, true),
        ])
        if (rows.error || ids.error || !Array.isArray(rows.data) || !Array.isArray(ids.data)
          || !sameVersions(rows.data, ids.data)) throw Error('同步期间云端数据发生变化，请重试')
        sinceResults[i] = rows
        reconcileQueries[i] = ids
      }
    }
    if (inlineDeletes) {
      // 变动正文包含软删行，复用同一版本，避免独立读到已被撤销的软删。
      for (const [i, result] of sinceResults.entries()) {
        const rows = (result.data ?? []) as Array<{ id: string; deleted_at?: unknown; updated_at_num?: number }>
        softDelResults[i] = { data: rows.filter(r => r.deleted_at != null), error: null }
      }
    }

    type RemoteRow = { id: string; updatedAt?: number; deletedAt?: number }
    const remotes: Record<EntityType, RemoteRow[]> = {
      category: [], bookmark: [], group: [], attribute: [],
    }
    // 同一份索引既用于合并判新，也用于锁定后回退游标，避免逐条扫描远端行。
    const freshByType: Record<EntityType, Map<string, number>> = {
      category: new Map(), bookmark: new Map(), group: new Map(), attribute: new Map(),
    }
    for (let i = 0; i < SYNC_ENTITY_ORDER.length; i++) {
      const type = SYNC_ENTITY_ORDER[i]
      const rows = (sinceResults[i].data ?? []) as Array<RemoteRow & { updated_at?: string }>
      if (freshFrom) {
        for (const r of rows) {
          const at = Date.parse(r.updated_at ?? '')
          if (at > freshFrom) freshByType[type].set(r.id, at)
        }
      }
      remotes[type] = rows.map(r => FROM_REMOTE[type](r as AnyRemoteRow)).filter(Boolean) as RemoteRow[]
    }

    if (e2e.isUnlocked.value) {
      // T 带 Record<string, unknown> 约束以满足 decryptItem 入参（远端行映射产物均为
      // z.infer 对象别名，天然满足；无需 as any）。decryptItem<T> 已保返回 T，不再二次断言。
      const decryptList = async <T extends { id: string } & Record<string, unknown>>(arr: T[], type: EntityType): Promise<T[]> => {
        const out: T[] = []
        for (const item of arr) {
          if (!e2e.isUnlocked.value) break
          const decrypted = await e2e.decryptItem(type, item)
          if (e2e.isUnlocked.value) out.push(decrypted)
        }
        return out
      }
      for (const type of SYNC_ENTITY_ORDER) {
        const list = remotes[type]
        remotes[type] = await decryptList(list, type)
      }
      if (!e2e.isUnlocked.value) {
        syncStore.setSyncStatus('idle')
        return false
      }
    }

    const localByType: Record<EntityType, RemoteRow[]> = {
      category: ds.categories,
      bookmark: ds.bookmarks,
      group: ds.siblingGroups,
      attribute: ds.customAttributes,
    }

    // ── 全量对账守卫（full=true 专属）──
    // 背景（真实事故）：本机长期使用后第一次注册登录 → initialSync 的全量 upsert 因
    // 网络/限流失败（云端仍是空库）→ 用户点「重试同步」触发 fullSync → 旧实现的对账
    // 把「远端 selectAllIds 查不到」一律判成「远端已删」，整库被软删进回收站。
    // 本系统删除走软删（deleted_at + selectSoftDeleted 同步），「某类型云端零行」
    // 只可能是「本地数据尚未上云」，不是「用户在别处把数据清空」。据此逐类关闭对账删除。
    const remoteAllIds: Record<EntityType, Set<string>> | null = full ? {
      category: new Set(), bookmark: new Set(), group: new Set(), attribute: new Set(),
    } : null
    const allowReconcile: Record<EntityType, boolean> = {
      category: true, bookmark: true, group: true, attribute: true,
    }
    if (full && reconcileQueries) {
      for (let i = 0; i < SYNC_ENTITY_ORDER.length; i++) {
        const type = SYNC_ENTITY_ORDER[i]
        const r = reconcileQueries[i]
        if (r.error) {
          console.warn('[sync] reconcile id query failed, skipping reconcileDelete this round:', r.error)
          allowReconcile[type] = false
          continue
        }
        for (const row of r.data || []) remoteAllIds![type].add((row as { id: string }).id)
        // 2026-12-06 万级压测：selectAllIds 是 offset 分页（range），分页期间他端物理删除
        // 一条已取过页的行 → 后续行整体前移一位 → 页边界那一行「存活却未返回」→ 被下方
        // reconcileDelete 当成云端已删软删，同轮墓碑重申再把删除推上云（真实扩散到全部设备）。
        // full 模式 selectSince(since=0) 本就返回全表（另一条排序/分页路径），两路 id 取并集，
        // 单路跳行不再构成「缺失」证据。
        for (const row of (sinceResults[i].data ?? []) as Array<{ id?: unknown }>) {
          if (typeof row?.id === 'string') remoteAllIds![type].add(row.id)
        }
      }
    }

    // 队列未清空守卫：还有失败待重试的 op ⇒ 本地存在未成功上云的变更。此时对账删除
    // 会把「推送失败」误判成「远端已删」，整批灭掉用户数据。有积压就整轮不删除。
    // 同一份队列也用来认出「还没上云的修改」：刷新后内存标记已丢，只有队列还记得。
    const queuedOps = await _refreshQueued(drainSyncOps)
    const pendingOps = queuedOps.length
    const queueBackedUp = pendingOps > 0

    // ── 离线重复创建的内容级去重（同 URL 书签 / 同名同分类组）──
    // 场景：在线保存→已上云（行 X）；离线又保存一次（本地新 ID，行 Y）；登录后
    // initialSync pull 把 X 当新项 insert、push 又把 Y 上云 → 云端/本地各留一份重复。
    // 口径见 syncDedup.ts：候选重复必须以云端全量 ID 探测复核「本地项从未上云」才去重
    // ——本地项已在云端时，远端同键 insert 是多端各存一份的合法重复，绝不能动。
    // 内容或账号有差别、或远端行被引用时不算候选，两份都留。
    // 探测失败 fail-closed：整类本轮不去重（宁留重复不误删）。
    const dupTombstoneOps: Array<Omit<SyncOp, 'id' | 'retries'>> = []
    const isUnsyncedLocal = (id: string) =>
      ds._dirtyIds.has(id) || ds._newIds.has(id) || _isPendingSync(id)
    // full 模式已有权威 remoteAllIds 直接复用；增量模式仅在发现候选时按表探测一次
    const cloudIdsCache = new Map<EntityType, Set<string>>()
    const getCloudIds = async (type: EntityType): Promise<Set<string> | null> => {
      if (full && remoteAllIds) return remoteAllIds[type]
      const cached = cloudIdsCache.get(type)
      if (cached) return cached
      const r = await port.selectAllIds(entityTypeToTable[type], userId)
      if (r.error) return null
      const ids = new Set((r.data || []).map(row => (row as { id: string }).id))
      cloudIdsCache.set(type, ids)
      return ids
    }
    const referenced = _referencedBookmarkIds(
      [...ds.bookmarks, ...(remotes.bookmark as Array<{ parentId?: string | null }>)],
      [...ds.siblingGroups, ...(remotes.group as Array<{ bookmarkIds?: string[] }>)],
    )
    for (const type of SYNC_ENTITY_ORDER) {
      const { clean, candidates } = _partitionRemoteDuplicates(localByType[type], remotes[type], type, referenced)
      if (!candidates.length) { remotes[type] = clean; continue }
      const cloudIds = await getCloudIds(type)
      // 探测失败或全部候选未确认：远端行原样保留（concat 回未确认候选）
      const unconfirmed = candidates.filter(c => !cloudIds || cloudIds.has(c.localId))
      const confirmed = candidates.filter(c => cloudIds && !cloudIds.has(c.localId))
      if (!confirmed.length) {
        remotes[type] = clean.concat(unconfirmed.map(c => c.remote))
        if (!cloudIds) {
          console.warn(`[sync] 去重探测 ${entityTypeToTable[type]} 失败，本轮跳过该类去重`)
        }
        continue
      }
      const confirmedRemoteIds = new Set(confirmed.map(c => c.remote.id))
      remotes[type] = clean.concat(unconfirmed.map(c => c.remote).filter(r => !confirmedRemoteIds.has(r.id)))
      for (const c of confirmed) {
        dupTombstoneOps.push(..._remoteTombstoneOps([c], type, userId))
        // 本地留存项若此刻不脏（如刷新后内存 dirty 丢失），标脏确保下一轮 push 一定上云
        if (!isUnsyncedLocal(c.localId)) ds._markDirty(c.localId)
        console.info(
          `[sync] 去重：远端 ${entityTypeToTable[type]}#${c.remote.id} 与本地未上云项 ${c.localId} 内容重复，跳过插入并将远端行墓碑入队`,
        )
      }
    }

    // 逐类判定是否允许对账删除（full-absent-delete + reconcileDelete 共用）
    if (full && remoteAllIds) {
      for (let i = 0; i < SYNC_ENTITY_ORDER.length; i++) {
        const type = SYNC_ENTITY_ORDER[i]
        if (!allowReconcile[type]) continue
        if (remoteAllIds[type].size > 0) continue
        if ((softDelResults[i].data?.length ?? 0) > 0) continue
        // 云端该类型一行都没有（含软删行）：判定「本地数据尚未上云」，整类不删。
        // 仅当本地确实有存活项时才告警——多数账号根本没有 custom_attributes，
        // 无脑 warn 会让每次 fullSync 刷屏，掩盖真实异常。
        allowReconcile[type] = false
        const localAlive = localByType[type].some(i => !i.deletedAt)
        if (localAlive) {
          console.warn(
            `[sync] 云端 ${entityTypeToTable[type]} 为空且本地有存活数据，判定尚未上云，跳过对账删除`,
          )
        }
      }
    }
    if (full && queueBackedUp) {
      console.warn(`[sync] 仍有 ${pendingOps} 条待重试同步 op，跳过本轮对账删除，避免误删未上云数据`)
    }

    // 记录本次 pull 启动前本地已处于回收站的 ID 集：
    // 用于区分「原本已在回收站发霉、云端已彻底清空的幽灵项（全量对账应彻底物理抹除）」
    // 与「原本存活但在云端缺失、本次 pull 防灾软删进回收站的项（应保留在回收站防误删）」。
    const preTrashedIds: Record<EntityType, Set<string>> = {
      category: new Set(), bookmark: new Set(), group: new Set(), attribute: new Set(),
    }
    if (full) {
      for (const type of SYNC_ENTITY_ORDER) {
        for (const item of localByType[type]) {
          if (item.deletedAt) preTrashedIds[type].add(item.id)
        }
      }
    }

    // 跟踪本次 pull 是否实际产生本地变更（insert/assign/revive/soft-delete/reconcileDelete）。
    // 末尾据此决定是否 saveAppData：空 pull（远端无新变更、本地无对账删除）跳过 IDB 写入，
    // 避免每次 realtime/visible 触发的增量 pull 都无效落盘。lastSyncAt/syncStatus 不受影响。
    const stillCurrent = () => ui.curSpace === 'main' && _getUserId() === userId && isSyncAllowedFor(userId)
    if (!stillCurrent()) return false
    let localChanged = false
    // 锁定时跳过的他端改动：解锁后要重读，否则游标越过后再也看不到
    // 拉取途中被锁过（哪怕又解开了）也算：那段时间收到的密文没解开
    const readable = unlocked && isUnlocked.value && getKey() === keyAtStart
    let lockedAt = readable ? 0 : syncStore.lockedSince()
    const onLocked = (type: EntityType) => (id: string) => {
      const at = freshByType[type].get(id)
      if (!readable && at) lockedAt = lockedAt ? Math.min(lockedAt, at) : at
    }
    /** 本轮由全量对账推断软删的 id（墓碑重申须排除，见下） */
    const reconciledThisRound = new Set<string>()
    for (const type of SYNC_ENTITY_ORDER) {
      _mergeIntoLocal(
        localByType[type], remotes[type], type, full,
        () => { localChanged = true },
        full
          ? {
            allowFullAbsentDelete: allowReconcile[type] && !queueBackedUp,
            protectedIds: remoteAllIds?.[type],
            freshIds: freshByType[type],
            onLocked: onLocked(type),
          }
          : { freshIds: freshByType[type], onLocked: onLocked(type) },
      )
    }

    // 去重产生的远端行墓碑入队：其余设备拉到后把各自副本软删进回收站，全设备收敛为一份。
    // 本地数据本身未变（只是跳过了 insert），不计入 localChanged。
    // #12: enqueueSyncOps 返回 false（IDB 配额满/隐私模式）时中止本轮 —— 墓碑静默
    // 不入队会让远端重复行一直留着，且末尾仍报 success。严格判 `=== false`，兼容
    // 返回 undefined 的旧测试桩（视为成功）。throw 走 catch 保留游标、不记成功。
    if (dupTombstoneOps.length && (await enqueueSyncOps(dupTombstoneOps)) === false) {
      throw new Error('去重墓碑入队失败（IDB 不可写）')
    }

    const isLocalAlive: Record<EntityType, (id: string) => boolean> = {
      bookmark: (id) => !!ds.bookmarkMap[id] && !ds.bookmarkMap[id].deletedAt,
      group: (id) => !!ds.groupMap[id] && !ds.groupMap[id].deletedAt,
      category: (id) => {
        const cat = ds.categoryMap[id]
        return !!cat && !cat.deletedAt
      },
      attribute: (id) => {
        const attr = ds.attributeMap[id]
        return !!attr && !attr.deletedAt
      },
    }
    for (let i = 0; i < SYNC_ENTITY_ORDER.length; i++) {
      const type = SYNC_ENTITY_ORDER[i]
      const res = softDelResults[i]
      // #2 主防线已在三批查询返回后统一 fail-fast（见上方 softDelResults 检查），
      // 此处 res.error 理论不可达；保留 throw 作双保险，绝不再 warn+continue 后推进游标。
      if (res.error) throw new Error(res.error.message)
      for (const row of res.data || []) {
        const id = row.id
        // 与 reconcileDelete(122)/merge(115)/Realtime(52) 一致守门：本地 dirty/pending
        // 的 in-flight 编辑项不被远端软删批次静默覆盖（其 upsert 推上去会 revive）
        if (id && isLocalAlive[type](id) && !ds._dirtyIds.has(id) && !_isPendingSync(id)) {
          _deleteWithoutEcho(ds, type, id, row.updated_at_num)
          localChanged = true
        }
      }
    }

    // 全量 ID 对账（远端物理删除兜底）仅 full=true 时跑：本系统删除走软删
    //（deleted_at 列，上一段 selectSoftDeleted 已覆盖），远端物理删除是正常流程
    // 不该发生的边缘情形。旧实现每次常规 pull（lastSyncAt>0）都发 4 张表全量
    // selectAllIds，对长期使用、只增不减的账号 payload 维持高位，常规增量 pull
    // 本只需 selectSince + selectSoftDeleted（均为 since 增量）。降频到 fullSync：
    // 物理删除兜底延迟到下次 fullSync（vis 后即触发一次），实时性可接受，常规 pull
    // 流量显著降低。CloudBase 增量的软删已包含在正文中。
    if (full && remoteAllIds && reconcileQueries) {
      const reconcileDelete = (type: EntityType, id: string) => {
        if (ds._dirtyIds.has(id) || _isPendingSync(id)) return
        _deleteWithoutEcho(ds, type, id)
        reconciledThisRound.add(id)
        localChanged = true
      }
      const reconcilePermanentDelete = (type: EntityType, id: string) => {
        if (ds._dirtyIds.has(id) || _isPendingSync(id)) return
        _permanentDeleteWithoutEcho(ds, type, id)
        localChanged = true
      }
      const localByEntity: Record<EntityType, Array<{ id: string; deletedAt?: number }>> = {
        category: ds.categories,
        bookmark: ds.bookmarks,
        group: ds.siblingGroups,
        attribute: ds.customAttributes,
      }
      // lastSyncAt>0：与 full-absent-delete 对称——从未同步过的账号（fresh）不做
      // 对账删除，否则「登录即清空」。旧实现此处缺该守门，是本事故的直接成因之一。
      const canReconcile = syncStore.lastSyncAt > 0
      for (const type of SYNC_ENTITY_ORDER) {
        if (!canReconcile || !allowReconcile[type] || queueBackedUp) continue
        for (const item of [...localByEntity[type]]) {
          if (remoteAllIds[type].has(item.id)) continue
          // 虚拟分类（全部/未分类）是本地常量：未重排过分类的用户云端 categories
          // 表从未有它们的记录，对账不得当「远端已删」软删，否则侧栏两项消失。
          if (type === 'category' && (item.id === CAT_ALL || item.id === CAT_UNCATEGORIZED)) continue
          if (preTrashedIds[type].has(item.id)) {
            // 本地原本已在回收站且云端全表缺失（包含软删行）：远端已物理彻底删除，本机直接物理清除防发霉复活
            reconcilePermanentDelete(type, item.id)
          } else if (!item.deletedAt) {
            // 本地存活但云端缺失：软删进回收站防误删
            reconcileDelete(type, item.id)
          }
        }
      }
    }

    // R-RESURRECT 反向对账（仅 full）：「云端存活但 updated_at_num 早于本地墓碑」
    // 是他端旧存活快照复活后的残留分叉（032 触发器落地前的历史数据 / 时钟偏差放行
    // 的更晚编辑被人工撤销等）——复活行携带旧 updated_at_num，合并时会被
    // 判为更旧而跳过，需要把本地墓碑重推上云收敛。正规复活（远端时间更新）
    // 走 revive-assign 分支已把本地复活，不会进入本分支；dirty/pending 项交给常规
    // 推送链路，不重复入队。
    if (full) {
      const remoteAliveAt: Record<EntityType, Map<string, number>> = {
        category: new Map(), bookmark: new Map(), group: new Map(), attribute: new Map(),
      }
      for (const type of SYNC_ENTITY_ORDER) {
        for (const r of remotes[type]) {
          if (!r.deletedAt) remoteAliveAt[type].set(r.id, r.updatedAt || 0)
        }
      }
      const locals: Record<EntityType, Array<{ id: string; updatedAt?: number; deletedAt?: number }>> = {
        category: ds.categories,
        bookmark: ds.bookmarks,
        group: ds.siblingGroups,
        attribute: ds.customAttributes,
      }
      const reassertOps: Array<Omit<SyncOp, 'id' | 'retries'>> = []
      for (const type of SYNC_ENTITY_ORDER) {
        for (const item of locals[type]) {
          if (!item.deletedAt) continue
          const remoteUpdatedAt = remoteAliveAt[type].get(item.id)
          if (remoteUpdatedAt === undefined) continue
          if (ds._dirtyIds.has(item.id) || _isPendingSync(item.id)) continue
          // 本轮对账刚软删的项不重申：它的「删除」只是「云端没返回该 id」的推断（updatedAt
          // 被 _deleteEntity 刷成 now，必然新于远端），不是用户删除——重申会把推断升级成真删除。
          if (reconciledThisRound.has(item.id)) continue
          if ((item.updatedAt || 0) <= remoteUpdatedAt) continue
          reassertOps.push({
            action: 'upsert', table: entityTypeToTable[type], itemId: item.id,
            data: { ...item, _userId: userId },
            ts: item.updatedAt || Date.now(),
          })
        }
      }
      if (reassertOps.length) {
        console.warn(`[sync] 墓碑重申：${reassertOps.length} 项云端存活但早于本地删除时间，重新入队墓碑`)
        // #12: 入队失败中止本轮，否则墓碑重申静默丢失、删除仍被复活却报 success
        if ((await enqueueSyncOps(reassertOps)) === false) {
          throw new Error('墓碑重申入队失败（IDB 不可写）')
        }
      }
    }

    // B-12+：pull 的 assign/insert 会把云端 order 就地覆盖进本地（含虚拟分类），
    // 云端存量可能是 B-12 修复前的毫秒戳（超界）——立即归一化为序号并 markDirty
    // 回推，避免乱序持续到下次 reload；AppNav 另有渲染层置顶兜底。
    ds._normalizeCategoryOrders()
    ds._syncMaps()
    if (dropDeletedMembers(ds)) localChanged = true
    // 仅本次 pull 实际改写本地时落盘：空 pull（远端无新变更、无对账删除）跳过 IDB 写，
    // 避免 realtime/visible 高频触发的增量 pull 每次都无效落盘。lastSyncAt 仍推进，
    // 标记本次对账点；本地数据未变则无需持久化。
    if (!stillCurrent()) return false
    if (localChanged || needsSave.has(ds)) {
      needsSave.add(ds)
      if (await saveAppData() === false) throw new Error('同步数据未能保存到本机')
      needsSave.delete(ds)
    }
    try { syncStore.setPendingCount(await countPendingSync()) } catch { /* ignore */ }

    if (!stillCurrent()) return false
    // 长拉取期间已读页上的新写入由下一轮覆盖。
    syncStore.setLastSyncAt(startedAt)
    syncStore.advancePull(sinceResults.flatMap(r => (r.data ?? []) as Array<{ updated_at?: unknown }>), startedMono, receivedMono)
    syncStore.setLockedSince(lockedAt)
    markSyncBaseline(userId)
    syncStore.setSyncStatus('success')
    syncStore.setSyncErrorKind(null)
    recordSyncSuccess()
    return true
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : '同步失败'
    syncStore.setSyncStatus('error')
    syncStore.setSyncError(msg)
    syncStore.setSyncErrorKind(classifySyncError(msg))
    recordSyncFailure(msg)
    console.warn('[sync] pull failed:', e)
    return false
  }
}
