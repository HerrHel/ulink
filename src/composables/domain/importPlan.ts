/**
 * importPlan.ts — 导入的「只算不改」部分
 *
 * planImport 对照本机现状算出要新增什么、跳过什么，不改本机数据；写入由 useDataIO.applyImport 做。
 * 合并模式：同 ID（书签另加同网址）的条目跳过，绝不覆盖已有数据。
 */
import { CAT_UNCATEGORIZED } from '../../config/constants.js'
import { AppDataSchema, BookmarkSchema, SiblingGroupSchema, CategorySchema, CustomAttributeSchema } from '../../schemas.js'
import { runMigrations } from '../../stores/migrations.js'
import { normalizeSyncUrl } from './syncDedup.js' // 缺陷11：导入与同步共用同一 URL 内容键
import { newBookmarkId } from '../../lib/newId.js'
import { remapNoteRefs } from '../../lib/noteRefs.js'
import type { AppData, Bookmark, Category, CustomAttribute, SiblingGroup, TableName } from '../../types.js'
import { planSeedReplacements, type Replacement } from './importSeed.js'

type ImportSet = Pick<AppData, 'categories' | 'bookmarks' | 'customAttributes' | 'siblingGroups'>

/** 计划所需的本机现状（只读） */
export interface LocalData extends ImportSet {
  /** 新书签的排序起点 */
  nextOrder: number
}

export interface Planned<T> {
  /** 将写入的条目（已校验、引用已改写） */
  add: T[]
  /** 本机已有同一 ID（含回收站里的），或文件内 ID 重复 */
  existing: T[]
  /** 校验不过 */
  invalid: T[]
}

export interface BookmarkPlan extends Planned<Bookmark> {
  /** 网址与已有书签重复 */
  duplicate: Array<{ item: Bookmark; localId: string }>
  /** 有子书签在父书签之后才能确定归属：写入后需重建索引 */
  reparented: boolean
  /** 缺标题或网址，不导入 */
  incomplete: Bookmark[]
}

export interface ImportPlan {
  categories: Planned<Category>
  attributes: Planned<CustomAttribute>
  bookmarks: BookmarkPlan
  groups: Planned<SiblingGroup>
  /** 之前彻底删除过、换了新 ID 的 */
  renewed: Set<string>
  /** 用备份内容替换没改过的示例条目 */
  replaced: Replacement[]
}

const byId = <T extends { id: string }>(items: T[]) => new Map(items.map(x => [x.id, x]))
const planned = <T>(): Planned<T> => ({ add: [], existing: [], invalid: [] })

// ── 文件内容整理 ──

/** 校验、迁移、只留用得到的分类 */
function _prepare(data: Partial<AppData>): ImportSet {
  // 缺陷5：以 Zod 校验后的数据作为合并/迁移输入，令 AppDataSchema 的 strip/coerce
  // 真正生效（旧实现只判 safeParse.success 却继续用原始 data，畸形/多余字段原样入库）。
  // 非 LinkVault 格式（Raindrop/HTML/CSV）元素可能不满足严格 schema，解析失败时回退
  // 原始 data，保持既有兼容行为。
  const parsed = AppDataSchema.safeParse(data)
  const effective: Partial<AppData> = parsed.success ? parsed.data : data
  // 执行数据迁移（处理旧版格式）
  const result = {
    categories: [...(effective.categories || [])],
    bookmarks: [...(effective.bookmarks || [])],
    customAttributes: [...(effective.customAttributes || [])],
    siblingGroups: [...(effective.siblingGroups || [])],
  }
  runMigrations(effective, result)

  // 迁移会把全部默认分类补进 result.categories（为旧版备份兜底）。导入只带入文件自带的分类，
  // 以及被导入书签/组实际引用到的默认分类；否则每次导入浏览器书签都会把默认分类（含用户已删的）
  // 作为空分类塞回库里，提示里还多出「N 个分类」。
  const sourceCatIds = new Set((effective.categories || []).map(c => c && c.id))
  const referencedCatIds = new Set<string>()
  for (const b of result.bookmarks) if (b && b.categoryId) referencedCatIds.add(b.categoryId)
  for (const g of result.siblingGroups) if (g && g.categoryId) referencedCatIds.add(g.categoryId)
  result.categories = result.categories.filter(c => c && (sourceCatIds.has(c.id) || referencedCatIds.has(c.id)))
  return result
}

/**
 * 云端对彻底删过的 id 永远拒收：这类条目换一个新 id 当新条目导入，引用一并改写。
 * 新 id 由旧 id 推出，同一份文件再导一次不会重复。
 */
