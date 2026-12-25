/**
 * useSyncConflict — 同步冲突检测与解决
 *
 * 响应式状态已迁移至 stores/sync.ts (useSyncStore)。
 * 此处仅保留冲突解决逻辑函数。
 */
import { useDataStore } from '../../stores/data.js'
import { useSyncStore } from '../../stores/sync.js'
import { saveAppData } from '../../stores/app.js'
import { EditorManager } from '../../lib/editor.js'
import { _clearPendingSync, forgetDeadUpsert } from './syncPending.js'
import { removeSyncOpsByItemId } from '../../stores/storage.js'
import { entityTypeToTable } from './syncMappingTables.js'
import { settleGroupBase } from '../../lib/groupMembers.js'
import { markConflictResolved } from '../../lib/syncResolvedConflicts.js'
import type { Bookmark, SiblingGroup, Category, CustomAttribute, EntityType } from '../../types.js'

/** 远端快照缓存（非响应式，用于去重判断） */
export const _remoteSnapshots = new Map<string, unknown>()

/**
 * 落盘失败（校验不通过 / 存储不可用 / 意外抛错）不能打断冲突解决：
 * resolveConflict 必须走到 removeConflict，否则横幅会挂在那里、用户点不动。
 * 这里只保证「不抛」，失败由 app.save() 内部提示与日志承载。
 */
function _safeSave(): void {
  try {
    void Promise.resolve(saveAppData()).catch(() => {})
  } catch { /* 忽略：持久化问题不应阻塞冲突状态收敛 */ }
}

/** 按实体类型把远端字段写回 data store（走 update* 保证 dirty/track/map） */
export function _applyRemoteToLocal(type: EntityType, id: string, remote: Record<string, unknown>) {
  const ds = useDataStore()
  const apply: Record<EntityType, () => void> = {
    bookmark: () => ds.updateBookmark(id, remote as Partial<Bookmark>),
    group: () => ds.updateGroup(id, remote as Partial<SiblingGroup>),
    category: () => ds.updateCategory(id, remote as Partial<Category>),
    attribute: () => ds.updateAttribute(id, remote as Partial<CustomAttribute>),
  }
  apply[type]?.()
}

/**
 * 解决单条冲突。返回 true 表示本地版本需要推上云，由 useCloudSync 的 facade 统一触发同步；
 * 本模块不引用 useCloudSync（避免循环依赖），界面一律走 facade，不要直接调这里。
 */
