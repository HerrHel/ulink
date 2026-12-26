/**
 * useDataShare — 分享组 / 分享分类 / Fork
 * 从 useDataIO 拆分，A4: 公开分享链接，A5: Fork 公开组，C4: 分类级分享与 Fork
 */
import { useDataStore } from '../../stores/data.js'
import { saveAppData } from '../../stores/app.js'
import { toast } from '../../lib/toast.js'

import { copyToClipboard, isValidShareGroupId } from '../../utils.js'
import { isThreePartCipher } from '../../crypto.js'
import { useCloudSync } from './useCloudSync.js'
import { remapNoteRefs } from '../../lib/noteRefs.js'
export { remapNoteRefs }
import {
  setGroupPublic, fetchPublicGroup, resolveGroupShareKey,
  upsertPublicCategoryShare, fetchPublicCategory,
  getCategoryShareId, deletePublicCategoryShare,
  fetchUserCategoryShares, deleteAllPublicCategoryShares, stopAllUserShares,
  CATEGORY_SHARE_PATH, CATEGORY_SHARE_PREFIX,
  type PublicCategoryData, type SharedAttributeDef
} from './syncShare.js'
import { SHARE_BASE } from '../../config/urls.js'
import { newId as genId } from '../../lib/newId.js'
// 网址比对与应用其余去重口径一致：结尾斜杠 / http(s) / www. / 大小写 / #锚点 差异视为同一书签
import { samePageKey } from '../../lib/samePage.js'
import { CAT_UNCATEGORIZED } from '../../config/constants.js'
import { t, tN } from '../../i18n/index.js'
import type { Bookmark, Category, SiblingGroup } from '../../types.js'

export {
  isValidShareGroupId,
  setGroupPublic,
  fetchPublicGroup,
  upsertPublicCategoryShare,
  fetchPublicCategory,
  getCategoryShareId,
  deletePublicCategoryShare,
  fetchUserCategoryShares,
  deleteAllPublicCategoryShares,
  stopAllUserShares,
}
export type { PublicCategoryData }

/**
 * M15：fork 复制的书签把 E2E 历史密文置空 —— 分享 RPC 返回的云端数据可能含旧版
 * 密文（title/url/notes），本地无 key 时照搬进 store 会显示乱码（还污染 URL 去重）。
 */
function stripCipherBookmark(b: Bookmark): Bookmark {
  return {
    ...b,
    title: isThreePartCipher(b.title) ? '' : b.title,
    url: isThreePartCipher(b.url) ? '' : b.url,
    notes: isThreePartCipher(b.notes) ? '' : b.notes,
  }
}

// ── 分享组（A4: 公开分享链接，升级为数据库持久化 + URL 路由）──

export async function shareGroup(gid: string) {
  const ds = useDataStore()
  const sg = ds.groupMap[gid]
  if (!sg) { toast(t('msg.groupNotExist'), false); return }

  // 开启公开分享前后台触发一次同步，把本地可能未同步的书签和组推送到云端
  try {
    void useCloudSync().fullSync().catch(() => {})
  } catch {
    /* 允许同步异常，不阻断分享操作 */
  }

  // 尝试设置为公开
  if (!sg.isPublic) {
    const ok = await setGroupPublic(gid, true)
    if (!ok) {
      toast(t('msg.shareLoginRequired'), false)
      return
    }
  }

  // 分享链接指向同域 SSR 路径（https://ulink.ren/s/<gid>）：Cloudflare Pages Function
  // 在服务端渲染完整 HTML，爬虫与人类拿到同一份预渲染页，社交预览 / 搜索引擎可读 og:*。
  // 旧链接（supabase 函数域 / #share/<gid> SPA 路由）由各端保留作向后兼容兜底。
  // 链接段是库端登记的分享 key（多数 = gid；撞号时带后缀，20261208000005）
  const url = `${SHARE_BASE}/${await resolveGroupShareKey(gid)}`
  copyToClipboard(url, t('msg.shareLinkLabel'))
}

