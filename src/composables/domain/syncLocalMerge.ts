/**
 * syncLocalMerge — 远端 → 本地 store 副作用（decision 执行层）
 *
 * 决策纯函数见 syncMergeCore；Realtime 与 pull 共用。
 */
import { useDataStore } from '../../stores/data.js'
import { useSyncStore } from '../../stores/sync.js'
import { isConflictVersionResolved } from '../../lib/syncResolvedConflicts.js'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'
import { decideRemoteApply, sanitizeRemoteTimestamp } from './syncMergeCore.js'
import {
  _isPendingSync, _isQueuedDelete, _isQueuedMembers, _isQueuedNotes, _isQueuedVersion, hasSyncBaseline, isDeadDelete, isDeadUpsert,
} from './syncPending.js'
import { _getUserId } from './useSyncHistory.js'
import { getGroupBase, mergeMembers, sameMembers, settleGroupBase } from '../../lib/groupMembers.js'
import { isPlainNotes, patchCards, pickCards } from '../../lib/groupCards.js'
import { entityTypeToTable } from './syncMappingTables.js'
import { cloneDeep } from '../../lib/clone.js'
import { EditorManager } from '../../lib/editor.js'
import type { EntityType, SiblingGroup } from '../../types.js'

// UI-only 字段：不参与云端同步（展开/收起、聚焦、编辑态等纯本地状态）
const NON_SYNC_FIELDS = new Set(['isExpanded'])

type DataStore = ReturnType<typeof useDataStore>

/** EntityType → data store 软删入口（单一查表，避免两处 switch 漂移） */
const _deleteHandlers: Record<EntityType, (ds: DataStore, id: string) => void> = {
  bookmark: (ds, id) => ds.deleteBookmark(id),
  group: (ds, id) => ds.deleteGroup(id),
  category: (ds, id) => ds.deleteCategory(id),
  attribute: (ds, id) => ds.deleteAttribute(id),
}

function _deleteEntity(ds: DataStore, type: EntityType, id: string) {
  _deleteHandlers[type]?.(ds, id)
}

/**
 * 远端 carry 一个父书签的 DELETE（=远端永久删，软删走 upsert 不发 DELETE）时，本机须把
 * 其存活后代解孤儿（parentId 置空让其顶层可见），与远端 permanentDeleteBookmark 的 RC-1
 * 策略一致——远端永久删父会把后代 parentId 置 null 变顶层可见，但**不会**为后代推 DELETE op
 * （仅推父 DELETE + 后代 parentId=null 的 upsert）。若本机此时未收到后代 upsert（非 full
 * 同步漏收 / race window），后代 parentId 仍指向已删父 → `filteredBookmarks` 的 `!parentId`
 * 过滤排除 → 网格静默丢失（仍可被搜索找到，父恢复后重接，故非永久丢失）。
 * 这里在软删父之前先收集后代（childrenMap 排除软删），软删父后用 updateBookmark 正规解
 * 孤儿（维护 _childrenIdx + dirty），并通过外层回声清洗让这些更改不回推远端（远端已先行置
 * null，本机只是补齐漏收 race）。
 */
function _collectLiveDescendants(ds: DataStore, rootId: string): string[] {
  const children = ds.childrenMap[rootId]
  if (!children?.length) return []
  const ids: string[] = []
  const visited = new Set<string>([rootId])
  const stack = children.map(c => c.id)
  while (stack.length) {
    const cid = stack.pop()!
    if (visited.has(cid)) continue
    visited.add(cid)
    ids.push(cid)
    const grands = ds.childrenMap[cid]
    if (grands?.length) stack.push(...grands.map(g => g.id))
  }
  return ids
}

