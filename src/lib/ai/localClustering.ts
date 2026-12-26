/**
 * localClustering.ts — 本地聚类与书签整理分析引擎
 * 严守边界：绝不将子书签、已进组书签、已分类书签误判为未整理。
 * 建议分类完全基于用户已有分类体系和同域关联，杜绝臆造新分类。
 */

import type { Bookmark, Category, SiblingGroup } from '../../types.js'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'
import { suggestCategory } from '../ai-classify.js'
import { isThreePartCipher } from '../../crypto.js'
import { registrableDomain } from '../registrableDomain.js'
import { samePageKey } from '../samePage.js'
import { isComparable, isMergeable, joinAccount, type Account } from './mergeBookmarks.js'

export interface BookmarkCluster {
  id: string
  name: string
  suggestedCategoryId?: string
  suggestedCategoryName: string
  bookmarks: Bookmark[]
}

export interface DuplicateCluster {
  primary: Bookmark
  duplicates: Bookmark[]
  normalizedUrl: string
}

export interface UncategorizedGroupItem {
  group: SiblingGroup
  suggestedCategoryId?: string
  suggestedCategoryName: string
  bookmarkCount: number
}

export interface VaultHygieneStats {
  totalCount: number
  uncategorizedCount: number
  uncategorizedGroupCount: number
  duplicateCount: number
}

/**
 * 分类名命中判定：
 * - 中文名直接子串匹配；
 * - 拉丁/ASCII 名（尤其 2 字母「AI」「UI」「GO」）必须命中词边界，
 *   否则 Gmail / Trainline / Tailwind 都会被误归到「AI」。
 */
function _categoryTokenHit(textLower: string, token: string): boolean {
  const t = token.trim().toLowerCase()
  if (!t) return false
  if (/[\u3400-\u9fff]/.test(t)) return textLower.includes(t)
  const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(textLower)
}

/**
 * 判定是否为系统官方内置书签（如官网落地页、Edge扩展、App入口等）
 * 必须受到保护，杜绝参与重复剔除、误删或无意义的整理干扰
 */
export function isOfficialBookmark(b: Bookmark): boolean {
  if (!b || !b.id) return false
  return b.id.startsWith('bm_ulink_')
}

/**
 * 提取简化根域名
 */
function extractDomain(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    return u.hostname.replace(/^www\./i, '').toLowerCase().trim()
  } catch {
    return ''
  }
}

/**
 * 严格判定是否为真正待整理书签
 * 守护红线：
 * 1. 已软删除项不算
 * 2. 子书签（有 parentId）归属父卡片，不算未整理
 * 3. 已归入任何笔记组（SiblingGroup）中的书签，不算未整理
 * 4. 已有有效分类的书签，不算未整理
 */
export function isUncategorized(b: Bookmark, groupedBookmarkIds?: Set<string>): boolean {
  if (b.deletedAt) return false
  if (isOfficialBookmark(b)) return false
  if (b.parentId) return false
  if (groupedBookmarkIds && groupedBookmarkIds.has(b.id)) return false
  return !b.categoryId || b.categoryId === CAT_UNCATEGORIZED
}

/**
 * 对未整理书签按建议目标分类聚合
 * 优先依据用户现有分类中同域名的归属历史；其次依据 ai-classify 分类匹配现有分类
 */
