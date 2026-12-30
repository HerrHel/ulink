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
import { fieldHash, sameValue, type TrackedFields } from '../../lib/fieldBase.js'
import { isThreePartCipher } from '../../crypto.js'
import { _deleteWithoutEcho } from './syncLocalMerge.js'
import { markConflictResolved } from '../../lib/syncResolvedConflicts.js'
import type { EntityType } from '../../types.js'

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

const METHODS = {
  bookmark: ['updateBookmark', 'restoreBookmark'],
  group: ['updateGroup', 'restoreGroup'],
  category: ['updateCategory', 'restoreCategory'],
  attribute: ['updateAttribute', 'restoreAttribute'],
} as const

/** 按实体类型把远端字段写回 data store（走 update* 保证 dirty/track/map） */
export function _applyRemoteToLocal(type: EntityType, id: string, remote: Record<string, unknown>) {
  const m = METHODS[type]
  if (m) useDataStore()[m[0]](id, remote as never)
}

/**
 * 解决单条冲突。返回 true 表示本地版本需要推上云，由 useCloudSync 的 facade 统一触发同步；
 * 本模块不引用 useCloudSync（避免循环依赖），界面一律走 facade，不要直接调这里。
 */
export function resolveConflict(idOrKey: string, keepLocal: boolean, type?: EntityType): boolean {
  return applyConflict(idOrKey, keepLocal, type, _safeSave)
}

function applyConflict(idOrKey: string, keepLocal: boolean, type: EntityType | undefined, save: () => void): boolean {
  const store = useSyncStore()
  const conflict = store.getConflict(idOrKey, type)
  if (!conflict) return false
  // 之后所有按 id 的操作都用冲突记录里的真实 id（idOrKey 可能是 'type:id' 复合键）
  const id = conflict.id
  const ds = useDataStore()
  // 四种类型各自定位：不同类型可能同 id，不能只在 bookmarks 里找
  const current = () => ({ bookmark: ds.bookmarks, group: ds.siblingGroups, category: ds.categories, attribute: ds.customAttributes })[conflict.type]
    .find((x: { id: string }) => x.id === id) as (Record<string, unknown> & { updatedAt?: number; deletedAt?: number }) | undefined
  const remote = (conflict.remote || {}) as Record<string, unknown> & { updatedAt?: number; deletedAt?: number }
  const remoteTs = Number(remote.updatedAt) || 0
  const item = current()
  if (!keepLocal) {
    // 删除 / 恢复要走完整流程（组成员、子书签跟着处理），不能只改 deletedAt 这一个字段
    const { deletedAt, ...content } = remote
    if (!deletedAt && item?.deletedAt) ds[METHODS[conflict.type][1]](id)
    _applyRemoteToLocal(conflict.type, id, content)
    // 采用远端后必须恢复远端 updatedAt：updateBookmark 会无条件写 Date.now()，
    // 否则本地时间戳可能晚于他端后续更新，isRemoteNewer 判定反转导致静默拒收。
    const adopted = current()
    if (adopted && remoteTs > 0) adopted.updatedAt = remoteTs
    if (conflict.type === 'group' && typeof remote.notes === 'string') {
      try {
        EditorManager.silentSetContent(id, remote.notes)
      } catch { /* ignore */ }
    }
    ds._dirtyIds.delete(id)
    ds._changedFields.delete(id)
    if (deletedAt && item && !item.deletedAt) _deleteWithoutEcho(ds, conflict.type, id, remoteTs)
  } else {
    // 保留本地：必须确保本地版本能够胜出并回推覆盖云端。
    // 1. 将 updatedAt 递增至严格大于远端时间戳与当前时间的较大值；
    // 2. 调用 update* 触发 _markDirty 与变更追踪，确保入队推送；
    // 3. 落盘持久化 + 触发同步调度。
    const now = Math.max(Date.now(), remoteTs + 1)
    _applyRemoteToLocal(conflict.type, id, { updatedAt: now })
    // #26: updateBookmark/update* 内部无条件写 `updatedAt: Date.now()`，会把上面传入的
    // now（远端时钟超前时 now = remoteTs+1 > 本机 Date.now()）覆盖掉 —— 本地时间戳
    // 退回本机时间、小于他端 → isRemoteNewer 判定反转，keepLocal 的选择被后续 pull 静默
    // 覆盖回来。绕过 update 的覆盖，直接把目标项的 updatedAt 写回 now。
    const l = current() // update 可能换掉对象，须重新取
    // 推送与云端那一版不同的全部字段（来源不论有没有追踪过），并以那一版为基准。不推整行：
    // 点选之后、上传之前他端又改了别的字段，整行会把它静默盖掉。
    if (l) {
      l.updatedAt = now
      const r: Record<string, unknown> = remote
      const fields: TrackedFields = new Set<string>(['updatedAt'])
      fields.base = {}
      for (const k of new Set([...Object.keys(l), ...Object.keys(r)])) {
        if (['id', 'updatedAt', 'createdAt', 'isExpanded', 'useCount'].includes(k)) continue
        if (k === 'deletedAt' ? !l[k] === !r[k] : sameValue(k, l[k], r[k])) continue
        fields.add(k)
        // 锁定时拿到的是密文，与解锁后的明文对不上，不能作基准
        if (k === 'password' || typeof r[k] !== 'string' || !isThreePartCipher(r[k])) fields.base[k] = fieldHash(k, r[k])
      }
      ds._changedFields.set(id, fields)
    }
  }
  _clearPendingSync([id])
  if (!keepLocal || item) {
    ds._newIds.delete(id)
    // 采用云端：旧修改作废，也不能再作为死信补推。保留本地：旧修改带着更早的基准，
    // 留着会再次判成冲突，要推的内容上面已经全部记下。
    void removeSyncOpsByItemId(id, entityTypeToTable[conflict.type])
    forgetDeadUpsert(entityTypeToTable[conflict.type], id)
  }
  // #26: 两个分支都要落盘。推送由调用方按返回值触发，否则刷新回退 / 本地版本永不上云。
  save()
  // 用户已看过云端这一版：之后的成员合并以它为基准（采用云端时两份一致，基准随之清除）
  const remoteIds = conflict.type === 'group' ? remote.bookmarkIds : null
  if (Array.isArray(remoteIds)) settleGroupBase(id, remoteIds as string[], ds.groupMap[id]?.bookmarkIds || [])
  // 记住「这个远端版本已由用户裁决」：随后触发的同步若拉到同一版本，
  // 不再重新判定冲突（否则横幅刚关就被挂回来）。
  markConflictResolved(conflict.type, id, remoteTs)
  _remoteSnapshots.delete(`${conflict.type}:${id}`)
  store.removeConflict(id, conflict.type)
  return keepLocal
}

export function resolveAllConflicts(keepLocal: boolean): boolean {
  const store = useSyncStore()
  let needsPush = false
  // 同步批次只保存最终快照。中途异常也要保存已解决的条目。
  let changed = false
  const markChanged = () => { changed = true }
  try {
    for (const c of store.conflicts.slice()) {
      if (applyConflict(c.id, keepLocal, c.type, markChanged)) needsPush = true
    }
  } finally {
    if (changed) _safeSave()
  }
  return needsPush
}
