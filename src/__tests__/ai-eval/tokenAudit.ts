/**
 * tokenAudit.ts — AI 三条主链路的上下文与 Token 审计（纯函数，零网络）
 *
 * 用法：`npm run test:ai-audit` 打印分段表；默认 `npm run test` 里 tokenAudit.test.ts
 * 只做预算断言（防瘦身成果回退）。
 *
 * 统计口径：
 * - 组装全部走生产函数（buildUlinkSystemPrompt / vaultRAG / buildChatHabitPrompt /
 *   buildProfilePrompt / formatMentalModelPrompt / ULINK_AGENT_TOOLS / buildIntakePrompt），
 *   与真实请求同源；分段 = 把某一段置空后系统提示词缩短的字符数。
 * - token 为估算：estimateTokens 按 MiMo v2.6-flash 实测 prompt_tokens 标定
 *   （CJK ≈ 0.76 token/字，其余 ≈ 0.36 token/字符，6 段实测最小二乘，标定记录见 docs/AI_TOKEN_AUDIT.md）。
 */
import type { Bookmark, Category, CustomAttribute, SiblingGroup } from '../../types.js'
import { buildUlinkSystemPrompt, type DynamicContextSlice } from '../../lib/ai/mimoPrompt.js'
import { ULINK_AGENT_TOOLS } from '../../lib/ai/tools.js'
import { selectHistorySlice, type MiMoChatMessage } from '../../lib/ai/mimoStream.js'
import { VaultKnowledgeEngine } from '../../lib/ai/localRAG.js'
import { buildChatHabitPrompt } from '../../lib/ai/habitProfile.js'
import { buildProfilePrompt, addManualEntry, clearProfile } from '../../lib/ai/aiProfile.js'
import { buildUserMentalModel, formatMentalModelPrompt } from '../../lib/ai/mentalModel.js'
import { buildIntakePrompt, buildIntakeChoiceClauses } from '../../../functions/api/extract-metadata.js'
import { buildLlmClassifyMessages } from '../../lib/ai/inboxLlmClassify.js'

/** CJK（含全角标点）字符 */
const CJK_RE = /[　-〿㐀-鿿＀-￯]/g

/** token 估算（按 MiMo 实测标定，误差 ±10% 以内，见文档标定表） */
export function estimateTokens(text: string): number {
  const s = String(text ?? '')
  const cjk = (s.match(CJK_RE) || []).length
  return Math.round(cjk * 0.76 + (s.length - cjk) * 0.36)
}

// ── 典型用户书签库样本（中度用户：16 分类 / 8 标签 / 120 书签 / 6 笔记组）──

const CAT_NAMES = [
  '开发工具', '设计资源', 'AI 工具', '效率办公', '学习课程', '影音娱乐', '新闻资讯', '购物比价',
  '生活服务', '金融理财', '摄影图库', '开源项目', '技术博客', '求职招聘', '旅行出行', '游戏',
]
const ATTR_NAMES = ['开源', '免费', '国内直连', '需登录', '常用', '付费', '中文', '移动端']
const SITES: Array<[string, string, number]> = [
  ['GitHub', 'https://github.com', 0], ['Stack Overflow', 'https://stackoverflow.com', 0],
  ['MDN Web Docs', 'https://developer.mozilla.org', 0], ['Vercel', 'https://vercel.com', 0],
  ['Figma', 'https://www.figma.com', 1], ['Dribbble', 'https://dribbble.com', 1],
  ['Iconfont 阿里巴巴矢量图标库', 'https://www.iconfont.cn', 1], ['ChatGPT', 'https://chatgpt.com', 2],
  ['Kimi', 'https://kimi.moonshot.cn', 2], ['通义千问', 'https://tongyi.aliyun.com', 2],
  ['Notion', 'https://www.notion.so', 3], ['飞书文档', 'https://www.feishu.cn', 3],
  ['Obsidian', 'https://obsidian.md', 3], ['Coursera', 'https://www.coursera.org', 4],
  ['中国大学 MOOC', 'https://www.icourse163.org', 4], ['哔哩哔哩', 'https://www.bilibili.com', 5],
  ['网易云音乐', 'https://music.163.com', 5], ['少数派', 'https://sspai.com', 6],
  ['36氪', 'https://36kr.com', 6], ['什么值得买', 'https://www.smzdm.com', 7],
  ['美团', 'https://www.meituan.com', 8], ['天天基金', 'https://fund.eastmoney.com', 9],
  ['Unsplash', 'https://unsplash.com', 10], ['VS Code', 'https://code.visualstudio.com', 11],
  ['阮一峰的网络日志', 'https://www.ruanyifeng.com/blog', 12], ['Boss 直聘', 'https://www.zhipin.com', 13],
  ['携程旅行', 'https://www.ctrip.com', 14], ['Steam', 'https://store.steampowered.com', 15],
]