function _remapPurgedIds(set: ImportSet, purged: Set<string>, renewed: Set<string>): ImportSet {
  if (!purged.size) return set
  const idMapOf = (table: TableName, items: Array<{ id: string }>) => {
    const map = new Map<string, string>()
    for (const { id } of items) {
      if (!id || !purged.has(`${table}:${id}`)) continue
      let n = 1
      while (purged.has(`${table}:${id}r${n}`)) n++
      map.set(id, `${id}r${n}`)
      renewed.add(`${id}r${n}`)
    }
    return map
  }
  const bm = idMapOf('bookmarks', set.bookmarks)
  const grp = idMapOf('sibling_groups', set.siblingGroups)
  const cat = idMapOf('categories', set.categories)
  const attr = idMapOf('custom_attributes', set.customAttributes)
  if (!bm.size && !grp.size && !cat.size && !attr.size) return set
  const to = (m: Map<string, string>, id: string) => m.get(id) ?? id
  const attrsOf = (a: Record<string, boolean> | undefined) =>
    Object.fromEntries(Object.entries(a || {}).map(([k, v]) => [to(attr, k), v]))
  return {
    categories: set.categories.map(c => ({ ...c, id: to(cat, c.id) })),
    customAttributes: set.customAttributes.map(a => ({ ...a, id: to(attr, a.id) })),
    bookmarks: set.bookmarks.map(b => ({
      ...b,
      id: to(bm, b.id),
      categoryId: to(cat, b.categoryId),
      parentId: b.parentId ? to(bm, b.parentId) : b.parentId,
      attributes: attrsOf(b.attributes),
    })),
    siblingGroups: set.siblingGroups.map(g => ({
      ...g,
      id: to(grp, g.id),
      categoryId: to(cat, g.categoryId),
      bookmarkIds: (g.bookmarkIds || []).map(id => to(bm, id)),
      attributes: attrsOf(g.attributes),
      notes: remapNoteRefs(g.notes || '', bm, grp),
    })),
  }
}

// ── 各类条目的计划 ──

/** 分类（同 ID 跳过） */
export function planCategories(local: Category[], categories: Category[]): Planned<Category> {
  const plan = planned<Category>()
  const seen = new Set(local.map(c => c.id))
  for (const c of categories) {
    if (!c.id || !c.name) continue
    if (seen.has(c.id)) { plan.existing.push(c); continue }
    const parsed = CategorySchema.safeParse({ id: c.id, name: c.name, icon: c.icon || 'star', color: c.color || '', order: c.order || 0, deletedAt: c.deletedAt, restoreHint: c.deletedAt ? c.restoreHint : undefined, updatedAt: Date.now() })
    if (!parsed.success) { plan.invalid.push(c); continue }
    plan.add.push(parsed.data)
    seen.add(parsed.data.id)
  }
  return plan
}

/** 标签（同 ID 跳过） */
export function planAttributes(local: CustomAttribute[], attributes: CustomAttribute[]): Planned<CustomAttribute> {
  const plan = planned<CustomAttribute>()
  const seen = new Set(local.map(a => a.id))
  for (const a of attributes) {
    if (!a.id || !a.name) continue
    if (seen.has(a.id)) { plan.existing.push(a); continue }
    const parsed = CustomAttributeSchema.safeParse({ id: a.id, name: a.name, type: a.type || 'boolean', deletedAt: a.deletedAt, updatedAt: Date.now() })
    if (!parsed.success) { plan.invalid.push(a); continue }
    plan.add.push(parsed.data)
    seen.add(parsed.data.id)
  }
  return plan
}

/**
 * 书签（同 ID 或同 URL 跳过，并维护 idMap 供组和子书签解析）。
 * categoryIds：写入书签时存在的全部分类（本机 + 本次新增）。
 */