export function clusterUncategorizedBookmarks(
  bookmarks: Bookmark[],
  categories: Category[],
  groupedBookmarkIds?: Set<string>,
): BookmarkCluster[] {
  const activeCategories = categories.filter(c => !c.deletedAt && c.id !== CAT_ALL && c.id !== CAT_UNCATEGORIZED)
  const categoryMap = new Map(activeCategories.map(c => [c.id, c]))

  // 1. 过滤出严格待整理的书签
  const uncategorized = bookmarks.filter(b => isUncategorized(b, groupedBookmarkIds))
  if (!uncategorized.length) return []

  // 2. 从用户已分类的书签中学习域名与分类偏好
  const domainToCatCount = new Map<string, Map<string, number>>()
  for (const b of bookmarks) {
    if (b.deletedAt || !b.categoryId || b.categoryId === CAT_UNCATEGORIZED) continue
    const dm = extractDomain(b.url)
    if (!dm) continue
    if (!domainToCatCount.has(dm)) domainToCatCount.set(dm, new Map())
    const catMap = domainToCatCount.get(dm)!
    catMap.set(b.categoryId, (catMap.get(b.categoryId) || 0) + 1)
  }

  // 3. 对每个未整理书签确定建议分类
  const catClusters = new Map<string, Bookmark[]>()
  const unassigned: Bookmark[] = []

  for (const b of uncategorized) {
    const dm = extractDomain(b.url)
    let bestCatId: string | null = null

    // 优先：用户自己以往把该域名放到了哪个分类
    if (dm && domainToCatCount.has(dm)) {
      const catCount = domainToCatCount.get(dm)!
      let maxCnt = 0
      for (const [cid, cnt] of catCount.entries()) {
        if (cnt > maxCnt && categoryMap.has(cid)) {
          maxCnt = cnt
          bestCatId = cid
        }
      }
    }

    // 次选：基于现有分类名称或标准分类别名匹配
    if (!bestCatId) {
      bestCatId = suggestCategory(b.url, b.title, activeCategories)
      if (!bestCatId) {
        // 尝试为复合分类名（如「前端开发」、「设计资源」）派生基础词参与推荐
        const syntheticCategories = activeCategories.flatMap((cat) => {
          const syn: Category[] = [{ ...cat }]
          if (cat.name.includes('开发')) syn.push({ ...cat, name: '开发' })
          if (cat.name.includes('设计')) syn.push({ ...cat, name: '设计' })
          if (cat.name.includes('工具')) syn.push({ ...cat, name: '工具' })
          if (cat.name.includes('AI') || cat.name.toLowerCase().includes('ai')) syn.push({ ...cat, name: 'AI' })
          if (cat.name.includes('视频') || cat.name.includes('影音')) syn.push({ ...cat, name: '视频' })
          if (cat.name.includes('学习') || cat.name.includes('教程')) syn.push({ ...cat, name: '学习' })
          return syn
        })
        const matchedSynthId = suggestCategory(b.url, b.title, syntheticCategories)
        if (matchedSynthId) {
          bestCatId = matchedSynthId
        }
      }
      if (!bestCatId) {
        const textLower = `${b.title || ''} ${b.url || ''}`.toLowerCase()
        for (const cat of activeCategories) {
          const catLower = cat.name.toLowerCase()
          if (_categoryTokenHit(textLower, catLower) || (catLower.length >= 2 && catLower.split(/[\s/、]+/).some(part => _categoryTokenHit(textLower, part)))) {
            bestCatId = cat.id
            break
          }
        }
      }
    }

    if (bestCatId && categoryMap.has(bestCatId)) {
      const list = catClusters.get(bestCatId) || []
      list.push(b)
      catClusters.set(bestCatId, list)
    } else {
      unassigned.push(b)
    }
  }

  const result: BookmarkCluster[] = []
  let clusterIdx = 1

  for (const [catId, bms] of catClusters.entries()) {
    const cat = categoryMap.get(catId)!
    result.push({
      id: `cluster_${clusterIdx++}`,
      name: cat.name,
      suggestedCategoryId: cat.id,
      suggestedCategoryName: cat.name,
      bookmarks: bms,
    })
  }

  if (unassigned.length > 0) {
    result.push({
      id: 'cluster_unassigned',
      name: '待分配分类',
      suggestedCategoryName: '未分类',
      bookmarks: unassigned,
    })
  }

  return result
}

export interface ParentChildLink {
  childId: string
  parentId: string
}