export interface AuditLibrary {
  categories: Category[]
  attributes: CustomAttribute[]
  bookmarks: Bookmark[]
  groups: SiblingGroup[]
}

export function buildAuditLibrary(): AuditLibrary {
  const categories: Category[] = CAT_NAMES.map((name, i) => ({
    id: `c${(1732000000000 + i).toString(36)}a8k2p${i}`, name, icon: '', color: '', order: i,
  }))
  const attributes: CustomAttribute[] = ATTR_NAMES.map((name, i) => ({
    id: `a${(1732000000000 + i).toString(36)}q3m9x${i}`, name, type: 'boolean',
  }))
  const now = 1764000000000
  const bookmarks: Bookmark[] = []
  for (let i = 0; i < 120; i++) {
    const [title, url, ci] = SITES[i % SITES.length]
    const suffix = i < SITES.length ? '' : ` ${Math.floor(i / SITES.length) + 1}`
    bookmarks.push({
      id: `b${(now + i).toString(36)}r${i}`,
      title: title + suffix,
      url: i < SITES.length ? url : `${url}/page/${i}`,
      icon: '', username: '', password: '', notes: i % 3 === 0 ? `${title} 平时常用，适合查资料和找灵感` : '',
      categoryId: categories[ci].id, parentId: null, order: i, useCount: i % 7,
      attributes: i % 4 === 0 ? { [attributes[i % 8].id]: true } : {},
      isExpanded: false, createdAt: now - i * 86400000, updatedAt: now - i * 3600000,
    } as unknown as Bookmark)
  }
  const groups: SiblingGroup[] = Array.from({ length: 6 }, (_, g) => ({
    id: `g${g}`, name: ['前端学习', '设计灵感', '副业计划', '旅行攻略', '理财笔记', 'AI 提示词'][g],
    categoryId: categories[g].id, icon: '', order: g, isExpanded: false, attributes: {},
    bookmarkIds: bookmarks.slice(g * 5, g * 5 + 5).map((b) => b.id),
    notes: '<ul><li>先过一遍官方文档</li><li>每周整理一次收藏</li><li>记下踩过的坑和解决办法</li></ul>',
    updatedAt: now, useCount: 1, isPublic: false,
  } as unknown as SiblingGroup))
  return { categories, attributes, bookmarks, groups }
}

