/**
 * sendSummary.ts — 发送前透明摘要（纯函数，零网络）
 * 职责：在请求发往模型前，如实汇总「本次发送给 AI 的数据」：注入的分类/标签条数、
 * 工作台/多选切片条数与截断情况、关联卡片数、全库检索注入量、历史上下文轮数与字符规模。
 * 供 ChatStream 用户气泡下的可展开摘要条展示（放心 / 隐私透明）。
 *
 * 「披露的即所发」：历史裁剪复用 mimoStream.selectHistorySlice，系统提示词按
 * buildUlinkSystemPrompt 真实组装口径统计，避免摘要与实际请求脱节。
 * 2026-11-07 修正：补上历史实现漏统计的 tools schema、媒体块、按关键词触发的
 * 隐式情境注入（未打标/回收站书签）、心智模型画像，以及分类/标签截断后的真实条数。
 */
import type { Category, CustomAttribute } from '../../types.js'
import { buildUlinkSystemPrompt, fitSystemPromptBudget, MAX_CATEGORY_NAMES, MAX_ATTR_NAMES, type DynamicContextSlice } from './mimoPrompt.js'
import { selectHistorySlice, type MiMoChatMessage } from './mimoStream.js'
import { ULINK_AGENT_TOOLS } from './tools.js'

export interface AiSendSummary {
  /** 注入系统提示词的分类条数（含虚拟项，供展示原始规模） */
  categoriesCount: number
  /** 注入系统提示词的标签属性条数 */
  attributesCount: number
  /** 分类名实际注入条数（截断后） */
  categoriesInjected: number
  /** 标签名实际注入条数（截断后） */
  attributesInjected: number
  /** 聚焦工作台切片：shown = 实际注入条数，total = 组内有效书签总数（shown < total 即被截断） */
  focusedGroup?: { name: string; shown: number; total: number }
  /** 多选书签切片：shown = 实际注入条数，total = 勾选总数 */
  selected?: { shown: number; total: number }
  /** 用户拖入关联卡片/笔记条数 */
  attachedCardsCount: number
  /** 全库知识检索注入字符数（0 = 未注入） */
  vaultKnowledgeChars: number
  /** 个人记忆实际注入条数（0 = 未注入） */
  profileEntries: number
  /** 是否注入隐式心智模型画像 */
  hasMentalModel?: boolean
  /** 心智模型画像注入字符数 */
  mentalModelChars: number
  /** 是否注入用户习惯（AI 学习我的习惯） */
  hasHabits?: boolean
  /** 用户习惯注入字符数 */
  habitChars?: number
  /** 按提问关键词触发的未打标书签注入条数（0 = 未注入） */
  untaggedInjected: number
  /** 按提问关键词触发的回收站书签注入条数（0 = 未注入） */
  trashedInjected: number
  /** 每轮必发的工具定义 schema 字符数（历史实现漏统计） */
  toolsSchemaChars: number
  /** 本轮媒体块个数（图片 / 音视频，历史实现漏统计） */
  mediaPartsCount: number
  /** 本轮媒体载荷序列化字符数（可选，兼容旧快照 fixture） */
  mediaChars?: number
  /** 为压进系统提示词 4000 字上限而裁掉 / 截短的段落（未裁剪为 undefined） */
  trimmedSections?: string[]
  /** 历史上下文实际注入条数（经最近轮次 + 字符预算裁剪后） */
  historyTurnsIncluded: number
  /** 本轮用户提问（含附件展开）字符数 */
  userPromptChars: number
  /** 系统提示词字符数 */
  systemPromptChars: number
  /** 估算发送总字符数（系统提示 + 本轮提问 + 历史切片 + 检索 + tools + 媒体） */
  estimatedTotalChars: number
}

export interface AiSendSummaryInput {
  categories: Category[]
  customAttributes: CustomAttribute[]
  contextSlice: DynamicContextSlice
  /** 聚焦工作台内有效书签总数（截断前）；缺省按注入条数视为未截断 */
  focusedGroupTotal?: number
  /** 多选书签总数（截断前）；缺省按注入条数视为未截断 */
  selectedTotal?: number
  /** 未裁剪的历史消息 */
  history: MiMoChatMessage[]
  /** 本轮实际发送的用户消息（含附件展开） */
  userPrompt: string
  /** 注入系统提示词的个人记忆小节（aiProfile.buildProfilePrompt 产物，与请求同源） */
  profilePrompt?: string
  /** 本轮媒体块个数（图片 / 音视频） */
  mediaPartsCount?: number
  /** 本轮媒体载荷序列化字符数；缺省 0（纯文本轮） */
  mediaChars?: number
}

