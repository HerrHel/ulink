/**
 * dirtyPersist.ts — 主页空间「待同步标记」落盘
 *
 * 旧实现的 _dirtyIds / _newIds / _deletedIds / _changedFields 只在内存里：未登录时
 * enqueueDirtyAsOps 直接 return（不入队），一刷新标记全丢。之后重新登录，「云端已有
 * 该 id」的离线修改不会再被补推，本地与云端永久分叉。
 *
 * 现在与主页快照一并写入 IDB，lv_sync_dirty_v1 保留为旧版兼容镜像，
 * 启动与切回主页时并回内存。
 */
import { safeGetItem, safeSetItem, safeJsonParse } from '../lib/storageSafe.js'
import { isWriteAllowed } from '../lib/dataOwner.js'
import { newId } from '../lib/newId.js'
import type { TableName } from '../types.js'
import type { TrackedFields } from '../lib/fieldBase.js'

export const K_SYNC_DIRTY = 'lv_sync_dirty_v1'

export interface DirtyShape {
  revision?: string
  dirty: string[]
  added: string[]
  deleted: Array<[string, TableName]>
  /** 改过的字段，及各字段改动前的指纹（lib/fieldBase.ts） */
  fields: Array<[string, string[], Record<string, string>?]>
}

interface DirtyHolder {
  _dirtyIds: Set<string>
  _newIds: Set<string>
  _deletedIds: Map<string, TableName>
  _changedFields: Map<string, TrackedFields>
}

// 只在主页快照内保留 ID 与字段名。WeakMap 避免元数据进入导出、云同步及私密空间。
const snapshots = new WeakMap<object, string>()
const revisions = new WeakMap<object, string>()

export function snapshotDirty(ds: DirtyHolder): string {
  const revision = newId('dirty')
  revisions.set(ds, revision)
  return serializeDirty(ds, revision)
}

/** 当前标记原样序列化，不换版本号：换了会让随后的入队确认对不上，造成重复补推 */
export const currentDirty = (ds: DirtyHolder): string => serializeDirty(ds, revisions.get(ds))

function serializeDirty(ds: DirtyHolder, revision?: string) {
  const shape: DirtyShape = {
    revision,
    dirty: [...ds._dirtyIds],
    added: [...ds._newIds],
    deleted: [...ds._deletedIds],
    fields: [...ds._changedFields].map(([id, f]) => [id, [...f], f.base]),
  }
  return JSON.stringify(shape)
}

export function rememberDirty(data: object, raw: unknown) {
  if (typeof raw === 'string') snapshots.set(data, raw)
}

export function dirtyRevision(ds: DirtyHolder) {
  return revisions.get(ds)
}

export function mirrorDirty(raw: string) {
  if (isWriteAllowed()) safeSetItem(K_SYNC_DIRTY, raw)
}

export function persistDirty(ds: DirtyHolder) {
  if (!isWriteAllowed()) return
  mirrorDirty(serializeDirty(ds))
}

/** 把落盘标记并回内存（取并集，不覆盖内存里已有的） */
export function restoreDirty(ds: DirtyHolder, data?: object): void {
  const raw = data && snapshots.get(data)
  const s = safeJsonParse<Partial<DirtyShape> | null>(raw ?? safeGetItem(K_SYNC_DIRTY), null)
  if (s?.revision) revisions.set(ds, s.revision)
  if (!s) return
  for (const id of s.dirty || []) if (typeof id === 'string') ds._dirtyIds.add(id)
  for (const id of s.added || []) if (typeof id === 'string') ds._newIds.add(id)
  for (const pair of s.deleted || []) {
    if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
      ds._deletedIds.set(pair[0], pair[1])
    }
  }
  for (const pair of s.fields || []) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !Array.isArray(pair[1])) continue
    const set: TrackedFields = ds._changedFields.get(pair[0]) ?? new Set<string>()
    for (const f of pair[1]) if (typeof f === 'string') set.add(f)
    // 落盘的那份更早，才是与云端一致的基准
    if (pair[2] && typeof pair[2] === 'object') set.base = { ...set.base, ...pair[2] }
    ds._changedFields.set(pair[0], set)
  }
}