export function resolveConflict(idOrKey: string, keepLocal: boolean, type?: EntityType): boolean {
  const store = useSyncStore()
  const conflict = store.getConflict(idOrKey, type)
  if (!conflict) return false
  // 之后所有按 id 的操作都用冲突记录里的真实 id（idOrKey 可能是 'type:id' 复合键）
  const id = conflict.id
  const ds = useDataStore()
  if (!keepLocal) {
    _applyRemoteToLocal(conflict.type, id, conflict.remote as Record<string, unknown>)
    // 采用远端后必须恢复远端 updatedAt：updateBookmark 会无条件写 Date.now()，
    // 否则本地时间戳可能晚于他端后续更新，isRemoteNewer 判定反转导致静默拒收。
    const remoteTs = Number((conflict.remote as { updatedAt?: number })?.updatedAt)
    if (Number.isFinite(remoteTs) && remoteTs > 0) {
      // 旧实现只有 group/bookmarks 两分支：category/attribute 会去 bookmarks 里找 id，
      // 找不到就不恢复，甚至可能误改同 id 的 bookmark 时间戳。四种类型各自定位。
      const arrByType: Record<string, Array<{ id: string; updatedAt?: number }>> = {
        bookmark: ds.bookmarks,
        group: ds.siblingGroups,
        category: ds.categories,
        attribute: ds.customAttributes,
      }
      const arr = arrByType[conflict.type]
      const item = arr.find(x => x.id === id)
      if (item) (item as { updatedAt: number }).updatedAt = remoteTs
    }
    if (conflict.type === 'group' && typeof (conflict.remote as Record<string, unknown>)?.notes === 'string') {
      try {
        EditorManager.silentSetContent(id, (conflict.remote as Record<string, unknown>).notes as string)
      } catch { /* ignore */ }
    }
    ds._dirtyIds.delete(id)
    ds._newIds.delete(id)
    ds._changedFields.delete(id)
    _clearPendingSync([id])
    void removeSyncOpsByItemId(id, entityTypeToTable[conflict.type])
    // 已放弃本地修改，不能再作为死信补推
    forgetDeadUpsert(entityTypeToTable[conflict.type], id)
    _safeSave()
  } else {
    _clearPendingSync([id])
    // 保留本地：必须确保本地版本能够胜出并回推覆盖云端。
    // 1. 将 updatedAt 递增至严格大于远端时间戳与当前时间的较大值；
    // 2. 调用 update* 触发 _markDirty 与变更追踪，确保入队推送；
    // 3. 落盘持久化 + 触发同步调度。
    const remoteUpdatedAt = (conflict.remote as { updatedAt?: number })?.updatedAt || 0
    const now = Math.max(Date.now(), remoteUpdatedAt + 1)
    if (conflict.type === 'bookmark') ds.updateBookmark(id, { updatedAt: now })
    else if (conflict.type === 'group') ds.updateGroup(id, { updatedAt: now })
    else if (conflict.type === 'category') ds.updateCategory(id, { updatedAt: now })
    else if (conflict.type === 'attribute') ds.updateAttribute(id, { updatedAt: now })
    // #26: updateBookmark/update* 内部无条件写 `updatedAt: Date.now()`，会把上面传入的
    // now（远端时钟超前时 now = remoteUpdatedAt+1 > 本机 Date.now()）覆盖掉 —— 本地时间戳
    // 退回本机时间、小于他端 → isRemoteNewer 判定反转，keepLocal 的选择被后续 pull 静默
    // 覆盖回来。绕过 update 的覆盖，直接把目标项的 updatedAt 写回 now。
    const localArr = conflict.type === 'group' ? ds.siblingGroups
      : conflict.type === 'category' ? ds.categories
        : conflict.type === 'attribute' ? ds.customAttributes
          : ds.bookmarks
    const target = (localArr as Array<{ id: string; updatedAt?: number }>).find((x) => x.id === id)
    if (target) target.updatedAt = now
    // 强制整行推送：若本地变更来自无字段追踪的路径（undo restoreSnapshot 只 _markDirty、
    // pull 去重只 _markDirty），changedFields 可能只含 updatedAt，partial 更新会把内容
    // 留在本机、云端仍是旧值。删除追踪后 syncPush 走 isNew||!changedFields 的全量分支。
    ds._changedFields.delete(id)
    // #26: 补落盘（keepLocal=false 分支已有）。推送由调用方按返回值触发，
    // 否则刷新回退 / 本地版本永不上云。
    _safeSave()
  }
  // 用户已看过云端这一版：之后的成员合并以它为基准（采用云端时两份一致，基准随之清除）
  const remoteIds = conflict.type === 'group' ? (conflict.remote as { bookmarkIds?: unknown })?.bookmarkIds : null
  if (Array.isArray(remoteIds)) settleGroupBase(id, remoteIds as string[], ds.groupMap[id]?.bookmarkIds || [])
  // 记住「这个远端版本已由用户裁决」：随后触发的同步若拉到同一版本，
  // 不再重新判定冲突（否则横幅刚关就被挂回来）。
  markConflictResolved(conflict.type, id, Number((conflict.remote as { updatedAt?: number })?.updatedAt) || 0)
  _remoteSnapshots.delete(`${conflict.type}:${id}`)
  store.removeConflict(id, conflict.type)
  return keepLocal
}

export function resolveAllConflicts(keepLocal: boolean): boolean {
  const store = useSyncStore()
  let needsPush = false
  for (const c of store.conflicts.slice()) {
    if (resolveConflict(c.id, keepLocal, c.type)) needsPush = true
  }
  return needsPush
}
