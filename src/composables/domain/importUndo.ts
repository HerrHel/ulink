/**
 * importUndo.ts — 整批撤销最近一次导入，以及导入前的数据副本。
 *
 * 撤销记录只存 ID 与内容指纹，不存内容（私密空间的条目也不会落明文）；随账号走，保留 7 天。
 * 导入前副本只在主页数据上做，存 IDB。
 */
import { toRaw } from 'vue'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { saveAppData } from '../../stores/app.js'
import { idbRead, idbSet } from '../../stores/storage.js'
import { getDataOwner } from '../../lib/dataOwner.js'
import { safeGetItem, safeSetItem, safeRemoveItem, safeJsonParse } from '../../lib/storageSafe.js'
import { showConfirm, toast } from '../../lib/toast.js'
import { clearSearchCache } from '../../lib/search.js'
import { cloneDeep } from '../../lib/clone.js'
import { downloadFile } from '../../lib/download.js'
import { ATTR_IS_GROUP } from '../../config/constants.js'
import { t } from '../../i18n/index.js'
import type { RestoreRef } from '../../stores/importPreview.js'
import type { ImportPlan } from './importPlan.js'
import { itemFingerprint as fingerprint } from '../../lib/itemFingerprint.js'
import type { AppData } from '../../types.js'

const KEY = 'lv_import_undo'
const SNAPSHOT_PREFIX = 'linkvault_preimport:'
const TTL = 7 * 24 * 3600 * 1000

type Table = RestoreRef['table']
type Item = { id: string; updatedAt?: number; deletedAt?: number; categoryId?: string; parentId?: string | null; bookmarkIds?: string[]; attributes?: Record<string, boolean> } & Record<string, unknown>
interface Mark { table: Table; id: string; fp: number; u?: number; deletedAt?: number }

export interface UndoRecord {
  at: number
  source: string
  space: string
  snapshot: boolean
  added: Mark[]
  restored: Mark[]
  /** 被备份内容换掉的示例条目及其原值 */
  replaced?: Array<Mark & { prev: Record<string, unknown> }>
}

type DataStore = ReturnType<typeof useDataStore>
const listOf = (ds: DataStore, table: Table): Item[] => ({
  categories: ds.categories, custom_attributes: ds.customAttributes,
  bookmarks: ds.bookmarks, sibling_groups: ds.siblingGroups,
}[table] as unknown as Item[])

// 只在同一次同步遍历内复用，避免跨写入或切换账号后引用旧数据。
function indexTables(list: (table: Table) => Item[]) {
  const tables = new Map<Table, Map<string, Item>>()
  return (table: Table) => {
    let index = tables.get(table)
    if (!index) {
      index = new Map()
      for (const item of list(table)) index.set(item.id, item)
      tables.set(table, index)
    }
    return index
  }
}

const modified = (item: Item, m: Mark) =>
  !(m.u !== undefined && item.updatedAt === m.u) && fingerprint(item) !== m.fp

export const undoCount = (r: UndoRecord) => r.added.length + r.restored.length + (r.replaced?.length || 0)

/** 改现有条目：先记下改了哪些字段，同步才按字段合并 */
export function patchItem(ds: DataStore, table: Table, id: string, patch: Record<string, unknown>): void {
  const list = listOf(ds, table)
  const i = list.findIndex(x => x.id === id)
  if (i < 0) return
  for (const field of Object.keys(patch)) ds._trackChange(id, field)
  list[i] = { ...list[i], ...patch, updatedAt: Date.now() }
  const map = (table === 'bookmarks' ? ds._bmMap : ds._grpMap) as unknown as Record<string, Item>
  map[id] = list[i]
  ds._markDirty(id)
}

export function readUndo(): UndoRecord | null {
  const r = safeJsonParse<UndoRecord | null>(safeGetItem(KEY), null)
  if (!r || !Array.isArray(r.added) || !Array.isArray(r.restored)) return null
  if (Date.now() - r.at > TTL) { void clearUndo(); return null }
  return r
}

export async function clearUndo(): Promise<void> {
  safeRemoveItem(KEY)
  await idbSet(SNAPSHOT_PREFIX + getDataOwner(), null)
}