export function planBookmarks(
  local: Bookmark[],
  bookmarks: Bookmark[],
  ctx: { categoryIds: Set<string>; nextOrder: number; idMap?: Map<string, string>; purged?: Set<string> },
): BookmarkPlan {
  const plan: BookmarkPlan = { ...planned<Bookmark>(), duplicate: [], reparented: false, incomplete: [] }
  const idMap = ctx.idMap ?? new Map<string, string>()
  const purged = ctx.purged ?? new Set<string>()
  // 缺陷11：与同步去重（syncDedup.normalizeSyncUrl）共用同一 URL 内容键，
  // 避免导入按 toLowerCase、同步按 URL 归一化去尾斜杠导致同一内容两套判据。
  // 同站多账号按首次出现顺序匹配，带密码的导入项只匹配已有密码的记录。
  type Match = { first: Bookmark; withPassword?: Bookmark }
  const existingByUrl = new Map<string, Match & { users?: Map<string, Match> }>()
  const remember = (key: string, b: Bookmark) => {
    let site = existingByUrl.get(key)
    if (!site) existingByUrl.set(key, site = { first: b })
    if (b.password) site.withPassword ??= b
    if (!b.username) return
    const users = site.users ??= new Map<string, Match>()
    let user = users.get(b.username)
    if (!user) users.set(b.username, user = { first: b })
    if (b.password) user.withPassword ??= b
  }
  for (const b of local) {
    // 已被彻底删除、等着同步清掉的本机条目不参与去重
    if (!b.deletedAt && b.url && !purged.has(`bookmarks:${b.id}`)) {
      const key = normalizeSyncUrl(b.url)
      if (key) remember(key, b)
    }
  }

  // 记录已知存活及本次待导入的合法 ID，用于校验 parentId
  const knownBmIds = new Set<string>(local.filter(b => !b.deletedAt).map(b => b.id))
  for (const b of bookmarks) {
    if (b.id) knownBmIds.add(b.id)
  }

  const seen = new Set(local.map(b => b.id))
  const pendingChildParents = new Map<string, string>()
  // 保持文件里的相对顺序（手动排序），整体排到现有书签之后
  const rank = new Map([...bookmarks].sort((a, b) => (a.order || 0) - (b.order || 0)).map((b, i) => [b, i]))

  for (const b of bookmarks) {
    if (!b.title || !b.url) { plan.incomplete.push(b); continue }
    const targetId = b.id || newBookmarkId(plan.add.length)
    if (seen.has(targetId)) {
      if (b.id) idMap.set(b.id, b.id)
      plan.existing.push(b)
      continue
    }
    const urlKey = normalizeSyncUrl(b.url)
    // 同网址但带着另一个账号（或本机那条没有的密码）的不是重复，跳过会丢账号
    const site = urlKey ? existingByUrl.get(urlKey) : undefined
    const match = b.username ? site?.users?.get(b.username) : site
    const existingBm = b.password ? match?.withPassword : match?.first
    if (existingBm) {
      if (b.id) idMap.set(b.id, existingBm.id)
      plan.duplicate.push({ item: b, localId: existingBm.id })
      continue
    }

    // 处理 parentId：若父书签命中已有本地书签，用 idMap 映射
    let parentId = b.parentId ? (idMap.get(b.parentId) || b.parentId) : null
    // 若 parentId 指向自身，或指向既不存在于本地也不存在于本次导入集合中的幽灵 ID，置 null 避免成为不可见孤儿
    if (parentId && (parentId === targetId || !knownBmIds.has(parentId))) {
      parentId = null
    }

    const now = Date.now()
    const parsed = BookmarkSchema.safeParse({
      id: targetId,
      title: b.title,
      url: b.url,
      username: b.username || '',
      password: b.password || '',
      notes: b.notes || '',
      icon: b.icon || '',
      categoryId: b.categoryId && ctx.categoryIds.has(b.categoryId) ? b.categoryId : CAT_UNCATEGORIZED,
      parentId,
      order: ctx.nextOrder + rank.get(b)!,
      useCount: b.useCount || 0,
      attributes: b.attributes || {},
      isExpanded: b.isExpanded || false,
      createdAt: b.createdAt || now,
      updatedAt: b.updatedAt || now,
      iconDark: b.iconDark,
      pinnedAt: b.pinnedAt,
      deletedAt: b.deletedAt,
      restoreHint: b.deletedAt ? b.restoreHint : undefined,
    })
    if (!parsed.success) { plan.invalid.push(b); continue }
    plan.add.push(parsed.data)
    seen.add(targetId)
    if (b.parentId) pendingChildParents.set(targetId, b.parentId)
    if (b.id) idMap.set(b.id, targetId)
    if (urlKey && !parsed.data.deletedAt) remember(urlKey, parsed.data)
    knownBmIds.add(targetId)
  }

  // 二次对账：父书签被去重重映射、或排在子书签后面时，把 parentId 落到最终的 ID 上
  const after = byId([...local, ...plan.add])
  for (const [childId, rawParentId] of pendingChildParents) {
    const child = after.get(childId)
    if (!child || child.deletedAt) continue
    const mappedParentId = idMap.get(rawParentId) || rawParentId
    const parent = after.get(mappedParentId)
    if (parent && !parent.deletedAt && mappedParentId !== childId && child.parentId !== mappedParentId) {
      child.parentId = mappedParentId
      plan.reparented = true
    }
  }
  return plan
}