/** 远端 DELETE/软删合并触发的本机删除：清衍生 dirty，避免回声推送 */
export function _deleteWithoutEcho(
  ds: DataStore,
  type: EntityType,
  id: string,
) {
  // bookmark 父被删前先记录存活后代，软删父后将后代解孤儿（与远端 permanentDelete 对齐）
  const descendantIds = type === 'bookmark' ? _collectLiveDescendants(ds, id) : []
  const affectedIds = new Set([id, ...descendantIds])
  const dirtyBefore = new Set(ds._dirtyIds)
  const changedBefore = new Set(ds._changedFields.keys())
  _deleteEntity(ds, type, id)
  // 解孤儿：软删父后存活后代 parentId 置 null 变顶层可见，updateBookmark 维护 _childrenIdx。
  // 绕过 updateBookmark 会留脏 _childrenIdx（父仍驻留数组或后续恢复时索引错位）。
  for (const cid of descendantIds) {
    const cbm = ds._bmMap[cid]
    if (cbm && !cbm.deletedAt) ds.updateBookmark(cid, { parentId: null })
  }
  // 回声清理：仅清「dirtyBefore / changedBefore 之外」的衍生 dirty（如子项从所属组
  // bookmarkIds 剔除触发的 group dirty、解孤儿 updateBookmark 自身的 dirty），不回推远端。
  // #24: 旧实现额外用 `|| affectedIds.has(...)` 把受影响集（含存活后代）里**原本就存在**
  // 的 dirty/changedFields 一并清掉 —— 用户未推的后代编辑被静默丢弃。只按 Before 集合
  // 判定，保留用户原本就有的未推编辑；衍生 dirty 仍被清（不在 Before 集合里）。
  for (const did of ds._dirtyIds) if (!dirtyBefore.has(did)) ds._dirtyIds.delete(did)
  for (const cid of ds._changedFields.keys()) if (!changedBefore.has(cid)) ds._changedFields.delete(cid)
  for (const did of affectedIds) ds._newIds.delete(did)
}

const _permanentDeleteHandlers: Record<EntityType, (ds: DataStore, id: string) => void> = {
  bookmark: (ds, id) => ds.permanentDeleteBookmark(id),
  // 远端删除不清图：发起删除的设备已清过；对方若是「移入私密空间」，图片仍被其私密副本引用
  group: (ds, id) => ds.permanentDeleteGroup(id, { keepImages: true }),
  category: (ds, id) => ds.permanentDeleteCategory(id),
  attribute: (ds, id) => ds.permanentDeleteAttribute(id),
}

/** 远端物理删除/墓园对账触发的本机彻底物理删除：清衍生 dirty 与 deletedIds，避免回声推送 */
export function _permanentDeleteWithoutEcho(
  ds: DataStore,
  type: EntityType,
  id: string,
) {
  const descendantIds = type === 'bookmark' ? _collectLiveDescendants(ds, id) : []
  const affectedIds = new Set([id, ...descendantIds])
  const dirtyBefore = new Set(ds._dirtyIds)
  const changedBefore = new Set(ds._changedFields.keys())
  const deletedBefore = new Set(ds._deletedIds.keys())

  _permanentDeleteHandlers[type]?.(ds, id)

  for (const did of ds._dirtyIds) if (!dirtyBefore.has(did) || affectedIds.has(did)) ds._dirtyIds.delete(did)
  for (const cid of ds._changedFields.keys()) if (!changedBefore.has(cid) || affectedIds.has(cid)) ds._changedFields.delete(cid)
  for (const did of affectedIds) ds._newIds.delete(did)
  for (const did of ds._deletedIds.keys()) if (!deletedBefore.has(did) || affectedIds.has(did)) ds._deletedIds.delete(did)
  try { useSyncStore().removeConflict(id, type) } catch { /* ignore */ }
}

/** 远端 notes 写回时静默同步开着的编辑器，防止它携带旧内容并在 onUpdate 时覆盖新内容 */
function syncEditorNotes(id: string, notes: string) {
  const ed = EditorManager.get(id)
  if (!ed || typeof ed.getHTML !== 'function') return
  try {
    if (ed.getHTML() !== notes) EditorManager.silentSetContent(id, notes)
  } catch (e) {
    console.warn('[sync] sync editor notes failed:', e)
  }
}

/**
 * 把云端的组成员增减三方合并进本机（名单 + 笔记里的卡片），返回本机是否变化。不标脏：本机的
 * 增减已在待推的 op / 脏标记里，pushFromQueue 推送时取的是最新的名单与笔记。
 */