/**
 * 识别「同一站点下的子页」并建议 parentId 从属嵌套（纯函数）
 * 严守红线：
 * 1. 仅未删除、无 parentId、非官方书签参与（已有归属的子书签绝不重复整理）；
 * 2. 同域名（去 www）且子页路径是父路径的严格下级（按 / 段边界前缀匹配，杜绝 /a/b 误配 /a/bc）；
 * 3. 多个候选父级取路径最长者（挂在最近栏目页下）；若该父级自身也将被嵌套则沿祖先拍平，
 *    保证输出是一层扁平嵌套（卡片 UI 仅渲染一层子书签），杜绝祖孙链与环；
 * 4. 同路径仅参数不同（如 /watch?v=1 与 /watch?v=2）互不为父子；
 * 5. 跨子域：子域名页面（chat.deepseek.com、platform.deepseek.com/usage）归入同一根域名的主页
 *    （主机名即根域名、路径为空，如 www.deepseek.com/）。父级必须是根域名主页，带路径的页面不跨子域收纳；
 *    根域名按 registrableDomain 计算，多段后缀（com.cn）与共享托管后缀（github.io）不会误归；
 *    同主机名的父级永远优先于跨子域父级。
 */
export function detectParentChildRelations(bookmarks: Bookmark[]): ParentChildLink[] {
  const candidates = bookmarks.filter((b) => !b.deletedAt && b.url && !isThreePartCipher(b.url) && !b.parentId && !isOfficialBookmark(b))
  const parsed = new Map<string, { host: string; root: string; segs: string[] }>()
  for (const b of candidates) {
    try {
      const u = new URL(b.url.trim())
      const host = u.hostname.replace(/^www\./i, '').toLowerCase()
      parsed.set(b.id, {
        host,
        root: registrableDomain(host),
        segs: u.pathname.split('/').filter(Boolean),
      })
    } catch {
      // 非法 URL 不参与嵌套建议
    }
  }

  // child → 最优父候选。分值：同主机名取父路径段数（越长越近）；跨子域的根域名主页固定为 -1，低于任何同主机名父级
  const CROSS_SUBDOMAIN_SCORE = -1
  const bestParent = new Map<string, string>()
  const bestScore = new Map<string, number>()
  for (const child of candidates) {
    const c = parsed.get(child.id)
    if (!c) continue
    for (const parent of candidates) {
      if (parent.id === child.id) continue
      const p = parsed.get(parent.id)
      if (!p) continue
      let score: number
      if (p.host === c.host) {
        if (p.segs.length >= c.segs.length) continue
        if (!p.segs.every((seg, i) => seg === c.segs[i])) continue
        score = p.segs.length
      } else {
        // 父级是根域名主页，子级是它的子域名
        if (!p.root || p.host !== p.root || p.segs.length !== 0) continue
        if (c.root !== p.root) continue
        score = CROSS_SUBDOMAIN_SCORE
      }
      if (score > (bestScore.get(child.id) ?? -2)) {
        bestParent.set(child.id, parent.id)
        bestScore.set(child.id, score)
      }
    }
  }

  // 拍平：父级自身也将被嵌套时沿祖先上移，直到落到不再被嵌套的顶层父级
  const links: ParentChildLink[] = []
  for (const [childId, parentId] of bestParent.entries()) {
    let top = parentId
    const guard = new Set<string>([childId])
    while (bestParent.has(top) && !guard.has(top)) {
      guard.add(top)
      top = bestParent.get(top)!
    }
    if (top !== childId) {
      links.push({ childId, parentId: top })
    }
  }
  return links
}

/**
 * 判定是否为未分类的笔记组
 */
export function isUncategorizedGroup(g: SiblingGroup): boolean {
  if (g.deletedAt) return false
  return !g.categoryId || g.categoryId === CAT_UNCATEGORIZED
}

/**
 * 未分类项计数 —— 口径与侧栏「未分类」徽标一致：顶层书签（不含子书签、官方示例）+ 笔记组。
 * 所有对用户报告「未分类还有多少」的地方都必须用它，不能只数书签（否则笔记积压时会谎报清零）。
 */