/**
 * 组（同 ID 跳过）。
 * bookmarkIds 过滤未存活书签：导入源 id 可能指向被去重/Zod 跳过/缺 title·url 的项，
 * 经 idMap 解析至本地去重对应 ID，避免组丢失已有本地项。
 */
export function planGroups(
  local: SiblingGroup[],
  siblingGroups: SiblingGroup[],
  ctx: { categoryIds: Set<string>; bookmarks: Map<string, Bookmark>; idMap?: Map<string, string> },
): Planned<SiblingGroup> {
  const plan = planned<SiblingGroup>()
  const seen = new Set(local.map(g => g.id))
  for (const g of siblingGroups) {
    if (!g.id || !g.name) continue
    if (seen.has(g.id)) { plan.existing.push(g); continue }
    const remappedIds = (g.bookmarkIds || []).map(bid => ctx.idMap?.get(bid) || bid)
    const liveBookmarkIds = Array.from(new Set(remappedIds)).filter(bid => {
      const bm = ctx.bookmarks.get(bid)
      // 回收站里的组保留全部成员，恢复时原样回来
      return !!bm && (!!g.deletedAt || !bm.deletedAt)
    })
    // categoryId 兜底：源 categoryId 为空 或 指向不存在分类（导出者填错/源数据被半删/
    // 同名分类被合并跳过未建 id）时，安全兜底到 CAT_UNCATEGORIZED，避免组挂悬空分类 id
    // 致分类筛选下组卡消失、侧栏分类引用悬空。
    const catId = g.categoryId && ctx.categoryIds.has(g.categoryId) ? g.categoryId : CAT_UNCATEGORIZED
    const parsed = SiblingGroupSchema.safeParse({
      id: g.id, name: g.name,
      categoryId: catId,
      icon: g.icon || '', order: g.order || 0,
      isExpanded: g.isExpanded || false,
      attributes: g.attributes || {},
      bookmarkIds: liveBookmarkIds,
      // 网址重复被跳过的书签，笔记里的卡片指向本机那条
      notes: ctx.idMap ? remapNoteRefs(g.notes || '', ctx.idMap) : g.notes || '', updatedAt: g.updatedAt || Date.now(),
      useCount: g.useCount || 0,
      // 备份里的「公开」标记不带进来：导入不等于同意重新公开
      isPublic: false,
      pinnedAt: g.pinnedAt,
      deletedAt: g.deletedAt,
    })
    if (!parsed.success) { plan.invalid.push(g); continue }
    plan.add.push(parsed.data)
    seen.add(parsed.data.id)
  }
  return plan
}

/** 整份导入的计划。purged 是彻底删除过的 `表名:id` */
export function planImport(data: Partial<AppData>, local: LocalData, purged: Set<string> = new Set()): ImportPlan {
  const renewed = new Set<string>()
  const set = _remapPurgedIds(_prepare(data), purged, renewed)
  const categories = planCategories(local.categories, set.categories)
  const attributes = planAttributes(local.customAttributes, set.customAttributes)
  // 本机已删除的分类不承接新条目，归入未分类
  const categoryIds = new Set([...local.categories.filter(c => !c.deletedAt), ...categories.add].map(c => c.id))
  const idMap = new Map<string, string>()
  const bookmarks = planBookmarks(local.bookmarks, set.bookmarks, { categoryIds, nextOrder: local.nextOrder, purged, idMap })
  // 成员里网址重复被跳过的，改指向本机同网址那条，否则导入的笔记会丢成员
  const all = [...local.bookmarks, ...bookmarks.add]
  const groups = planGroups(local.siblingGroups, set.siblingGroups, { categoryIds, bookmarks: byId(all), idMap })
  const replaced = planSeedReplacements(local, set, {
    categoryIds, idMap, liveBookmarks: new Set(all.filter(b => !b.deletedAt).map(b => b.id)),
  })
  const swapped = new Set(replaced.map(r => r.id))
  bookmarks.existing = bookmarks.existing.filter(b => !swapped.has(b.id))
  groups.existing = groups.existing.filter(g => !swapped.has(g.id))
  return { categories, attributes, bookmarks, groups, renewed, replaced }
}
