/**
 * inboxLlmClassify.ts — 收件箱清零的大模型兜底归类
 * 职责：本地规则（域名历史 / 词表 / 分类名命中）归不进现有分类的书签与笔记组，
 * 交给 MiMo 按「标题 + 域名」挑分类：优先用现有分类（确实合适才用），都不合适时可建议新分类
 * （最多 MAX_NEW_CATEGORIES 个，返回哨兵 id `newcat:<名称>`，确认应用时才真正建，见 inboxNewCategory.ts）；拿不准留空。
 * 隐私红线：只发标题与主机名（不发路径/参数/备注/密码）；私有地址（NAS、内网）只发标题；
 * 密文标题（私密空间）一律不发。任何失败 fail-open 返回空结果，由调用方如实报数。
 * 分批与计次：一次整理最多 LLM_CLASSIFY_MAX_BATCHES 批，都带同一个 turnId，服务端只扣一次 AI 次数。
 * 2026-12-26 前每批单独扣（且不带 turnId），导入几百条的新用户整理到一半就把 10 次试用用完。
 */

import type { Category } from '../../types.js'
import { isThreePartCipher } from '../../crypto.js'
import { askMiMoRaw, getMiMoConfig, type MiMoChatMessage } from './mimoClient.js'
import { isPrivateUrl } from './urlGuard.js'
import { MAX_NEW_CATEGORIES, MIN_NEW_CATEGORY_ITEMS, isNewCategoryId, newCategoryNameOf, sanitizeNewCategoryName, toNewCategoryId } from './inboxNewCategory.js'

/** 一次整理最多几批；与对话共用一次扣费的请求上限，见 cloudbase/_shared/turn-billing.ts */
export const LLM_CLASSIFY_MAX_BATCHES = 6
/** 首批定下新分类后，其余各批并行的路数 */
const CONCURRENCY = 3
/** 单批最多送审条数：控制 token 与响应时长 */
export const LLM_CLASSIFY_MAX_ITEMS = 80
const TIMEOUT_MS = 30000
/** 条目部分的字符预算（分类名另算，单条消息总长留在 4000 以内） */
export const LLM_CLASSIFY_ITEMS_CHAR_BUDGET = 2800
const MAX_TITLE_LEN = 80

export interface LlmClassifyItem {
  id: string
  title: string
  url?: string
}

export interface LlmClassifyResult {
  /** 条目 id → 建议分类 id（现有分类 id，或新分类哨兵 id `newcat:<名称>`） */
  assignments: Map<string, string>
  /** 实际送审条数（排除密文/空标题等不可外发项后） */
  sentCount: number
  /** 可外发但这次没看成的条目 id：超出一次整理的上限，或所在那批请求失败 */
  unsentIds?: string[]
  /** 失败原因（未启用 / 网络 / 额度等）；成功为空 */
  error?: string
}

function hostOf(url?: string): string {
  if (!url || isPrivateUrl(url)) return ''
  try {
    return new URL(url.trim()).hostname.replace(/^www\./i, '').toLowerCase()
  } catch {
    return ''
  }
}

/** 可外发的条目描述：密文/全空返回 null（不送审） */
export function describeForLlm(item: LlmClassifyItem): string | null {
  const title = item.title && !isThreePartCipher(item.title) ? item.title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LEN) : ''
  const host = item.url && !isThreePartCipher(item.url) ? hostOf(item.url) : ''
  if (!title && !host) return null
  return host ? `${title || host} (${host})` : title
}

/** 解析模型回复：取首个合法 JSON 数组，元素形如 {"i":1,"c":"分类名"}，建议新分类时带 "n":1 */
export function parseLlmClassifyReply(text: string): Array<{ i: number; c: string; n?: boolean }> {
  const s = text || ''
  const tryParse = (raw: string): Array<{ i: number; c: string; n?: boolean }> | null => {
    try {
      const arr = JSON.parse(raw)
      if (!Array.isArray(arr)) return null
      return arr
        .filter((x) => x && typeof x === 'object' && Number.isInteger(x.i) && typeof x.c === 'string')
        .map((x) => ({ i: x.i as number, c: (x.c as string).trim(), ...(x.n ? { n: true } : {}) }))
    } catch {
      return null
    }
  }
  // 逐个从 '[' 扫描括号配对（忽略 JSON 字符串内部括号），避免贪婪正则被前后的 [注释]/[1] 截坏
  for (let start = s.indexOf('['); start !== -1; start = s.indexOf('[', start + 1)) {
    let depth = 0
    let inStr = false
    let escaped = false
    for (let pos = start; pos < s.length; pos++) {
      const ch = s[pos]
      if (escaped) { escaped = false; continue }
      if (ch === '\\' && inStr) { escaped = true; continue }
      if (ch === '"') { inStr = !inStr; continue }
      if (inStr) continue
      if (ch === '[') depth++
      else if (ch === ']') {
        depth--
        if (depth === 0) {
          const parsed = tryParse(s.slice(start, pos + 1))
          if (parsed) return parsed
          break
        }
      }
    }
  }
  return []
}