/** 停止组公开分享 */
export async function stopShareGroup(gid: string): Promise<boolean> {
  const ds = useDataStore()
  const sg = ds.groupMap[gid]
  if (!sg) return false
  const ok = await setGroupPublic(gid, false)
  return ok
}

// ── 分享分类（C4: 分享该分类及其全部书签与组，不含敏感内容，实时读库热更新）──

/**
 * 分享「一个分类及其全部书签与组」。
 *
 * - 链接：https://ulink.ren/s/c/<share_id>（/s/c/ 前缀区分组分享 /s/<gid>）
 * - 数据：数据库分享记录（public_category_shares）+ RPC get_public_category 实时拉取，
 *   分享后分类下书签/组的增删改自动反映到分享页（热更新），无需重新分享。
 * - 安全：RPC 列级隔离，绝不返回 username/password；私密空间内不提供分享入口
 *   （菜单已按 curSpace 隐藏）。
 */
export async function shareCategory(catId: string) {
  const ds = useDataStore()
  const cat = ds.categoryMap[catId]
  if (!cat || cat.deletedAt) { toast(t('msg.categoryNotExist'), false); return }

  // 开启公开分享前后台触发一次同步，把本地可能未同步的书签和分类推送到云端
  try {
    void useCloudSync().fullSync().catch(() => {})
  } catch {
    /* 允许同步异常，不阻断分享操作 */
  }

  const shareId = await upsertPublicCategoryShare(catId)
  if (!shareId) {
    toast(t('msg.shareLoginRequired'), false)
    return
  }
  const url = `${SHARE_BASE}/${CATEGORY_SHARE_PATH}/${shareId}`
  copyToClipboard(url, t('msg.shareLinkLabel'))
}

/** 停止分类公开分享 */
export async function stopShareCategory(catId: string): Promise<boolean> {
  return await deletePublicCategoryShare(catId)
}

// ── 从 URL 导入分享数据（path 风格 /s/<id> 优先，hash #share/<id> 向后兼容）──

/**
 * 解析当前 URL 中的分享路由：
 * - path `/s/<gid>` → 组分享 gid
 * - path `/s/c/<share_id>` → 分类分享，返回 `cat:<share_id>`（CATEGORY_SHARE_PREFIX）
 * - hash `#share/<gid>` / `#share/c/<share_id>` → 向后兼容兜底
 *
 * 返回值语义：ShareView/App 收到非 `cat:` 前缀即组分享，`cat:` 前缀即分类分享。
 */