/** 导入前的现场：快照用于下载，也用于保存失败时退回 */
export function captureBeforeImport() {
  const ds = useDataStore()
  const raw = <T>(x: T[]) => cloneDeep(toRaw(x).map(i => toRaw(i)))
  return {
    data: {
      categories: raw(ds.categories), bookmarks: raw(ds.bookmarks),
      customAttributes: raw(ds.customAttributes), siblingGroups: raw(ds.siblingGroups),
    },
    groupMemberships: new Map(ds._deletedGroupMemberships),
    attrMemberships: new Map(ds._deletedAttrMemberships),
  }
}
export type BeforeImport = ReturnType<typeof captureBeforeImport>

/** 没保存成功：内存退回导入前，避免看着导进去了、刷新却没了 */
export function rollbackImport(before: BeforeImport): void {
  const ds = useDataStore()
  const known = new Set(Object.values(before.data).flatMap(list => (list as Array<{ id: string }>).map(x => x.id)))
  const current = [ds.categories, ds.bookmarks, ds.customAttributes, ds.siblingGroups]
  for (const item of current.flatMap(list => list as Array<{ id: string }>)) {
    if (known.has(item.id)) continue
    ds._dirtyIds.delete(item.id)
    ds._newIds.delete(item.id)
  }
  ds.categories = before.data.categories
  ds.bookmarks = before.data.bookmarks
  ds.customAttributes = before.data.customAttributes
  ds.siblingGroups = before.data.siblingGroups
  ds._deletedGroupMemberships = before.groupMemberships
  ds._deletedAttrMemberships = before.attrMemberships
  ds._persistDeletedGroupMemberships()
  ds._persistDeletedAttrMemberships()
  ds._syncMaps()
  ds._searchIndexDirty = true
  clearSearchCache()
}

/** 写入成功后记下这一批。什么都没改时保留上一次的记录 */
export async function recordImport(
  source: string, plan: ImportPlan, restored: RestoreRef[], before: BeforeImport,
): Promise<UndoRecord | null> {
  const ds = useDataStore()
  const space = useUIStore().curSpace
  const current = indexTables(table => listOf(ds, table))
  const marks = (table: Table, ids: Array<{ id: string; deletedAt?: number }>): Mark[] => {
    if (!ids.length) return []
    const byId = current(table)
    return ids.flatMap(({ id, deletedAt }) => {
      const item = byId.get(id)
      return item ? [{ table, id, fp: fingerprint(item), u: item.updatedAt, deletedAt }] : []
    })
  }
  const added = [
    ...marks('categories', plan.categories.add.map(x => ({ id: x.id }))),
    ...marks('custom_attributes', plan.attributes.add.map(x => ({ id: x.id }))),
    ...marks('bookmarks', plan.bookmarks.add.map(x => ({ id: x.id }))),
    ...marks('sibling_groups', plan.groups.add.map(x => ({ id: x.id }))),
  ]
  const keyOf = { categories: 'categories', custom_attributes: 'customAttributes', bookmarks: 'bookmarks', sibling_groups: 'siblingGroups' } as const
  const original = indexTables(table => before.data[keyOf[table]] as unknown as Item[])
  const back = restored.flatMap(r => marks(r.table, [{
    id: r.id,
    deletedAt: original(r.table).get(r.id)?.deletedAt,
  }]))
  const replaced = plan.replaced.flatMap(r => marks(r.table, [{ id: r.id }]).map(m => ({ ...m, prev: r.prev })))
  if (!added.length && !back.length && !replaced.length) return null
  const snapshot = space === 'main' && await idbSet(SNAPSHOT_PREFIX + getDataOwner(), before.data)
  const record: UndoRecord = { at: Date.now(), source, space, snapshot, added, restored: back, replaced }
  safeSetItem(KEY, JSON.stringify(record))
  return record
}