/** 汇总本次发送给 AI 的数据摘要（与实际请求同口径组装） */
export function buildSendSummary(input: AiSendSummaryInput): AiSendSummary {
  // 与请求同口径先压预算：披露的是「真正发出去的」情境，而不是裁剪前的
  const fitted = fitSystemPromptBudget({
    categories: input.categories,
    customAttributes: input.customAttributes,
    contextSlice: input.contextSlice || {},
    profilePrompt: input.profilePrompt,
  })
  const slice = fitted.contextSlice
  const profilePrompt = fitted.profilePrompt
  const systemPrompt = buildUlinkSystemPrompt({
    categories: input.categories,
    customAttributes: input.customAttributes,
    contextSlice: slice,
    profilePrompt,
  })
  const historySlice = selectHistorySlice(input.history || [])
  // mimoStream 已修过同类问题：content 可能是多模态数组，.length 只数元素个数
  // （4 张 data URL 实为约 25 万字符），摘要与预算都会严重偏低。
  const contentChars = (c: MiMoChatMessage['content']): number =>
    typeof c === 'string' ? c.length : c == null ? 0 : JSON.stringify(c).length
  const historyChars = historySlice.reduce((n, m) => n + contentChars(m.content), 0)
  const vaultKnowledgeChars = slice.retrievedVaultKnowledge?.length || 0
  const userPromptChars = (input.userPrompt || '').length
  const systemPromptChars = systemPrompt.length
  const toolsSchemaChars = JSON.stringify(ULINK_AGENT_TOOLS).length
  const mediaPartsCount = input.mediaPartsCount || 0
  // 纯文本轮（无媒体块）必须为 0：调用方对空数组做 JSON.stringify 会得到 '[]' 的
  // 4 个字符，凭空虚报载荷，违背「披露的即所发」。
  const mediaChars = mediaPartsCount > 0 && Number.isFinite(input.mediaChars)
    ? Math.max(0, Number(input.mediaChars))
    : 0
  // 媒体块体积无法在此纯函数里准确估算（data URL / base64 由调用方生成），
  // 只计字符占位：避免摘要对外宣称「披露的即所发」却漏掉整块多模态载荷。
  const mentalModelChars = slice.mentalModelPrompt?.length || 0

  const categoriesCount = input.categories.filter(
    (c) => c.id !== 'all' && c.id !== 'uncategorized',
  ).length
  const attributesCount = input.customAttributes.length
  const categoriesInjected = Math.min(categoriesCount, MAX_CATEGORY_NAMES)
  const attributesInjected = Math.min(attributesCount, MAX_ATTR_NAMES)

  return {
    categoriesCount,
    attributesCount,
    categoriesInjected,
    attributesInjected,
    focusedGroup: slice.focusedGroupName
      ? {
          name: slice.focusedGroupName,
          shown: slice.focusedGroupBookmarks?.length || 0,
          total: input.focusedGroupTotal ?? slice.focusedGroupBookmarks?.length ?? 0,
        }
      : undefined,
    selected: slice.selectedBookmarks?.length
      ? {
          shown: slice.selectedBookmarks.length,
          total: input.selectedTotal ?? slice.selectedBookmarks.length,
        }
      : undefined,
    attachedCardsCount: slice.attachedCards?.length || 0,
    vaultKnowledgeChars,
    // 如实统计实际注入的个人记忆条数（与请求同源的 profilePrompt 逐行计数）
    profileEntries: (profilePrompt || '').split('\n').filter((l) => l.startsWith('- ')).length,
    hasMentalModel: !!slice.mentalModelPrompt,
    mentalModelChars,
    hasHabits: !!slice.habitPrompt,
    habitChars: slice.habitPrompt?.length || 0,
    untaggedInjected: slice.untaggedBookmarks?.length || 0,
    trashedInjected: slice.trashedBookmarks?.length || 0,
    toolsSchemaChars,
    mediaPartsCount,
    mediaChars,
    trimmedSections: fitted.trimmed.length ? fitted.trimmed : undefined,
    historyTurnsIncluded: historySlice.length,
    userPromptChars,
    systemPromptChars,
    // 「披露的即所发」：媒体载荷过去只展示了个数、没进总量，带图/音视频的轮次
    // 对外披露的总字符数会比真实请求小数十万字符。
    estimatedTotalChars:
      systemPromptChars + userPromptChars + historyChars + vaultKnowledgeChars + toolsSchemaChars + mediaChars,
  }
}