export function detectShareRoute(): string | null {
  // 1) path 分类分享：/s/c/<share_id>（段前缀优先于组，避免 /s/c/x 被组正则吃掉）
  const cm = location.pathname.match(/\/s\/c\/([a-zA-Z0-9_-]+)\/?$/)
  if (cm) return isValidShareGroupId(cm[1]) ? CATEGORY_SHARE_PREFIX + cm[1] : null
  // 2) path 风格：/s/<gid>（路由末段）
  const m = location.pathname.match(/\/s\/([a-zA-Z0-9_-]+)\/?$/)
  if (m) return isValidShareGroupId(m[1]) ? m[1] : null
  // 3) hash 兜底：#share/c/<share_id> 与 #share/<gid>（向后兼容旧链接 + 新链接里的 hash 兜底段）
  const hash = location.hash
  if (hash) {
    const cmatch = hash.match(/^#share\/c\/([a-zA-Z0-9_-]+)$/)
    if (cmatch) return isValidShareGroupId(cmatch[1]) ? CATEGORY_SHARE_PREFIX + cmatch[1] : null
    const match = hash.match(/^#share\/([a-zA-Z0-9_-]+)$/)
    if (match) return isValidShareGroupId(match[1]) ? match[1] : null
  }
  return null
}

/** 解析 detectShareRoute 返回值：是分类分享则返回 share_id，否则 null */
export function parseCategoryShareRoute(route: string): string | null {
  if (route.startsWith(CATEGORY_SHARE_PREFIX)) {
    const id = route.slice(CATEGORY_SHARE_PREFIX.length)
    return isValidShareGroupId(id) ? id : null
  }
  return null
}

// ── Fork 公开组到自己库（A5）──

/**
 * 分享里的标签编号换成本地的：同名标签直接用本机那个，没有的按原名新建。
 * 返回改写 attributes 的函数（没带定义的键原样保留）。
 */
function _importSharedTags(defs: SharedAttributeDef[] | undefined) {
  const ds = useDataStore()
  const map = new Map<string, string>()
  for (const d of defs || []) {
    // 页面内嵌数据没经过校验：缺字段或是历史密文的跳过
    if (!d?.id || typeof d.name !== 'string' || !d.name || isThreePartCipher(d.name)) continue
    let local = ds.customAttributes.find(a => !a.deletedAt && a.name === d.name)?.id
    if (!local) {
      local = ds.customAttributes.some(a => a.id === d.id) ? genId('attr') : d.id
      ds.addAttribute({ id: local, name: d.name, type: 'boolean' })
    }
    map.set(d.id, local)
  }
  return <T extends { attributes?: Record<string, boolean> }>(item: T): T => (map.size && item.attributes
    ? { ...item, attributes: Object.fromEntries(Object.entries(item.attributes).map(([k, v]) => [map.get(k) ?? k, v])) }
    : item)
}

/**
 * 把分享里的书签写进本地库。已有的不重复写：网址完全相同直接认本机那条；
 * 只差锚点 / 协议 / www 的，仅当分享里只有一条指向该页面时才认，否则几条都写入，一条不丢。
 * 返回新写入的书签与「分享里的旧 id → 本地 id」。
 */
function _importSharedBookmarks(incoming: Bookmark[], idMap: ReadonlyMap<string, string>) {
  const ds = useDataStore()
  const byUrl = new Map<string, string>()
  const byKey = new Map<string, string>()
  for (const e of ds.bookmarks) {
    if (e.deletedAt || !e.url) continue
    if (!byUrl.has(e.url)) byUrl.set(e.url, e.id)
    const key = samePageKey(e.url)
    if (key && !byKey.has(key)) byKey.set(key, e.id)
  }
  const sharedCount = new Map<string, number>()
  for (const url of new Set(incoming.map(b => b.url))) {
    const key = samePageKey(url)
    if (key) sharedCount.set(key, (sharedCount.get(key) || 0) + 1)
  }
  const oldIds = new Map<string, string>()
  for (const [oldId, newId] of idMap) oldIds.set(newId, oldId)
  const oldToLocal = new Map<string, string>()
  const actualAdded: Bookmark[] = []
  for (const b of incoming) {
    const key = samePageKey(b.url)
    let local = b.url ? byUrl.get(b.url) ?? (sharedCount.get(key) === 1 ? byKey.get(key) : undefined) : undefined
    if (!local) {
      ds.addBookmark(b)
      actualAdded.push(b)
      local = b.id
      if (b.url) byUrl.set(b.url, b.id)
    }
    const oldId = oldIds.get(b.id)
    if (oldId) oldToLocal.set(oldId, local)
  }
  return { actualAdded, oldToLocal }
}

function _localMemberIds(ids: readonly string[] | undefined, oldToLocal: ReadonlyMap<string, string>): string[] {
  return [...new Set((ids || []).map(id => oldToLocal.get(id)).filter((id): id is string => !!id))]
}


/**
 * 本地是否已经存过这篇分享笔记：同名、未删除，且分享里的每个收录书签（按 URL）都已在这个组里。
 * 没有收录书签的纯笔记按「同名 + 正文相同」判定。
 *
 * 用途：同一份分享再点一次「保存笔记」时不再复制出第二份——书签按 URL 去重后，
 * 第二份的收录列表会被全部过滤掉，变成一篇「0 个书签」的空壳笔记。
 */
export function findSavedGroupCopy(group: SiblingGroup, bookmarks: Bookmark[]): SiblingGroup | null {
  const ds = useDataStore()
  const memberIds = new Set(group.bookmarkIds || [])
  const urls = bookmarks
    .filter(b => memberIds.has(b.id))
    .map(b => samePageKey(b.url))
    .filter(Boolean)
  for (const g of ds.siblingGroups) {
    if (g.deletedAt || g.name !== group.name) continue
    if (!urls.length) {
      if (!(g.bookmarkIds || []).length && (g.notes || '') === (group.notes || '')) return g
      continue
    }
    const localUrls = new Set(
      (g.bookmarkIds || [])
        .map(id => ds.bookmarkMap[id])
        .filter((b): b is Bookmark => !!b && !b.deletedAt)
        .map(b => samePageKey(b.url)),
    )
    if (urls.every(u => localUrls.has(u))) return g
  }
  return null
}

/** 返回新建组的本地 id（调用方据此在保存后直接打开这篇笔记）；已存过则直接返回已有那份的 id */
export async function forkPublicGroup(
  group: SiblingGroup, bookmarks: Bookmark[],
  opts: { quiet?: boolean; attributeDefs?: SharedAttributeDef[] } = {},
): Promise<string> {
  const ds = useDataStore()
  const sync = useCloudSync()
  const now = Date.now()

  // 已经存过这篇笔记：不再复制出第二份（第二份会因书签去重变成 0 个书签的空壳），直接打开已有那份
  const saved = findSavedGroupCopy(group, bookmarks)
  if (saved) {
    if (!opts.quiet) toast(t('msg.forkAlreadySaved', { name: saved.name }))
    return saved.id
  }

  const localTags = _importSharedTags(opts.attributeDefs)

  // 为所有书签和组生成新 ID（复制模式）
  const idMap = new Map<string, string>()

  const newGroupId = genId('g')
  idMap.set(group.id, newGroupId)

  const newBookmarks: Bookmark[] = []
  for (const b of bookmarks) {
    const newId = genId('b', newBookmarks.length)
    idMap.set(b.id, newId)
    newBookmarks.push({
      ...localTags(stripCipherBookmark(b)),
      id: newId,
      // 组 fork 必须重置分类：分享者 categoryId 在访问者库中不存在，
      categoryId: CAT_UNCATEGORIZED,
      password: '',  // 不复制密码
      username: '',  // 不复制用户名
      createdAt: now,
      updatedAt: now,
    })
  }

  // 本机已有同一网址的不重复入库，组里直接引用本机那条
  const { actualAdded, oldToLocal } = _importSharedBookmarks(newBookmarks, idMap)

  // B-10 修复：用 oldToLocal 映射 parentId，保留父子关系。
  // 旧实现不映射 parentId → 子书签 parentId 指向原分享者旧 id（本地不存在）→ 孤儿不可见。
  for (const b of actualAdded) {
    if (b.parentId) {
      const newParentId = oldToLocal.get(b.parentId)
      if (newParentId && newParentId !== b.id) {
        ds.updateBookmark(b.id, { parentId: newParentId })
      } else {
        // 父书签不在本次 fork 范围内或映射失败 → 变为顶层书签（不悬挂）
        ds.updateBookmark(b.id, { parentId: null })
      }
    }
  }

  // 组成员换成本地 id（新入库的或本机已有的）；分享里没带到的 id 丢弃，避免悬空
  const newBookmarkIds = _localMemberIds(group.bookmarkIds, oldToLocal)

  const newGroup: SiblingGroup = {
    ...localTags(group),
    id: newGroupId,
    // 笔记内联卡片跟着换成本地 id（新入库的用新 id，去重跳过的用本地已有书签 id）
    notes: remapNoteRefs(group.notes, oldToLocal),
    bookmarkIds: newBookmarkIds,
    categoryId: CAT_UNCATEGORIZED,
    isPublic: false,
    updatedAt: now,
    useCount: 0,
  }
  ds.addGroup(newGroup)
  saveAppData()

  // 触发云端同步（由标准 push 管道处理加密/队列/冲突检测）
  try { sync.fullSync().catch(() => {}) } catch { /* 静默 */ }

  // 报告实际入库条数（而非全部 bookmarks 数），避免跳过去重后仍夸大计数。
  const count = actualAdded.length
  if (!opts.quiet) toast(t('msg.forkedGroup', { name: group.name, count }))
  return newGroupId
}

// ── Fork 公开分类到自己库（C4：分类 + 其下全部书签与组）──

/**
 * 复制公开分类到本地库：
 * - 本地存在同名分类 → 归入该分类；否则新建（沿用分享的名称/图标/颜色）
 * - 书签按 URL 去重（同 URL 跳过，沿用本地已有项），不复制密码/用户名
 * - 组整体复制（bookmarkIds 映射到实际入库/本地已有书签 id，丢弃悬空引用）
 */
/** 返回落地分类的本地 id（新建或并入的同名分类） */
export async function forkPublicCategory(data: PublicCategoryData, opts: { quiet?: boolean } = {}): Promise<string> {
  const ds = useDataStore()
  const sync = useCloudSync()
  const now = Date.now()
  const cat: Category = data.category
  // 写入前先认出本地已存过的组（见 findSavedGroupCopy），复制时跳过，避免出现 0 个书签的重复笔记
  const savedCopies = new Map<string, string>()
  for (const g of data.groups) {
    const s = findSavedGroupCopy(g, data.bookmarks)
    if (s) savedCopies.set(g.id, s.id)
  }

  const localTags = _importSharedTags(data.attributeDefs)

  // ── 1. 目标分类：同名复用，否则新建 ──
  let catId = cat.id
  const existingCat = ds.categories.find(c => !c.deletedAt && c.name === cat.name)
  if (existingCat) {
    catId = existingCat.id
  } else {
    catId = genId('cat')
    const order = ds.categories.reduce((m, c) => (c.order ?? 0) > m ? c.order : m, -1) + 1
    ds.addCategory({ id: catId, name: cat.name, icon: cat.icon || 'star', color: cat.color || '', order })
  }

  // ── 2. 书签：生成新 id + URL 去重入库 ──
  const idMap = new Map<string, string>()
  const newBookmarks: Bookmark[] = []
  for (const b of data.bookmarks) {
    const newId = genId('b', newBookmarks.length)
    idMap.set(b.id, newId)
    newBookmarks.push({
      ...localTags(stripCipherBookmark(b)),
      id: newId,
      categoryId: catId,
      password: '',  // 不复制密码
      username: '',  // 不复制用户名
      createdAt: now,
      updatedAt: now,
    })
  }

  const { actualAdded, oldToLocal } = _importSharedBookmarks(newBookmarks, idMap)

  // 父子关系映射（同 forkPublicGroup B-10 修复）
  for (const b of actualAdded) {
    if (b.parentId) {
      const newParentId = oldToLocal.get(b.parentId)
      if (newParentId && newParentId !== b.id) {
        ds.updateBookmark(b.id, { parentId: newParentId })
      } else {
        ds.updateBookmark(b.id, { parentId: null })
      }
    }
  }

  // ── 3. 组：整体复制，bookmarkIds 映射到实际 id，丢弃悬空 ──
  const newGroups: SiblingGroup[] = []
  // 笔记内联卡片 / 组引用卡片换成本地 id：需等所有组都分到 id 后再改写（组之间可互相引用）
  const gidMap = new Map<string, string>(savedCopies)
  for (const g of data.groups) {
    if (savedCopies.has(g.id)) continue
    const newGid = genId('g', newGroups.length)
    gidMap.set(g.id, newGid)
    idMap.set(g.id, newGid)
    const newBookmarkIds = _localMemberIds(g.bookmarkIds, oldToLocal)
    newGroups.push({
      ...localTags(g),
      id: newGid,
      categoryId: catId,
      bookmarkIds: newBookmarkIds,
      isPublic: false,
      updatedAt: now,
      useCount: 0,
    })
  }
  for (const g of newGroups) g.notes = remapNoteRefs(g.notes, oldToLocal, gidMap)
  for (const g of newGroups) ds.addGroup(g)

  saveAppData()
  try { sync.fullSync().catch(() => {}) } catch { /* 静默 */ }

  const count = actualAdded.length
  const groupCount = newGroups.length
  if (!opts.quiet) toast(tN('msg.forkedCategory', count, { name: cat.name, groups: groupCount }))
  return catId
}