/**
 * 组装送审消息（纯函数，供 token 审计与单测复用）：
 * 可外发条目 + 分类名映射 + system/user 两条消息。
 */
export function buildLlmClassifyMessages(
  items: LlmClassifyItem[],
  categories: Category[],
  zh = true,
  /** 前面批次已建议的新分类名：一并给出，让后面的批次沿用同一个名字 */
  proposedNames: string[] = [],
): { messages: MiMoChatMessage[]; sendable: Array<{ id: string; text: string }>; byName: Map<string, string> } {
  const sendable: Array<{ id: string; text: string }> = []
  // 字符预算：mimo-guard 单条消息 4000 字硬上限，80 条长标题（80 字 + 域名）可达 8000+ 字，
  // 整轮 413 后一条也归不了。按预算截断，没送到的留给下一次整理（sentCount 如实报数）。
  let used = 0
  for (const it of items) {
    if (sendable.length >= LLM_CLASSIFY_MAX_ITEMS) break
    const text = describeForLlm(it)
    if (!text) continue
    const line = text.length + String(sendable.length + 1).length + 3
    if (used + line > LLM_CLASSIFY_ITEMS_CHAR_BUDGET) break
    used += line
    sendable.push({ id: it.id, text })
  }
  const byName = new Map<string, string>()
  for (const c of categories) {
    const name = (c.name || '').trim()
    if (name && !isThreePartCipher(name)) byName.set(name.toLowerCase(), c.id)
  }
  const catNames = [
    ...categories.map((c) => (c.name || '').trim()).filter((n) => n && !isThreePartCipher(n)),
    ...proposedNames,
  ]
  // 旧版只许在现有分类里挑：账号只剩一两个宽泛分类时，模型被迫把邮箱、游戏、视频站全塞进去（2026-12-10 实测）
  const system = zh
    ? '你是书签归类助手。给你一组「现有分类」和若干编号书签（标题与域名），为每条书签选一个分类。' +
      '优先用现有分类（写分类名原文），但只在确实合适时才用，不要为了凑数把邮箱、游戏、视频站之类硬塞进宽泛的分类。' +
      `现有分类都不合适时，可以建议一个新分类：名称 2～6 个字、简短通用（如「AI」「邮箱」「学习」），同类书签用同一个新名，新分类总共不超过 ${MAX_NEW_CATEGORIES} 个，并标 "n":1。` +
      `每个新分类至少要装下 ${MIN_NEW_CATEGORY_ITEMS} 条书签；只有 1 条的，并进相近的大类（如视频、音乐并成「影音」），实在并不了就填空字符串。` +
      '拿不准就填空字符串。只输出 JSON 数组，形如 [{"i":1,"c":"现有分类名"},{"i":2,"c":"新分类名","n":1}]，不要任何解释。'
    : 'You sort bookmarks. Given the existing categories and numbered bookmarks (title and domain), pick a category for each. ' +
      'Prefer existing categories (use the name verbatim), but only when they truly fit; do not force mail, games or video sites into a broad category. ' +
      `If none fits, you may suggest a new category: a short, general name of 1-3 words (e.g. "AI", "Mail", "Learning"), reuse the same new name for similar bookmarks, at most ${MAX_NEW_CATEGORIES} new categories in total, and mark it with "n":1. ` +
      `Each new category must hold at least ${MIN_NEW_CATEGORY_ITEMS} bookmarks; merge a lone bookmark into a broader new category (e.g. video and music into "Media"), or use an empty string. ` +
      'Use an empty string when unsure. Output only a JSON array like [{"i":1,"c":"Existing"},{"i":2,"c":"New one","n":1}], no explanation.'
  const user =
    (zh ? '现有分类：' : 'Categories: ') + JSON.stringify(catNames) + '\n' +
    (zh ? '书签：\n' : 'Bookmarks:\n') +
    sendable.map((s, idx) => `${idx + 1}. ${s.text}`).join('\n')
  return {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    sendable,
    byName,
  }
}

/**
 * 把模型回复映射成 条目 id → 分类 id（纯函数，供单测复用）：
 * 现有分类名 → 现有 id；其余名字一律按「建议新分类」处理（模型常漏标 n），清洗后为空的放弃。
 * 新分类按名称去重后筛选：少于 MIN_NEW_CATEGORY_ITEMS 条的不建（单条的留在未分类）；
 * 超过 MAX_NEW_CATEGORIES 个时按条数多的优先（同条数按首次出现），没选上的留在未分类如实报数。
 * 2026-12-10 上线后实测：先到先得的名额被「视频」「音乐」各 1 条占掉，邮箱、游戏各 3 条反而没建成。
 */
export function mapLlmClassifyReply(
  reply: string,
  sendable: Array<{ id: string; text: string }>,
  byName: Map<string, string>,
): Map<string, string> {
  return mapLlmClassifyReplies([{ reply, sendable }], byName)
}

