/**
 * useSpaceOut — 从私密空间移回主页（用到才加载）
 *
 * 与移入相反，但有三处不能照搬：
 * - 一律换新 id：移入时主页那条已在云端彻底删除并登记防复活，沿用旧 id 会被云端拒收、被其他设备再删掉；
 * - 人还在私密空间里：主页数据不在内存，直接改落盘的快照并记好待同步标记，回主页后照常推云；
 * - 只移用户点名的：书签移出不会顺带带出引用它的笔记，移出的笔记也不恢复公开分享。
 *
 * 顺序是先写主页、成功后才从私密空间删：中途失败最多两边各有一份，不会丢。
 */
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useE2EStore } from '../../stores/e2e.js'
import { encrypt, isThreePartCipher, safeDecodePassword } from '../../crypto.js'
import * as persist from '../../stores/persist.js'
import { restoreDirty, snapshotDirty } from '../../stores/dirtyPersist.js'
import { spaceGate } from '../../stores/dataActionsIO.js'
import { saveAppData } from '../../stores/app.js'
import { isVaultKeyActive } from '../../lib/vaultKeyRing.js'
import { notifyDataSaved } from '../../lib/crossInstance.js'
import { _clean } from './useSpaceMove.js'
import { collectDescendantIds } from '../../lib/collectSubIds.js'
import { newId, newBookmarkId, newGroupId } from '../../lib/newId.js'
import { showConfirm, toast } from '../../lib/toast.js'
import { t } from '../../i18n/index.js'
import { ATTR_IS_GROUP, CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'
import type { AppData, Bookmark, Category, CustomAttribute, SiblingGroup } from '../../types.js'

/** 搬数据期间不许切换空间；正在切换时不执行，返回 null */
async function holdSpace<T>(fn: () => Promise<T>): Promise<T | null> {
  if (spaceGate.to || spaceGate.held) return null
  const run = fn()
  spaceGate.held = run.catch(() => {})
  try { return await run } finally { spaceGate.held = null }
}

export interface SpaceOutTarget { bookmarks?: string[]; groups?: string[]; category?: string }
interface Picked { bms: Bookmark[]; groups: SiblingGroup[]; cat: Category | null }

/** 收集要移出的内容；回收站里的不算 */
function _pick(target: SpaceOutTarget): Picked {
  const ds = useDataStore()
  const cat = target.category && target.category !== CAT_ALL && target.category !== CAT_UNCATEGORIZED
    ? ds.categoryMap[target.category] ?? null : null
  const groups = ds.siblingGroups.filter(g => !g.deletedAt && (target.groups?.includes(g.id) || (cat && g.categoryId === cat.id)))
  const roots = [
    ...target.bookmarks ?? [],
    ...groups.flatMap(g => g.bookmarkIds || []),
    ...(cat ? ds.bookmarks.filter(b => b.categoryId === cat.id).map(b => b.id) : []),
  ]
  const ids = new Set<string>()
  for (const id of roots) {
    if (!ds.bookmarkMap[id] || ds.bookmarkMap[id].deletedAt) continue
    for (const sub of collectDescendantIds(pid => ds.childrenMap[pid], id)) ids.add(sub)
  }
  return { bms: ds.bookmarks.filter(b => ids.has(b.id) && !b.deletedAt), groups, cat }
}

const _nextOrder = (list: Array<{ order?: number }>) =>
  list.reduce((m, x) => (Number.isFinite(x.order) && x.order! < 2147483647 ? Math.max(m, x.order!) : m), -1) + 1

/** 把选中的内容换新 id 并入主页快照，返回新增条目的 id */
async function _mergeIntoMain(main: AppData, { bms, groups, cat }: Picked, key: CryptoKey | null): Promise<string[]> {
  const ds = useDataStore()
  const now = Date.now()
  const added: string[] = []

  // 分类 / 标签：主页有同一个或同名的就用它，没有才新建
  const place = <T extends { id: string; name: string; deletedAt?: number | null }>(list: T[], item: T, prefix: string): string => {
    const live = list.filter(x => !x.deletedAt)
    const had = live.find(x => x.id === item.id) ?? live.find(x => x.name.trim() === item.name.trim())
    if (had) return had.id
    const next = { ..._clean(item), id: newId(prefix, added.length), updatedAt: now } as T
    if ('order' in next) (next as { order: number }).order = _nextOrder(live as Array<{ order?: number }>)
    list.push(next)
    added.push(next.id)
    return next.id
  }
  const cats = new Map<string, string>()
  const catOf = (id: string): string => {
    const own = ds.categoryMap[id]
    if (!own || own.deletedAt || id === CAT_ALL || id === CAT_UNCATEGORIZED) return CAT_UNCATEGORIZED
    if (!cats.has(id)) {
      // 只移单条时不替用户在主页建分类
      const same = main.categories.find(c => !c.deletedAt && (c.id === id || c.name.trim() === own.name.trim()))
      cats.set(id, cat?.id === id ? place(main.categories, own, 'cat') : same?.id ?? CAT_UNCATEGORIZED)
    }
    return cats.get(id)!
  }
  const attrsOf = (attrs: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(attrs || {}).map(([id, v]) => {
    const own = ds.attributeMap[id] as CustomAttribute | undefined
    return [own && id !== ATTR_IS_GROUP ? place(main.customAttributes, own, 'attr') : id, v]
  }))

  const ids = new Map<string, string>()
  bms.forEach((b, i) => ids.set(b.id, newBookmarkId(i)))
  groups.forEach((g, i) => ids.set(g.id, newGroupId(i)))

  let order = _nextOrder(main.bookmarks)
  for (const b of [...bms].sort((x, y) => (x.order || 0) - (y.order || 0))) {
    const next = _clean(b)
    next.id = ids.get(b.id)!
    next.parentId = b.parentId ? ids.get(b.parentId) ?? null : null
    next.categoryId = catOf(b.categoryId)
    next.attributes = attrsOf(b.attributes) as Bookmark['attributes']
    next.order = order++
    next.updatedAt = now
    if (key && typeof next.password === 'string' && next.password && !isThreePartCipher(next.password)) {
      const [salt, iv, data] = (await encrypt(safeDecodePassword(next.password), key)).split('.')
      next.password = { encrypted: true, salt, iv, data }
    }
    main.bookmarks.push(next)
    added.push(next.id)
  }
  order = _nextOrder(main.siblingGroups)
  for (const g of [...groups].sort((x, y) => (x.order || 0) - (y.order || 0))) {
    const next = _clean(g)
    next.id = ids.get(g.id)!
    next.categoryId = catOf(g.categoryId)
    next.attributes = attrsOf(g.attributes) as SiblingGroup['attributes']
    next.bookmarkIds = (g.bookmarkIds || []).flatMap(id => ids.get(id) ?? [])
    // 正文里的内联卡片 / 笔记引用跟着换 id
    next.notes = (g.notes || '').replace(/(data-bm-id=")(ref:)?([^"]*)"/g, (_, head, ref = '', id) => `${head}${ref}${ids.get(id) ?? id}"`)
    next.isPublic = false
    next.order = order++
    next.updatedAt = now
    main.siblingGroups.push(next)
    added.push(next.id)
  }
  return added
}

/** 从当前打开的私密空间里删掉已移出的内容 */
function _dropFromVault({ bms, groups, cat }: Picked): void {
  const ds = useDataStore()
  const gone = new Set(bms.map(b => b.id))
  const goneGroups = new Set(groups.map(g => g.id))
  for (const g of [...ds.siblingGroups]) {
    if (goneGroups.has(g.id)) continue
    const rest = (g.bookmarkIds || []).filter(id => !gone.has(id))
    if (rest.length !== (g.bookmarkIds || []).length) ds.updateGroup(g.id, { bookmarkIds: rest })
  }
  for (const id of goneGroups) ds.permanentDeleteGroup(id, { keepImages: true })
  for (const id of gone) ds.permanentDeleteBookmark(id)
  if (cat) ds.permanentDeleteCategory(cat.id)
  ds._syncMaps()
}

/** 移回主页。返回是否真的移出了 */
export async function moveOutOfVault(target: SpaceOutTarget): Promise<boolean> {
  const ui = useUIStore()
  const e2e = useE2EStore()
  const inVault = () => ui.curSpace === 'vault' && isVaultKeyActive()
  if (!inVault()) return false
  const first = _pick(target)
  if (!first.bms.length && !first.groups.length && !first.cat) return false
  if (!await showConfirm(t('vaultModal.outConfirm', { bookmarks: first.bms.length, groups: first.groups.length }))) return false
  // 询问期间可能已自动锁定
  if (!inVault()) { toast(t('vaultModal.lockedCannotOpen'), false); return false }

  const result = await holdSpace(async (): Promise<'ok' | 'failed' | 'copied' | 'needKey'> => {
    // 询问期间内容可能变过（另一设备同步过来），按现在的重新取
    const picked = _pick(target)
    const key = e2e.isUnlocked ? e2e.cryptoKey as CryptoKey | null : null
    if (e2e.isE2EEnabled && !key && picked.bms.some(b => typeof b.password === 'string' && b.password && !isThreePartCipher(b.password))) return 'needKey'
    // 主页读不到就停下，不能当成空的写回去
    const main = await persist.loadFromIDB('main')
    if (!main) return 'failed'
    const added = await _mergeIntoMain(main, picked, key)
    const marks = {
      _dirtyIds: new Set<string>(), _newIds: new Set<string>(),
      _deletedIds: new Map(), _changedFields: new Map(),
    } as Parameters<typeof snapshotDirty>[0]
    restoreDirty(marks, main)
    for (const id of added) { marks._dirtyIds.add(id); marks._newIds.add(id) }
    if (!await persist.saveData(main, 'main', snapshotDirty(marks))) return 'failed'
    notifyDataSaved('main')
    _dropFromVault(picked)
    return await saveAppData() === false ? 'copied' : 'ok'
  })
  if (result === 'ok') toast(t('vaultModal.outDone', { bookmarks: first.bms.length, groups: first.groups.length }))
  else if (result === 'needKey') toast(t('modal.childBm.encryptFailHint'), false)
  else toast(t(result === 'copied' ? 'vaultModal.outCopied' : 'vaultModal.outFailed'), false)
  return result === 'ok'
}

/** 批量：`group:` 前缀区分笔记与书签 */
export async function moveBatchOutOfVault(selected: string[]): Promise<void> {
  const groups = selected.filter(id => id.startsWith('group:')).map(id => id.slice(6))
  if (!await moveOutOfVault({ bookmarks: selected.filter(id => !id.startsWith('group:')), groups })) return
  const ui = useUIStore()
  ui.batchSelected.splice(0)
  ui.batchMode = false
}