/** 一条两轮历史（含一次工具链），模拟用户聊了几句后的常见状态 */
export function buildAuditHistory(): MiMoChatMessage[] {
  return [
    { role: 'user', content: '帮我看看我的书签库有哪些问题' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'audit_vault', arguments: '{"reason":"用户想体检"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: '[工具结果状态 proposed] 待确认：仅生成了行动卡片。\n体检完成：健康分 82，重复 6 条，死链 3 条，未分类 14 条。' },
    { role: 'assistant', content: '体检做完了：健康分 82。主要问题是 6 条重复、3 条死链、14 条未分类。您想先处理哪一项？\n<!-- suggestions: ["先合并重复","先修死链","整理未分类"] -->' },
  ]
}

export interface Segment { name: string; chars: number; tokens: number }
export interface ChainAudit {
  chain: string
  segments: Segment[]
  totalChars: number
  totalTokens: number
  /** 一次用户提问触发的 LLM 请求数（= 扣费次数） */
  requests: number
  /** 首字前必经的串行 LLM 请求数 */
  serialBeforeFirstToken: number
}

function seg(name: string, text: string | number): Segment {
  if (typeof text === 'number') return { name, chars: text, tokens: text }
  return { name, chars: text.length, tokens: estimateTokens(text) }
}

/** 对话链路情境构造（与 useAiChatSubmit 同口径：RAG 2200 / 心智 260 / 习惯 / 记忆 550） */
export function buildChatContext(lib: AuditLibrary, query: string, isZh = true) {
  const rag = new VaultKnowledgeEngine()
  rag.buildIndex(lib.bookmarks, lib.groups, lib.categories, lib.attributes)
  const chunks = rag.queryRelevantContext(query)
  const retrievedVaultKnowledge = chunks.length ? rag.formatChunksForPrompt(chunks, 2200) : undefined
  const mentalModelPrompt = formatMentalModelPrompt(
    buildUserMentalModel({ bookmarks: lib.bookmarks, groups: lib.groups, categories: lib.categories, customAttributes: lib.attributes }),
    260, isZh,
  ) || undefined
  const habitPrompt = buildChatHabitPrompt({ bookmarks: lib.bookmarks, groups: lib.groups, categories: lib.categories, isZh }) || undefined
  clearProfile()
  addManualEntry('推荐工具时优先国内能直接访问的')
  addManualEntry('备注写短一点，一句话就行')
  addManualEntry('我是前端开发，常用 Vue 和 TypeScript')
  const profilePrompt = buildProfilePrompt(550, isZh)
  const contextSlice: DynamicContextSlice = { retrievedVaultKnowledge, mentalModelPrompt, habitPrompt }
  return { contextSlice, profilePrompt, ragChunks: chunks.length }
}

/** AI 助手对话：一次「推荐类」提问的完整请求构成 */
export function auditChat(lib: AuditLibrary, query: string, opts?: { isZh?: boolean; ragOverride?: number }): ChainAudit {
  const isZh = opts?.isZh !== false
  const { contextSlice, profilePrompt, ragChunks } = buildChatContext(lib, query, isZh)
  const full = buildUlinkSystemPrompt({ categories: lib.categories, customAttributes: lib.attributes, isZh, contextSlice, profilePrompt })
  const without = (patch: Partial<DynamicContextSlice>, noProfile = false) =>
    buildUlinkSystemPrompt({ categories: lib.categories, customAttributes: lib.attributes, isZh, contextSlice: { ...contextSlice, ...patch }, profilePrompt: noProfile ? undefined : profilePrompt })
  const ragPart = full.length - without({ retrievedVaultKnowledge: undefined }).length
  const mmPart = full.length - without({ mentalModelPrompt: undefined }).length
  const habitPart = full.length - without({ habitPrompt: undefined }).length
  const profilePart = full.length - without({}, true).length
  const bare = buildUlinkSystemPrompt({ categories: [], customAttributes: [], isZh, contextSlice: {}, profilePrompt: undefined })
  const libPart = buildUlinkSystemPrompt({ categories: lib.categories, customAttributes: lib.attributes, isZh, contextSlice: {}, profilePrompt: undefined }).length - bare.length

  const ratio = estimateTokens(full) / Math.max(1, full.length)
  const tokOf = (chars: number) => Math.round(chars * ratio)
  const toolsJson = JSON.stringify(ULINK_AGENT_TOOLS)
  const history = selectHistorySlice(buildAuditHistory())
  const historyText = history.map((m) => (typeof m.content === 'string' ? m.content : '') + (m.tool_calls ? JSON.stringify(m.tool_calls) : '')).join('\n')

  const segments: Segment[] = [
    { name: '系统规则（固定文案）', chars: bare.length, tokens: estimateTokens(bare) },
    { name: '分类 / 标签名', chars: libPart, tokens: tokOf(libPart) },
    { name: `RAG 召回（${ragChunks} 条）`, chars: ragPart, tokens: tokOf(ragPart) },
    { name: '心智模型画像', chars: mmPart, tokens: tokOf(mmPart) },
    { name: '个性化习惯', chars: habitPart, tokens: tokOf(habitPart) },
    { name: '自定义偏好（userRules）', chars: profilePart, tokens: tokOf(profilePart) },
    seg('工具定义 schema', toolsJson),
    seg(`历史（${history.length} 条）`, historyText),
    seg('本轮提问', query),
  ]
  const totalChars = segments.reduce((n, s) => n + s.chars, 0)
  const totalTokens = segments.reduce((n, s) => n + s.tokens, 0)
  return { chain: 'AI 助手对话', segments, totalChars, totalTokens, requests: 0, serialBeforeFirstToken: 0 }
}

/** 预填请求的输入（与 extract-metadata 同口径：buildIntakeChoiceClauses 的编号清单） */
export function intakeInputs(lib: AuditLibrary) {
  const url = 'https://www.iconfont.cn/collections/index'
  const title = 'iconfont-阿里巴巴矢量图标库'
  const description = 'iconfont-国内功能很强大且图标内容很丰富的矢量图标库，提供矢量图标下载、在线存储、格式转换等功能。阿里巴巴体验团队倾力打造，设计和前端开发的便捷工具'
  const { attrClause, catClause } = buildIntakeChoiceClauses(lib.categories, lib.attributes)
  const styleSamples = ['平时常用，适合查资料', '找免费图标', '看技术文章']
  const habits = { userRules: ['备注写短一点，一句话就行'], titleExamples: [{ ai: 'iconfont-阿里巴巴矢量图标库', user: 'iconfont' }], titleRule: 'shorter' as const, categoryHints: [{ site: 'figma.com', category: '设计资源' }] }
  return { url, title, description, attrClause, catClause, styleSamples, habits }
}

export function auditIntakePrompt(lib: AuditLibrary): string {
  return buildIntakePrompt(intakeInputs(lib))
}

/** 新建书签智能预填：ai-api extract 的大模型请求构成 */
export function auditIntake(lib: AuditLibrary): ChainAudit {
  const { url, title, description, attrClause, catClause, styleSamples, habits } = intakeInputs(lib)
  const full = buildIntakePrompt({ url, title, description, attrClause, catClause, styleSamples, habits })
  const noLib = buildIntakePrompt({ url, title, description, attrClause: '', catClause: '', styleSamples, habits })
  const noHabit = buildIntakePrompt({ url, title, description, attrClause, catClause, styleSamples: [], habits: undefined })
  const bare = buildIntakePrompt({ url: '', attrClause: '', catClause: '' })
  const ratio = estimateTokens(full) / full.length
  const tok = (c: number) => Math.round(c * ratio)
  const page = `${url}${title}${description}`.length
  const libChars = full.length - noLib.length
  const habitChars = full.length - noHabit.length
  const segments: Segment[] = [
    { name: '系统规则（固定文案）', chars: bare.length, tokens: estimateTokens(bare) },
    { name: '分类 / 标签（编号清单）', chars: libChars, tokens: tok(libChars) },
    { name: '个性化习惯 + userRules', chars: habitChars, tokens: tok(habitChars) },
    { name: '网页标题 / 描述 / 网址', chars: page, tokens: tok(page) },
  ]
  return {
    chain: '智能预填（ai-api extract）', segments,
    totalChars: segments.reduce((n, s) => n + s.chars, 0),
    totalTokens: segments.reduce((n, s) => n + s.tokens, 0),
    requests: 1, serialBeforeFirstToken: 1,
  }
}

/** 整理未分类：大模型兜底归类请求构成（规则归不进的 N 条） */
export function auditInbox(lib: AuditLibrary, n = 40): ChainAudit {
  const items = lib.bookmarks.slice(0, n).map((b) => ({ id: b.id, title: b.title, url: b.url }))
  const { messages } = buildLlmClassifyMessages(items, lib.categories, true)
  const sys = String(messages[0].content)
  const user = String(messages[1].content)
  const catLine = user.split('\n')[0]
  const segments: Segment[] = [
    seg('系统规则', sys),
    seg('分类名', catLine),
    seg(`待归类条目（${n} 条）`, user.slice(catLine.length)),
  ]
  return {
    chain: `整理未分类（LLM 兜底 ${n} 条）`, segments,
    totalChars: segments.reduce((x, s) => x + s.chars, 0),
    totalTokens: segments.reduce((x, s) => x + s.tokens, 0),
    requests: 1, serialBeforeFirstToken: 1,
  }
}

export function formatAudit(a: ChainAudit): string {
  const lines = [`\n■ ${a.chain}：共 ${a.totalChars} 字符 ≈ ${a.totalTokens} tokens`]
  for (const s of a.segments) {
    const pct = a.totalTokens ? ((s.tokens / a.totalTokens) * 100).toFixed(1) : '0'
    lines.push(`  ${s.name.padEnd(24, '　')} ${String(s.chars).padStart(6)} 字符  ${String(s.tokens).padStart(5)} tok  ${pct.padStart(5)}%`)
  }
  return lines.join('\n')
}