/** 多批回复合在一起映射：新分类的条数门槛与个数上限按整次整理算，不是每批各算各的 */
export function mapLlmClassifyReplies(
  batches: Array<{ reply: string; sendable: Array<{ id: string; text: string }> }>,
  byName: Map<string, string>,
): Map<string, string> {
  const assignments = new Map<string, string>()
  // 新分类：小写名 → { 展示名, 首次出现序号, 条目 id 列表 }
  const proposals = new Map<string, { name: string; first: number; ids: string[] }>()
  let seq = 0
  const rows = batches.flatMap(({ reply, sendable }) => parseLlmClassifyReply(reply).map((r) => ({ c: r.c, target: sendable[r.i - 1] })))
  for (const { c, target } of rows) {
    if (!target || !c) continue
    const existing = byName.get(c.toLowerCase())
    if (existing) {
      assignments.set(target.id, existing)
      continue
    }
    const name = sanitizeNewCategoryName(c)
    if (!name) continue
    const key = name.toLowerCase()
    const reuse = byName.get(key)
    if (reuse) {
      assignments.set(target.id, reuse)
      continue
    }
    const p = proposals.get(key) || { name, first: seq++, ids: [] }
    if (!p.ids.includes(target.id)) p.ids.push(target.id)
    proposals.set(key, p)
  }
  const kept = [...proposals.values()]
    .filter((p) => p.ids.length >= MIN_NEW_CATEGORY_ITEMS)
    .sort((x, y) => y.ids.length - x.ids.length || x.first - y.first)
    .slice(0, MAX_NEW_CATEGORIES)
  for (const p of kept) {
    for (const id of p.ids) if (!assignments.has(id)) assignments.set(id, toNewCategoryId(p.name))
  }
  return assignments
}

export async function classifyWithLlm(
  items: LlmClassifyItem[],
  categories: Category[],
  opts?: { signal?: AbortSignal; isZh?: boolean; turnId?: string; onProgress?: (done: number, total: number) => void },
): Promise<LlmClassifyResult> {
  const assignments = new Map<string, string>()
  // 没有任何现有分类也照样送审：此时只能靠「建议新分类」把书签归拢
  if (!items.length) return { assignments, sentCount: 0 }
  if (!getMiMoConfig().enabled) return { assignments, sentCount: 0, error: 'disabled' }

  const zh = opts?.isZh !== false
  const batches: LlmClassifyItem[][] = []
  let rest = items.filter((it) => describeForLlm(it))
  while (rest.length && batches.length < LLM_CLASSIFY_MAX_BATCHES) {
    const { sendable } = buildLlmClassifyMessages(rest, categories, zh)
    if (!sendable.length) break
    batches.push(rest.slice(0, sendable.length))
    rest = rest.slice(sendable.length)
  }
  if (!batches.length) return { assignments, sentCount: 0 }

  // 由对话里的大模型发起时沿用那次提问的标识，整句话只扣一次
  const turnId = opts?.turnId || 'inbox-' + crypto.randomUUID()
  const planned = batches.reduce((n, b) => n + b.length, 0)
  const replies: Array<{ reply: string; sendable: Array<{ id: string; text: string }> }> = []
  const failedIds: string[] = []
  let byName = new Map<string, string>()
  let proposed: string[] = []
  let done = 0

  const runBatch = async (batch: LlmClassifyItem[]): Promise<string> => {
    const built = buildLlmClassifyMessages(batch, categories, zh, proposed)
    byName = built.byName
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    opts?.signal?.addEventListener('abort', onAbort)
    const timer = setTimeout(onAbort, TIMEOUT_MS)
    try {
      // 只输出 JSON 的归类任务不需要思考：关掉省一半输出与首包时间
      const reply = await askMiMoRaw(built.messages, { signal: controller.signal, temperature: 0.1, thinking: false, turnId })
      replies.push({ reply, sendable: built.sendable })
      done += batch.length
      if (batches.length > 1) opts?.onProgress?.(done, planned)
      return ''
    } catch (e) {
      failedIds.push(...batch.map((it) => it.id))
      return (e instanceof Error ? e.message : String(e)) || 'failed'
    } finally {
      clearTimeout(timer)
      opts?.signal?.removeEventListener('abort', onAbort)
    }
  }

  if (batches.length > 1) opts?.onProgress?.(0, planned)
  // 首批单独跑：失败（未登录 / 次数用完 / 断网）就不再继续；成功则把它建议的新分类交给后面的批次沿用
  const error = await runBatch(batches[0]!)
  if (error) return { assignments, sentCount: batches[0]!.length, error }
  proposed = [...new Set([...mapLlmClassifyReplies(replies, byName).values()].filter(isNewCategoryId).map((id) => newCategoryNameOf(id)))]

  const queue = batches.slice(1)
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length && !opts?.signal?.aborted) await runBatch(queue.shift()!)
  }))
  // 后面某批失败不影响已看完的：那批留给下一次整理
  return {
    assignments: mapLlmClassifyReplies(replies, byName),
    sentCount: done,
    unsentIds: [...failedIds, ...queue.flat().map((it) => it.id), ...rest.map((it) => it.id)],
  }
}