export function countUncategorizedItems(
  bookmarks: Bookmark[],
  groups?: SiblingGroup[],
): { bookmarks: number; groups: number; total: number } {
  const b = bookmarks.filter(x => isUncategorized(x)).length
  const g = (groups || []).filter(x => isUncategorizedGroup(x)).length
  return { bookmarks: b, groups: g, total: b + g }
}

/**
 * 检索并分析未分类笔记组，并基于组内书签或标题关键词匹配现有分类
 */
export function findUncategorizedGroups(
  groups: SiblingGroup[],
  categories: Category[],
  bookmarks: Bookmark[],
): UncategorizedGroupItem[] {
  const activeCats = categories.filter(c => !c.deletedAt && c.id !== CAT_ALL && c.id !== CAT_UNCATEGORIZED)
  const catMap = new Map(activeCats.map(c => [c.id, c]))
  const bmMap = new Map(bookmarks.filter(b => !b.deletedAt).map(b => [b.id, b]))

  const uncatGroups = groups.filter(g => isUncategorizedGroup(g))
  if (!uncatGroups.length) return []

  return uncatGroups.map(g => {
    let bestCatId: string | null = null

    // 1. 优先：根据组内书签的历史分类统计最高频分类
    const catCount = new Map<string, number>()
    for (const bid of g.bookmarkIds || []) {
      const bm = bmMap.get(bid)
      if (bm?.categoryId && bm.categoryId !== CAT_UNCATEGORIZED && catMap.has(bm.categoryId)) {
        catCount.set(bm.categoryId, (catCount.get(bm.categoryId) || 0) + 1)
      }
    }
    let maxCnt = 0
    for (const [cid, cnt] of catCount.entries()) {
      if (cnt > maxCnt) {
        maxCnt = cnt
        bestCatId = cid
      }
    }

    // 2. 次选：根据组名称与现有分类名匹配
    if (!bestCatId) {
      const plainNotes = g.notes && !isThreePartCipher(g.notes) ? g.notes.replace(/<[^>]+>/g, '') : ''
      const plainName = g.name && !isThreePartCipher(g.name) ? g.name : ''
      const textLower = `${plainName} ${plainNotes}`.toLowerCase()
      for (const cat of activeCats) {
        const catLower = cat.name.toLowerCase()
        if (_categoryTokenHit(textLower, catLower) || (catLower.length >= 2 && catLower.split(/[\s/、]+/).some(p => _categoryTokenHit(textLower, p)))) {
          bestCatId = cat.id
          break
        }
      }
    }

    const cat = bestCatId ? catMap.get(bestCatId) : null
    return {
      group: g,
      suggestedCategoryId: cat?.id,
      suggestedCategoryName: cat?.name || '未分类',
      bookmarkCount: (g.bookmarkIds || []).length,
    }
  })
}

/**
 * 计算书签完整度与留存权重评分（质量分越高，越应作为 primary 保留）
 * 1. 真实点击频次权重最高；
 * 2. 属于有效业务分类（非未分类 CAT_UNCATEGORIZED）权重极高，杜绝“未分类”覆盖已分类；
 * 3. 拥有自定义属性/标签、备注说明等元数据加分；
 * 4. 用户自建书签（非初始 seed 如 b1~b13）在平局时略微优先。
 */
function getBookmarkQualityScore(b: Bookmark): number {
  let score = 0
  if (b.useCount && b.useCount > 0) score += Math.min(b.useCount * 10, 100)
  if (b.categoryId && b.categoryId !== CAT_UNCATEGORIZED) score += 50
  if (b.attributes && Object.keys(b.attributes).length > 0) score += 20
  if (b.notes && b.notes.trim()) score += 15
  if (!/^b\d+$/.test(b.id)) score += 10
  return score
}