export function mergeGroupMembers(ds: DataStore, id: string, remoteIds: unknown, remoteNotes?: unknown): boolean {
  const g = ds.groupMap[id]
  if (!g || !Array.isArray(remoteIds)) return false
  const local = g.bookmarkIds || []
  const fields = ds._changedFields.get(id)
  const unsynced = (field: string, queued: boolean) => (ds._dirtyIds.has(id) && (!fields || fields.has(field)))
    || queued || isDeadUpsert('sibling_groups', id, g.updatedAt || 0)
  let base = getGroupBase(id)
  if (!base) {
    // 没有基准却带着名单的待推改动（升级前入队的旧记录等）：无从判断增减，保持本机名单
    if (unsynced('bookmarkIds', _isQueuedMembers(id))) return false
    base = local
  }
  const cloud = remoteIds as string[]
  const merged = mergeMembers(base, local, cloud)
  settleGroupBase(id, cloud, merged)

  const notes = g.notes
  if (isPlainNotes(notes)) {
    if (!unsynced('notes', _isQueuedNotes(id)) && isPlainNotes(remoteNotes)) {
      // 本机没改过笔记：采用云端那份，只补上本机自己的成员增减
      g.notes = patchCards(remoteNotes, {
        remove: without(cloud, merged), add: pickCards(notes, without(merged, cloud)),
      })
      if (g.notes !== notes) syncEditorNotes(id, g.notes)
    } else {
      // 本机正在改：正文保留本机的，只让他端移出 / 加入的卡片跟着走，不打断光标
      const patch = { remove: without(local, merged), add: pickCards(remoteNotes, without(merged, local)) }
      if (patch.remove.length || patch.add.length) {
        g.notes = EditorManager.patchCards(id, patch) ?? patchCards(notes, patch)
      }
    }
  }
  if (sameMembers(merged, local)) return g.notes !== notes
  g.bookmarkIds = merged
  return true
}

const without = (a: readonly string[], b: readonly string[]) => a.filter(x => !b.includes(x))

/**
 * 采用云端版本时的成员与笔记（其余字段已写入 l）。通常以云端为准（他端移出的不能并回来）；仍留有
 * 基准说明本机的成员增减没上过云（推送失败被移出队列、又遇首轮同步按时间取新），合并进去并标脏补推。
 */
function adoptRemoteGroup(ds: DataStore, l: SiblingGroup, r: Partial<SiblingGroup>, local: string[], localNotes: string | undefined) {
  const id = l.id
  let changed = false
  if (Array.isArray(r.bookmarkIds)) {
    const remote = r.bookmarkIds
    const base = getGroupBase(id)
    const next = base
      ? mergeMembers(base, local.filter(b => ds.bookmarkMap[b] && !ds.bookmarkMap[b].deletedAt), remote)
      : [...remote]
    settleGroupBase(id, remote, next)
    l.bookmarkIds = next
    changed = !sameMembers(next, remote)
    if (changed && isPlainNotes(r.notes)) {
      l.notes = patchCards(r.notes, { remove: without(remote, next), add: pickCards(localNotes, without(next, remote)) })
    }
  }
  if (typeof r.notes === 'string') syncEditorNotes(id, l.notes || '')
  if (changed) {
    ds._trackChange(id, 'bookmarkIds')
    if (l.notes !== r.notes) ds._trackChange(id, 'notes')
    ds._markDirty(id)
  }
}

/** 智能合并：远端 → 本地（decision → store 副作用）
 *  onWrite：可选回调，每当本次 merge 实际向本地写入/插入/删除/复活一项时调用，
 *  供调用方（syncPull）据此跳过空 pull 的 saveAppData 落盘。不调用 = 本次无本地变更。
 */
