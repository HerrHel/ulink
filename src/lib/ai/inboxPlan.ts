/**
 * inboxPlan.ts — 收件箱清零（整理未分类）归类预案的唯一来源
 * /inbox 指令块（出草稿卡片）与任务计划步骤 applyInboxZeroClustering（确认后直接落盘）共用，
 * 保证两条入口的归类结果、未分类报数口径一致。只计算，不落盘。
 *
 * 两段式归类：
 * 1. 本地规则（域名历史 / 内置词表 / 分类名命中）+ 同站子页嵌套，零成本、离线可用；
 * 2. 规则归不进现有分类的书签与笔记组，交给大模型（inboxLlmClassify）：优先现有分类，都不合适时
 *    建议新分类（哨兵 id `newcat:<名称>`，确认应用时才建，见 inboxNewCategory.ts）；
 *    失败 / 未启用 fail-open，只影响「还剩多少没归类」的如实报数。
 *
 * 笔记引用的书签（笔记组 bookmarkIds，如随分享笔记一起保存的网址）仍按自身分类显示在列表里、
 * 侧栏也计入未分类，所以同样要归类：笔记组有了去处时，组内未分类书签随笔记一起归入同一分类；
 * 笔记组已在某个分类里时同理；笔记组没去处时，它们按普通书签参与规则与大模型归类。
 */

import {
  isUncategorized,
  isUncategorizedGroup,
  detectParentChildRelations,
  clusterUncategorizedBookmarks,
  findUncategorizedGroups,
  type BookmarkCluster,
  type ParentChildLink,
} from './localClustering.js'
import { classifyWithLlm } from './inboxLlmClassify.js'
import { isNewCategoryId, newCategoryNameOf } from './inboxNewCategory.js'
import { refreshAiAccessSoon } from '../../composables/domain/useEntitlement.js'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'
import { getLocale } from '../../i18n/index.js'
import type { Bookmark, Category, SiblingGroup } from '../../types.js'

export type InboxGroupMove = { group: SiblingGroup; categoryId: string; categoryName?: string; ai: boolean }

export interface InboxPlan {
  /** 本地规则命中的书签聚类 */
  localClusters: BookmarkCluster[]
  /** 大模型建议的书签聚类 */
  aiClusters: BookmarkCluster[]
  /** 同站子页嵌套 */
  relations: ParentChildLink[]
  /** 笔记组归类（规则 + 大模型） */
  groupMoves: InboxGroupMove[]
  /** 送审大模型的条数（0 = 未调用） */
  aiSentCount: number
  /** 大模型失败原因：'disabled' = AI 未开启；空 = 成功或未调用 */
  aiError: string
  /** left 中因单次上限还没轮到大模型看的项数（再整理一次即可接着处理） */
  unsent: number
  /** 本预案覆盖不到、仍留在未分类的项（口径对齐侧栏） */
  left: { bookmarks: number; groups: number; total: number }
}

/** 本次打开已送审过的条目：下一轮排到后面，免得拿不准的那批一直占着单次名额，后面的永远轮不到 */
const triedIds = new Set<string>()