/**
 * 查找可合并的重复书签：同一页（lib/samePage.ts）且账号不冲突，账号不同的不算重复
 * 严格红线：
 * 1. 排除系统官方保留书签（如 bm_ulink_*）
 * 2. 排除子书签（子书签为卡片附属链接，绝不作为顶层重复项被剔除）
 * 3. 严格去重同一 ID（防御同 ID 对象在数组内重复出现导致自删）
 */
export function findDuplicateCandidates(bookmarks: Bookmark[]): DuplicateCluster[] {
  const seenIds = new Set<string>()
  const byPage = new Map<string, Bookmark[]>()
  for (const b of bookmarks) {
    if (!b?.id || seenIds.has(b.id) || !isMergeable(b) || isOfficialBookmark(b)) continue
    seenIds.add(b.id)
    const key = samePageKey(b.url)
    const list = byPage.get(key)
    if (list) list.push(b)
    else byPage.set(key, [b])
  }

  const results: DuplicateCluster[] = []
  for (const [normalizedUrl, bms] of byPage) {
    if (bms.length < 2) continue
    // 主书签：综合质量评分（分类完整度 > 点击频次 > 元数据 > 非预置seed）最高，次选 updatedAt 最新的
    const sorted = [...bms].sort((a, b) =>
      getBookmarkQualityScore(b) - getBookmarkQualityScore(a) || (b.updatedAt || 0) - (a.updatedAt || 0))
    // 同一页里按账号再分：每条并入第一个账号不冲突的主书签，并不进去的自成一条
    const parts: Array<{ account: Account; primary: Bookmark; duplicates: Bookmark[] }> = []
    for (const b of sorted) {
      let joined: Account | null = null
      const home = parts.find(p => (joined = joinAccount(p.account, b)))
      if (home) {
        home.account = joined!
        home.duplicates.push(b)
      } else parts.push({ account: b, primary: b, duplicates: [] })
    }
    for (const { primary, duplicates } of parts) {
      if (duplicates.length) results.push({ primary, duplicates, normalizedUrl })
    }
  }
  return results
}

/**
 * 涉及子书签的重复：同一页、账号不冲突，且至少一条是子书签。只用来提示，不参与合并。
 */
export function findNestedDuplicates(bookmarks: Bookmark[]): Bookmark[][] {
  const byPage = new Map<string, Bookmark[]>()
  for (const b of bookmarks) {
    if (!isComparable(b) || isOfficialBookmark(b)) continue
    const key = samePageKey(b.url)
    const list = byPage.get(key)
    if (list) list.push(b)
    else byPage.set(key, [b])
  }
  const out: Bookmark[][] = []
  for (const list of byPage.values()) {
    if (list.length < 2 || !list.some(b => b.parentId)) continue
    const kids = list.filter(b => b.parentId)
    const hit = list.filter(b => (b.parentId ? list : kids).some(o => o !== b && joinAccount(o, b)))
    if (hit.length > 1) out.push(hit)
  }
  return out
}

/**
 * 汇总书签库当前状态
 */
export function calculateVaultHealth(
  bookmarks: Bookmark[],
  _categories: Category[],
  groupedBookmarkIds?: Set<string>,
  groups?: SiblingGroup[],
): VaultHygieneStats {
  const active = bookmarks.filter(b => !b.deletedAt)
  const totalCount = active.length
  if (totalCount === 0) {
    return {
      totalCount: 0,
      uncategorizedCount: 0,
      uncategorizedGroupCount: 0,
      duplicateCount: 0,
    }
  }

  const uncategorizedCount = active.filter(b => isUncategorized(b, groupedBookmarkIds)).length
  const duplicates = findDuplicateCandidates(active)
  const duplicateCount = duplicates.reduce((acc, d) => acc + d.duplicates.length, 0)
  const uncategorizedGroupCount = groups ? groups.filter(g => isUncategorizedGroup(g)).length : 0

  return {
    totalCount,
    uncategorizedCount,
    uncategorizedGroupCount,
    duplicateCount,
  }
}
