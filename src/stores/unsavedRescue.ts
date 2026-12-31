/**
 * unsavedRescue.ts — 「还没写完就刷新 / 关页」的编辑找回
 *
 * IndexedDB 是权威存储，但写入是异步的：页面卸载时排队中的保存会被浏览器丢弃。卸载前能同步
 * 完成的只有 localStorage，所以此时把快照写进主数据缓存键，并留一条记录说明它基于哪次保存。
 *
 * 不能只比时间戳决定用谁：闲置的旧标签页关闭时快照时间更新、内容却更旧。因此启动时：
 * - 数据库自那次保存后没被别的实例写过 → 快照就是最新状态，整份采用；
 * - 被别的实例写过（或快照放不下 / 已被覆盖）→ 只并入本实例改过、且比库里更新的条目。
 */
import { safeGetItem, safeSetItem, safeRemoveItem, safeJsonParse } from '../lib/storageSafe.js'
import { INSTANCE_ID } from '../lib/crossInstance.js'
import { AppDataSchema } from '../schemas.js'
import type { AppData } from '../types.js'
import type { DirtyShape } from './dirtyPersist.js'
import { TABLES, type Items } from './tabMerge.js'

export const K_UNSAVED = 'lv_unsaved_v1'


/** 数据库里某次写入的标识 */
export interface SaveMeta { at: number; seq: number; by?: string }

interface Unsaved extends SaveMeta {
  /** 本实例最近一次读到 / 写成功的那份数据；null = 库里还没有数据 */
  base: SaveMeta | null
  /** 待同步标记（dirtyPersist 序列化） */
  pending: string
  items?: Items
}

function readMarks(raw?: string): DirtyShape {
  const value = safeJsonParse<Partial<DirtyShape> | null>(raw, null)
  return {
    revision: typeof value?.revision === 'string' ? value.revision : undefined,
    dirty: Array.isArray(value?.dirty) ? value.dirty : [],
    added: Array.isArray(value?.added) ? value.added : [],
    deleted: Array.isArray(value?.deleted) ? value.deleted.filter(Array.isArray) : [],
    fields: Array.isArray(value?.fields) ? value.fields.filter(Array.isArray) : [],
  }
}

export function metaOf(raw: unknown): SaveMeta {
  const d = (raw || {}) as { _savedAt?: number; _writeSeq?: number; _savedBy?: string }
  return { at: d._savedAt || 0, seq: d._writeSeq || 0, by: d._savedBy }
}

/** 卸载前调用。stamped 是已盖戳的快照，lsKey 为主数据缓存键 */
export function writeUnsaved(stamped: AppData, base: SaveMeta | null, pending: string, lsKey: string): void {
  const since = base?.at ?? 0
  const items = {} as Items
  for (const t of TABLES) items[t] = (stamped[t] as Items[typeof t]).filter(i => (i.updatedAt || 0) >= since)
  const rec: Unsaved = { ...metaOf(stamped), by: INSTANCE_ID, base, pending }
  // 库太大时整份快照放不进 localStorage，靠 items 兜底；反之 items 太大（刚导入一批）就只留快照
  const full = safeSetItem(lsKey, JSON.stringify({ ...stamped, _savedBy: INSTANCE_ID }))
  if (!safeSetItem(K_UNSAVED, JSON.stringify({ ...rec, items })) && full) safeSetItem(K_UNSAVED, JSON.stringify(rec))
}

/** 之后的保存已落库：记录作废（只清自己写的） */
export function clearUnsaved(): void {
  if (safeJsonParse<Unsaved | null>(safeGetItem(K_UNSAVED), null)?.by === INSTANCE_ID) safeRemoveItem(K_UNSAVED)
}

/** 启动时调用：返回并入未落库编辑后的数据；没有可找回的返回 null。成功落库后须调用 done() */
export function recoverUnsaved(
  data: AppData, stored: SaveMeta, storedPending: string | undefined, lsKey: string,
): { data: AppData; pending: string; done: () => void } | null {
  const raw = safeGetItem(K_UNSAVED)
  if (!raw) return null
  const done = () => { if (safeGetItem(K_UNSAVED) === raw) safeRemoveItem(K_UNSAVED) }
  const rec = safeJsonParse<Unsaved | null>(raw, null)
  const mine = !!rec?.by && stored.by === rec.by
  // 记录损坏，或那次保存其实写完了
  if (!rec || typeof rec.pending !== 'string' || (mine && stored.seq >= rec.seq)) { done(); return null }

  const untouched = mine || (rec.base?.at === stored.at && rec.base.seq === stored.seq && rec.base.by === stored.by)
  const theirs = readMarks(rec.pending)
  if (untouched) {
    const snap = safeJsonParse<AppData | null>(safeGetItem(lsKey), null)
    const meta = metaOf(snap)
    // 旧版未盖实例戳，只有整份快照是唯一副本时才沿用旧判据。
    const sameWriter = meta.by === rec.by || (!meta.by && !rec.items)
    if (snap && sameWriter && meta.at === rec.at && meta.seq === rec.seq) {
      const parsed = AppDataSchema.safeParse(snap)
      if (parsed.success) return { data: parsed.data as AppData, pending: JSON.stringify(theirs), done }
    }
  }

  const ours = readMarks(storedPending)
  const tables = { bookmarks: 'bookmarks', categories: 'categories', siblingGroups: 'sibling_groups', customAttributes: 'custom_attributes' }
  const removed = new Map(ours.deleted)
  const next = { ...data } as AppData & Items
  const applied = new Set<string>()
  // 彻底删除只在没人动过库时重放：否则可能删掉别的标签页刚改过的条目
  const deleted = new Map(untouched ? theirs.deleted : [])
  for (const t of TABLES) {
    const list = new Map((data[t] as Items[typeof t]).map(i => [i.id, i]))
    for (const [id, table] of deleted) if (table === tables[t] && list.delete(id)) applied.add(id)
    const items = rec.items?.[t]
    for (const item of Array.isArray(items) ? items : []) {
      if (!item?.id || (!untouched && removed.get(item.id) === tables[t])) continue
      const cur = list.get(item.id)
      if (cur && (cur.updatedAt || 0) >= (item.updatedAt || 0)) continue
      list.set(item.id, item)
      applied.add(item.id)
    }
    ;(next as Items)[t] = [...list.values()]
  }
  const parsed = applied.size ? AppDataSchema.safeParse(next) : null
  if (!parsed?.success) { done(); return null }

  const only = (ids: string[] = []) => ids.filter(id => applied.has(id))
  // 合并后的标记不能由任一旧快照的入队确认清除。
  const pending: DirtyShape = {
    dirty: [...new Set([...(ours.dirty || []), ...only(theirs.dirty)])],
    added: [...new Set([...(ours.added || []), ...only(theirs.added)])],
    deleted: [...(ours.deleted || []), ...[...deleted].filter(([id]) => applied.has(id))],
    fields: [...(ours.fields || []), ...(theirs.fields || []).filter(([id]) => applied.has(id))],
  }
  return { data: parsed.data as AppData, pending: JSON.stringify(pending), done }
}