export function _mergeIntoLocal<T extends { id: string; updatedAt?: number; deletedAt?: number }>(
  local: T[], remote: T[], type: EntityType, full = false, onWrite?: () => void,
  opts?: {
    /**
     * 全量对账关闭开关：false 时即便命中 full-absent-delete 条件也降级为 skip。
     * 首次注册用户云端空库时由 pullChanges 置 false（本地数据是「尚未上云」
     * 而非「远端已删」），避免整库被软删进回收站。默认 true 保持旧语义。
     */
    allowFullAbsentDelete?: boolean
    /**
     * 受保护 ID：即使未出现在本次 selectSince 结果里也不得对账删除。
     * 来源 = selectAllIds 全量 ID 查询（权威）。selectSince 是
     * 分页读取，读取期间云端变动可能漏行，若只用 sinceRows 做
     * full-absent-delete 基准就会把「拉不下但确实存在」的行误删。
     */
    protectedIds?: ReadonlySet<string>
  },
) {
  const allowFullAbsentDelete = opts?.allowFullAbsentDelete !== false
  const protectedIds = opts?.protectedIds
  const ds = useDataStore()
  const syncStore = useSyncStore()
  const localMap = new Map(local.map(i => [i.id, i]))
  // 刷新后 lastSyncAt 归 0，但本机同步过该账号：仍要判冲突，否则两边总有一份被静默覆盖
  const syncedAt = syncStore.lastSyncAt || (hasSyncBaseline(_getUserId()) ? 1 : 0)

  for (const rItem of remote) {
    // 本地已彻底删除、但 DELETE 因重试上限进了死信（尚未成功上云）：
    // 忽略远端仍存活的行，否则 fullSync/增量 pull 会把它重新插回本机（删除复活）。
    // 墓碑在 DELETE 真正成功后被 syncPush 清除。
    if (isDeadDelete(entityTypeToTable[type], rItem.id)) continue
    // 同理：彻底删除还在队列里，或刚删完尚未入队
    if (!localMap.has(rItem.id)
      && (_isQueuedDelete(rItem.id) || ds._deletedIds.get(rItem.id) === entityTypeToTable[type])) continue
    const lItem = localMap.get(rItem.id) ?? null
    const decision = decideRemoteApply({
      localItem: lItem,
      remoteItem: rItem,
      isDirty: ds._dirtyIds.has(rItem.id),
      // 推送失败被移出队列、等待补推的修改同样没上云：按 pending 处理，他端更新时报冲突而非静默覆盖。
      // 首轮同步（lastSyncAt=0）判不出冲突，维持原有的按时间取新。
      isPending: _isPendingSync(rItem.id)
        || (syncedAt > 0 && !!lItem && isDeadUpsert(entityTypeToTable[type], rItem.id, lItem.updatedAt || 0)),
      lastSyncAt: syncedAt,
      full,
    })

    switch (decision.action) {
      case 'insert':
        if (rItem.updatedAt) {
          rItem.updatedAt = sanitizeRemoteTimestamp(rItem.updatedAt)
        }
        if (type === 'bookmark' && rItem.id && (rItem as Record<string, unknown>).parentId === rItem.id) {
          ;(rItem as Record<string, unknown>).parentId = null
        }
        local.push(rItem)
        onWrite?.()
        break
      case 'conflict':
        if (_isQueuedVersion(rItem.id, rItem.updatedAt)) break
        // 用户已在**同一远端版本**上裁决过（保留本地/采用云端）就不再重复弹：
        // 否则 resolveConflict 触发的 debouncedSync 会立刻把横幅又挂回来。
        // 远端版本严格更新时（updatedAt 前进）仍然照常判定冲突。
        if (
          lItem
          && !syncStore.getConflict(rItem.id, type)
          && !isConflictVersionResolved(type, rItem.id, Number(rItem.updatedAt) || 0)
        ) {
          syncStore.addConflict({
            id: rItem.id, type,
            local: cloneDeep(lItem),
            remote: cloneDeep(rItem),
          })
          syncStore.resetConflictBanner()
        }
        break
      case 'soft-delete':
        _deleteWithoutEcho(ds, type, rItem.id)
        onWrite?.()
        break
      case 'revive-assign':
        if (lItem) {
          const l = lItem as Record<string, unknown>
          const r = rItem as Record<string, unknown>
          const prevBookmarkIds = Array.isArray(l.bookmarkIds) ? (l.bookmarkIds as string[]).slice() : []
          const prevNotes = l.notes as string | undefined
          for (const k of Object.keys(r)) if (!NON_SYNC_FIELDS.has(k)) l[k] = r[k]
          delete (l as { deletedAt?: unknown }).deletedAt
          // 时钟偏差保护：规整远端时间戳，且确保本地 updatedAt 不倒退
          const safeRemoteUpdatedAt = sanitizeRemoteTimestamp(r.updatedAt as number | undefined)
          l.updatedAt = Math.max(Number(l.updatedAt || 0), safeRemoteUpdatedAt)
          // 书签父自环防御
          if (type === 'bookmark' && l.id && (l as Record<string, unknown>).parentId === l.id) {
            ;(l as Record<string, unknown>).parentId = null
          }
          if (type === 'group') adoptRemoteGroup(ds, l as SiblingGroup, r as Partial<SiblingGroup>, prevBookmarkIds, prevNotes)
          onWrite?.()
        }
        break
      case 'assign':
        if (lItem) {
          const l = lItem as Record<string, unknown>
          const r = rItem as Record<string, unknown>
          const prevBookmarkIds = Array.isArray(l.bookmarkIds) ? (l.bookmarkIds as string[]).slice() : []
          const prevNotes = l.notes as string | undefined
          for (const k of Object.keys(r)) if (!NON_SYNC_FIELDS.has(k)) l[k] = r[k]
          // 时钟偏差保护：规整远端时间戳，且确保本地 updatedAt 不倒退
          const safeRemoteUpdatedAt = sanitizeRemoteTimestamp(r.updatedAt as number | undefined)
          l.updatedAt = Math.max(Number(l.updatedAt || 0), safeRemoteUpdatedAt)
          // 书签父自环防御
          if (type === 'bookmark' && l.id && (l as Record<string, unknown>).parentId === l.id) {
            ;(l as Record<string, unknown>).parentId = null
          }
          if (type === 'group') adoptRemoteGroup(ds, l as SiblingGroup, r as Partial<SiblingGroup>, prevBookmarkIds, prevNotes)
          onWrite?.()
        }
        break
      case 'skip':
        // 本机有未上云的改动且较新：其余字段保留本机，成员与卡片仍要并入他端的增减
        if (type === 'group' && lItem && !rItem.deletedAt
          && (ds._dirtyIds.has(rItem.id) || _isPendingSync(rItem.id))
          && mergeGroupMembers(ds, rItem.id, (rItem as Partial<SiblingGroup>).bookmarkIds, (rItem as Partial<SiblingGroup>).notes)) onWrite?.()
        break
      case 'full-absent-delete':
        break
    }
  }

  if (full) {
    const remoteIds = new Set(remote.map(r => r.id))
    for (let i = local.length - 1; i >= 0; i--) {
      const lItem = local[i]
      if (remoteIds.has(lItem.id)) continue
      // 虚拟分类（全部/未分类）是本地常量，云端 categories 表可能从未有过它们的
      // 记录（未重排过分类的用户从不推送）——全量对账不得把它们当「远端已删」软删。
      if (type === 'category' && (lItem.id === CAT_ALL || lItem.id === CAT_UNCATEGORIZED)) continue
      // selectAllIds 查得到 → 远端确实有此行，本次 selectSince 漏收不代表远端已删
      if (protectedIds?.has(lItem.id)) continue
      const decision = decideRemoteApply({
        localItem: lItem,
        remoteItem: null,
        isDirty: ds._dirtyIds.has(lItem.id),
        isPending: _isPendingSync(lItem.id),
        lastSyncAt: syncStore.lastSyncAt,
        full: true,
        allowFullAbsentDelete,
      })
      if (decision.action !== 'full-absent-delete') continue
      // 复用 _deleteWithoutEcho：bookmark 父被删时一并解孤儿后代 + 统一回声清理，
      // 替代旧 _deleteEntity 单删后只能手动清单体 dirty 的口径。
      _deleteWithoutEcho(ds, type, lItem.id)
      onWrite?.()
    }
  }
}