export async function planInboxZero(
  data: { bookmarks: Bookmark[]; siblingGroups?: SiblingGroup[]; categories: Category[] },
  opts?: { signal?: AbortSignal; useLlm?: boolean; turnId?: string; onProgress?: (done: number, total: number) => void },
): Promise<InboxPlan> {
  const groups = data.siblingGroups || []
  const activeCats = (data.categories || []).filter(
    (c) => !c.deletedAt && c.id !== CAT_ALL && c.id !== CAT_UNCATEGORIZED,
  )
  const catById = new Map(activeCats.map((c) => [c.id, c]))
  /** 目标分类名：现有分类取名称，新分类哨兵取建议名；都不是返回 undefined（不可用的目标） */
  const targetName = (catId?: string): string | undefined =>
    isNewCategoryId(catId) ? newCategoryNameOf(catId) : catId ? catById.get(catId)?.name : undefined

  // ── 第 1 段：本地规则 ──
  const bmById = new Map(data.bookmarks.map((b) => [b.id, b]))
  const uncatIds = new Set(data.bookmarks.filter((b) => isUncategorized(b)).map((b) => b.id))
  const relations = detectParentChildRelations(data.bookmarks).filter((r) => uncatIds.has(r.childId))
  const nestedChildIds = new Set(relations.map((r) => r.childId))

  const groupMoves: InboxGroupMove[] = []
  const leftoverGroups: SiblingGroup[] = []
  for (const gi of findUncategorizedGroups(groups, data.categories, data.bookmarks)) {
    if (gi.suggestedCategoryId && catById.has(gi.suggestedCategoryId)) {
      groupMoves.push({ group: gi.group, categoryId: gi.suggestedCategoryId, categoryName: gi.suggestedCategoryName, ai: false })
    } else {
      leftoverGroups.push(gi.group)
    }
  }

  // 随笔记组归类的书签：组内未分类、非子页嵌套的书签跟随笔记组去处（一个书签只跟第一个有去处的组）
  const followTarget = new Map<string, string>()
  const addFollowers = (moves: InboxGroupMove[]) => {
    for (const m of moves) {
      for (const id of m.group.bookmarkIds || []) {
        if (uncatIds.has(id) && !nestedChildIds.has(id) && !followTarget.has(id)) followTarget.set(id, m.categoryId)
      }
    }
  }
  const followerClusters = (ids: Iterable<string>, prefix: string): BookmarkCluster[] => {
    const byCat = new Map<string, Bookmark[]>()
    for (const id of ids) {
      const b = bmById.get(id)
      const catId = followTarget.get(id)
      if (b && catId) byCat.set(catId, [...(byCat.get(catId) || []), b])
    }
    let n = 1
    return [...byCat].map(([catId, bms]) => {
      const name = targetName(catId) || ''
      return { id: `${prefix}${n++}`, name, suggestedCategoryId: catId, suggestedCategoryName: name, bookmarks: bms }
    })
  }
  // 已归类的笔记组同样带走组内仍未分类的书签（例如上次只归了笔记本身），再看本次要归的组
  addFollowers(
    groups
      .filter((g) => !g.deletedAt && !isUncategorizedGroup(g) && catById.has(g.categoryId))
      .map((g) => ({ group: g, categoryId: g.categoryId, ai: false })),
  )
  addFollowers(groupMoves)
  const ruleFollowerIds = new Set(followTarget.keys())

  const clusters = clusterUncategorizedBookmarks(
    data.bookmarks.filter((b) => !nestedChildIds.has(b.id) && !ruleFollowerIds.has(b.id)),
    data.categories,
  )
  const localClusters = [
    ...clusters.filter(
      (c) => c.suggestedCategoryId && c.suggestedCategoryId !== CAT_UNCATEGORIZED && c.id !== 'cluster_unassigned',
    ),
    ...followerClusters(ruleFollowerIds, 'cluster_follow_'),
  ]
  const leftoverBookmarks = clusters.find((c) => c.id === 'cluster_unassigned')?.bookmarks || []

  // ── 第 2 段：大模型兜底（仅规则未命中项） ──
  const aiClusters: BookmarkCluster[] = []
  let aiError = ''
  let aiSentCount = 0
  let unsentIds: string[] = []
  // 没有任何现有分类也送审：模型可以建议新分类
  if (opts?.useLlm !== false && (leftoverBookmarks.length || leftoverGroups.length)) {
    const items = [
      ...leftoverBookmarks.map((b) => ({ id: `b:${b.id}`, title: b.title, url: b.url })),
      ...leftoverGroups.map((g) => ({ id: `g:${g.id}`, title: g.name })),
    ]
    const llm = await classifyWithLlm(
      [...items.filter((it) => !triedIds.has(it.id)), ...items.filter((it) => triedIds.has(it.id))],
      activeCats,
      { signal: opts?.signal, isZh: getLocale() === 'zh-CN', turnId: opts?.turnId, onProgress: opts?.onProgress },
    )
    aiError = llm.error || ''
    aiSentCount = llm.sentCount
    if (!llm.error && llm.sentCount > 0) {
      unsentIds = llm.unsentIds || []
      const waiting = new Set(unsentIds)
      for (const it of items) if (!waiting.has(it.id)) triedIds.add(it.id)
      // 上一轮看过、仍拿不准的不算「没轮到」
      unsentIds = unsentIds.filter((id) => !triedIds.has(id))
    }
    // 送审过大模型就可能消耗了 AI 试用次数：以服务端为准刷新剩余次数（额度标签随之更新）
    if (llm.sentCount > 0) refreshAiAccessSoon()
    const aiGroupMoves: InboxGroupMove[] = []
    for (const g of leftoverGroups) {
      const catId = llm.assignments.get(`g:${g.id}`)
      const name = targetName(catId)
      if (catId && name) aiGroupMoves.push({ group: g, categoryId: catId, categoryName: name, ai: true })
    }
    groupMoves.push(...aiGroupMoves)
    addFollowers(aiGroupMoves)
    const aiFollowerIds = [...followTarget.keys()].filter((id) => !ruleFollowerIds.has(id))
    const aiFollowerSet = new Set(aiFollowerIds)

    const byCat = new Map<string, Bookmark[]>()
    for (const b of leftoverBookmarks) {
      if (aiFollowerSet.has(b.id)) continue
      const catId = llm.assignments.get(`b:${b.id}`)
      if (catId && targetName(catId)) byCat.set(catId, [...(byCat.get(catId) || []), b])
    }
    let idx = 1
    for (const [catId, bms] of byCat) {
      const name = targetName(catId)!
      aiClusters.push({
        id: `cluster_ai_${idx++}`,
        name,
        suggestedCategoryId: catId,
        suggestedCategoryName: name,
        bookmarks: bms,
      })
    }
    aiClusters.push(...followerClusters(aiFollowerIds, 'cluster_ai_follow_'))
  }

  // 本预案覆盖不到的剩余项（口径对齐侧栏计数：顶层书签 + 笔记组）
  const plannedIds = new Set<string>([
    ...localClusters.flatMap((c) => c.bookmarks.map((b) => b.id)),
    ...aiClusters.flatMap((c) => c.bookmarks.map((b) => b.id)),
    ...relations.map((r) => r.childId),
  ])
  const plannedGroupIds = new Set(groupMoves.map((m) => m.group.id))
  const leftB = data.bookmarks.filter((b) => isUncategorized(b) && !plannedIds.has(b.id)).length
  const leftG = groups.filter((g) => isUncategorizedGroup(g) && !plannedGroupIds.has(g.id)).length

  return {
    localClusters,
    aiClusters,
    relations,
    groupMoves,
    aiSentCount,
    aiError,
    unsent: unsentIds.filter((id) => (id.startsWith('b:') ? !plannedIds.has(id.slice(2)) : !plannedGroupIds.has(id.slice(2)))).length,
    left: { bookmarks: leftB, groups: leftG, total: leftB + leftG },
  }
}

/** 预案中待移动的项数（书签 + 笔记组，不含子页嵌套） */
export function inboxPlanMoveCount(plan: InboxPlan): number {
  return [...plan.localClusters, ...plan.aiClusters].reduce((n, c) => n + c.bookmarks.length, 0) + plan.groupMoves.length
}