/** 撤销最近一次导入；返回 true 表示已撤销 */
export async function undoLastImport(): Promise<boolean> {
  const ui = useUIStore()
  if (ui.shareMode) return false
  const record = readUndo()
  if (!record) { toast(t('importGuide.undo.gone'), false); return false }
  if (record.space !== ui.curSpace) {
    toast(t(record.space === 'vault' ? 'importGuide.undo.inVault' : 'importGuide.undo.inMain'), false)
    return false
  }
  const count = undoCount(record)
  if (!await showConfirm(t('importGuide.undo.confirm', { n: count }))) return false
  // 确认框开着时可能换了空间，或已经在别处撤过
  if (useUIStore().curSpace !== record.space || readUndo()?.at !== record.at) return false

  const ds = useDataStore()
  const find = (m: Mark) => listOf(ds, m.table).find(x => x.id === m.id)
  const remove = new Map<string, Mark>()
  let kept = 0
  // 先换回示例原值，下面判断「还在用」时看的是换回后的引用
  let reverted = 0
  for (const m of record.replaced || []) {
    const item = find(m)
    if (!item) continue
    if (modified(item, m)) { kept++; continue }
    patchItem(ds, m.table, m.id, m.prev)
    reverted++
  }
  const addedIndex = indexTables(table => listOf(ds, table))
  for (const m of record.added) {
    const item = addedIndex(m.table).get(m.id)
    if (!item) continue
    if (modified(item, m)) kept++
    else remove.set(m.id, m)
  }
  // 保留下来的条目还在用的（笔记成员、父书签、分类、标签）一起保留
  for (let changed = true; changed;) {
    changed = false
    const used = new Set<string>()
    for (const x of [...ds.bookmarks, ...ds.siblingGroups] as unknown as Item[]) {
      if (remove.has(x.id)) continue
      if (x.categoryId) used.add(x.categoryId)
      if (x.parentId) used.add(x.parentId)
      for (const id of x.bookmarkIds || []) used.add(id)
      for (const [id, on] of Object.entries(x.attributes || {})) if (on && id !== ATTR_IS_GROUP) used.add(id)
    }
    for (const id of remove.keys()) {
      if (used.has(id)) { remove.delete(id); kept++; changed = true }
    }
  }

  const drop = {
    // 图片可能还被这份备份引用，不清
    sibling_groups: (id: string) => ds.permanentDeleteGroup(id, { keepImages: true }),
    bookmarks: (id: string) => ds.permanentDeleteBookmark(id, { skipPersist: true }),
    categories: (id: string) => ds.permanentDeleteCategory(id),
    custom_attributes: (id: string) => ds.permanentDeleteAttribute(id, { skipPersist: true }),
  }
  for (const table of Object.keys(drop) as Table[]) {
    for (const m of remove.values()) if (m.table === table) drop[table](m.id)
  }

  let trashedBack = 0
  const trash = {
    bookmarks: (id: string) => ds.deleteBookmark(id),
    sibling_groups: (id: string) => ds.deleteGroup(id),
    categories: (id: string) => ds.deleteCategory(id),
    custom_attributes: (id: string) => ds.deleteAttribute(id),
  }
  for (const table of Object.keys(trash) as Table[]) {
    for (const m of record.restored) {
      if (m.table !== table) continue
      const item = find(m)
      if (!item || item.deletedAt) continue
      if (modified(item, m)) { kept++; continue }
      trash[table](m.id)
      // 回收站的保留期按原来的删除时间算
      const after = find(m)
      if (after && m.deletedAt) after.deletedAt = m.deletedAt
      trashedBack++
    }
  }

  ds._persistDeletedGroupMemberships()
  ds._persistDeletedAttrMemberships()
  ds._syncMaps()
  ds._searchIndexDirty = true
  clearSearchCache()
  if (await saveAppData() === false) return false
  await clearUndo()
  toast(t('importGuide.undo.done', { n: remove.size + trashedBack + reverted }) + (kept ? t('importGuide.undo.kept', { n: kept }) : ''))
  return true
}

export async function downloadPreImport(): Promise<void> {
  const data = await idbRead(SNAPSHOT_PREFIX + getDataOwner()).catch(() => null) as Partial<AppData> | null
  if (!data) { toast(t('importGuide.undo.noSnapshot'), false); return }
  const day = new Date(readUndo()?.at || Date.now()).toISOString().slice(0, 10)
  downloadFile(`ulink-before-import-${day}.json`, JSON.stringify(data, null, 2), 'application/json')
}