/** 摘要渲染用的翻译函数签名（与 i18n 的 t 同构） */
export type SummaryTranslate = (key: string, params?: Record<string, string | number>) => string

/**
 * 发送摘要展示行（i18n 渲染，按实际注入字段动态拼装；截断情况如实标注）。
 * t 由调用方注入（组件内 useI18n().t），本模块保持不依赖 i18n 运行时。
 */
export function formatSendSummaryLines(summary: AiSendSummary, t: SummaryTranslate): string[] {
  const lines: string[] = []
  lines.push(t('ai.sendSummaryTaxonomy', { cats: summary.categoriesCount, attrs: summary.attributesCount }))
  // 分类/标签名单有注入上限：如实披露「实际注入 vs 库内总数」，避免大库下摘要失真
  if (typeof summary.categoriesInjected === 'number') {
    const truncated =
      summary.categoriesInjected < summary.categoriesCount ||
      summary.attributesInjected < summary.attributesCount
    lines.push(
      t('ai.sendSummaryTaxonomyInjected', {
        cats: summary.categoriesInjected,
        attrs: summary.attributesInjected,
      }) + (truncated ? t('ai.sendSummaryTruncated') : ''),
    )
  }
  // 按提问关键词触发的隐式情境注入：过去是静默外发，现在必须逐条披露
  if (summary.untaggedInjected > 0) {
    lines.push(t('ai.sendSummaryUntagged', { n: summary.untaggedInjected }))
  }
  if (summary.trashedInjected > 0) {
    lines.push(t('ai.sendSummaryTrashed', { n: summary.trashedInjected }))
  }
  if (summary.hasMentalModel) {
    lines.push(t('ai.sendSummaryMentalModel', { chars: summary.mentalModelChars }))
  }
  if (summary.hasHabits) {
    lines.push(t('ai.sendSummaryHabits', { chars: summary.habitChars ?? 0 }))
  }
  // 每轮必发的 tools schema 与媒体块：旧版 estimatedTotalChars 完全没算，这里补上
  if (typeof summary.toolsSchemaChars === 'number') {
    lines.push(
      t('ai.sendSummaryTools', { chars: summary.toolsSchemaChars, media: summary.mediaPartsCount || 0 }),
    )
  }
  if (summary.focusedGroup) {
    const trunc = summary.focusedGroup.shown < summary.focusedGroup.total ? t('ai.sendSummaryTruncated') : ''
    lines.push(
      t('ai.sendSummaryWorkspace', {
        name: summary.focusedGroup.name,
        shown: summary.focusedGroup.shown,
        total: summary.focusedGroup.total,
      }) + trunc,
    )
  }
  if (summary.selected) {
    const trunc = summary.selected.shown < summary.selected.total ? t('ai.sendSummaryTruncated') : ''
    lines.push(
      t('ai.sendSummarySelected', { shown: summary.selected.shown, total: summary.selected.total }) + trunc,
    )
  }
  lines.push(t('ai.sendSummaryCards', { n: summary.attachedCardsCount }))
  lines.push(
    summary.vaultKnowledgeChars > 0
      ? t('ai.sendSummaryRagOn', { chars: summary.vaultKnowledgeChars })
      : t('ai.sendSummaryRagOff'),
  )
  // 个人记忆注入条数（旧持久化摘要无此字段时如实缺省不显示）
  if (typeof summary.profileEntries === 'number') {
    lines.push(t('ai.sendSummaryMemory', { n: summary.profileEntries }))
  }
  lines.push(t('ai.sendSummaryHistory', { n: summary.historyTurnsIncluded }))
  lines.push(
    t('ai.sendSummaryChars', {
      prompt: summary.userPromptChars,
      system: summary.systemPromptChars,
      total: summary.estimatedTotalChars,
    }),
  )
  return lines
}
