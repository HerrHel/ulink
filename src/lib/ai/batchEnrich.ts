/**
 * batchEnrich.ts — 批量补齐书签备注与标签（一句「补齐备注和标签」）
 * 只计算、不落盘：结果进草稿卡片，用户勾选确认后才写入（draftDiff.ts），可撤销。
 *
 * - 分批：每批 ENRICH_BATCH_SIZE 条，一次提问最多 ENRICH_MAX_BATCHES 批。所有批次带同一个 turnId，
 *   服务端按「一次提问」只扣一次 AI 次数（cloudbase/_shared/turn-billing.ts 的 MAX_HELPERS_PER_TURN）；
 *   第一批必须先单独跑完：服务端扣费登记之后，其余批次才算同一次提问，同时它定下的新标签供后面沿用。
 * - 默认只补空缺；rewrite 模式才会给已有备注的书签重写，且这些项在草稿里默认不勾选。
 * - 隐私红线与归类一致：只发标题与域名（不发完整网址、已有备注、账号密码）；密文与私有地址不外发。
 */

import type { Bookmark, Category, CustomAttribute } from '../../types.js'
import { isThreePartCipher } from '../../crypto.js'
import { ATTR_IS_GROUP } from '../../config/constants.js'
import { getLocale } from '../../i18n/index.js'
import { stripTags } from '../../utils.js'
import { refreshAiAccessSoon } from '../../composables/domain/useEntitlement.js'
import { MAX_NEW_TAGS, MAX_TAGS_PER_ITEM, enrichPrompt } from '../../contracts/aiHelperPrompts/enrich.js'
import { askLlmRaw, getLlmConfig, type LlmChatMessage } from './llmClient.js'
import { describeForLlm } from './inboxLlmClassify.js'
import { buildProfileRules } from './aiProfile.js'

export { MAX_NEW_TAGS }
export const ENRICH_BATCH_SIZE = 50
export const ENRICH_MAX_BATCHES = 6
/** 首批之后的并发数：再高容易撞上每分钟限流 */
const CONCURRENCY = 3
const TIMEOUT_MS = 60000
/** 单批条目的字符预算（服务端单条消息上限 4000 字，现有标签另占一部分） */
const ITEMS_CHAR_BUDGET = 3000
const TAGS_CHAR_BUDGET = 600
const MAX_NOTE_LEN = 80
const MAX_TAG_LEN = 12
/** 新标签至少要用在这么多书签上（待补的书签不足 LARGE_LIBRARY 条时不限） */
const MIN_NEW_TAG_USES = 3
const LARGE_LIBRARY = 20
const RESERVED_TAGS = new Set(['is-group', '组', '笔记', '全部', '未分类', 'all', 'uncategorized', 'note', 'notes'])

export interface EnrichOptions {
  notes: boolean
  tags: boolean
  /** 连已有备注的也重写 */
  rewrite?: boolean
}

export interface EnrichSuggestion {
  bookmark: Bookmark
  notes?: string
  tags?: string[]
}

export interface EnrichPlan {
  suggestions: EnrichSuggestion[]
  /** 需要补的总数 */
  total: number
  /** AI 实际看过的条数 */
  reviewed: number
  /** 看过但认不出、留空的条数 */
  unknown: number
  /** 这次没轮到（或请求失败）的条数 */
  remaining: number
  /** 本次建议新建的标签 */
  newTags: string[]
  /** 失败原因：'disabled' = AI 未开启；空 = 全部成功 */
  error: string
  /** 失败是暂时的（限流、断网、服务繁忙）：等一会儿再试可能就好，额度用完等不算 */
  transient?: boolean
  aborted: boolean
}

interface EnrichData {
  bookmarks: Bookmark[]
  categories: Category[]
  customAttributes: CustomAttribute[]
}

interface ReplyRow { i: number; d: string; t: string[] }

/** 本次打开已看过的条目排到后面，免得认不出的那批一直占着名额 */
const triedIds = new Set<string>()

/** 可用的标签定义（排除内置、已删、未解锁的密文名） */
function usableTags(attrs: CustomAttribute[]): CustomAttribute[] {
  return attrs.filter((a) => !a.deletedAt && a.id !== ATTR_IS_GROUP && !!a.name && !isThreePartCipher(a.name))
}

function missing(b: Bookmark, opts: EnrichOptions, tagIds: Set<string>): { notes: boolean; tags: boolean } {
  const cipherNote = !!b.notes && isThreePartCipher(b.notes)
  return {
    notes: opts.notes && !cipherNote && (!!opts.rewrite || !stripTags(b.notes || '').trim()),
    tags: opts.tags && !Object.entries(b.attributes || {}).some(([id, on]) => on && tagIds.has(id)),
  }
}

/** 需要补的书签（没看过的在前） */
export function findEnrichTargets(data: EnrichData, opts: EnrichOptions): Bookmark[] {
  const tagIds = new Set(data.customAttributes.filter((a) => !a.deletedAt && a.id !== ATTR_IS_GROUP).map((a) => a.id))
  const list = data.bookmarks.filter((b) => {
    if (b.deletedAt || !b.url || !describeForLlm(b)) return false
    const m = missing(b, opts, tagIds)
    return m.notes || m.tags
  })
  return [...list.filter((b) => !triedIds.has(b.id)), ...list.filter((b) => triedIds.has(b.id))]
}

/** 还值得再补一轮的条数：本次打开 AI 已看过仍认不出的不算 */
export function countEnrichPending(data: EnrichData, opts: EnrichOptions): number {
  return findEnrichTargets(data, opts).filter((b) => !triedIds.has(b.id)).length
}

/** 解析模型回复：逐个取 {…}，回复被截断时前面完整的条目仍然可用 */
export function parseEnrichReply(text: string): ReplyRow[] {
  const out: ReplyRow[] = []
  for (const m of (text || '').matchAll(/\{(?:[^{}"]|"(?:[^"\\]|\\.)*")*\}/g)) {
    try {
      const o = JSON.parse(m[0]) as { i?: unknown; d?: unknown; t?: unknown }
      if (!Number.isInteger(o.i)) continue
      out.push({
        i: o.i as number,
        d: typeof o.d === 'string' ? o.d : '',
        t: Array.isArray(o.t) ? o.t.filter((x): x is string => typeof x === 'string') : [],
      })
    } catch { /* 单条坏数据跳过 */ }
  }
  return out
}

export function cleanNote(raw: string): string {
  return raw.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_LEN)
}

export function cleanTag(raw: string): string {
  const s = raw.replace(/[#＃「」『』"'“”‘’《》[\]【】()（）<>,，;；|]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_TAG_LEN).trim()
  return RESERVED_TAGS.has(s.toLowerCase()) ? '' : s
}

/** 组装一批的消息（纯函数） */
export function buildEnrichMessages(lines: string[], tagNames: string[], opts: EnrichOptions, rules: string[], zh = true): LlmChatMessage[] {
  let used = 0
  const tags = tagNames.filter((n) => (used += n.length + 3) <= TAGS_CHAR_BUDGET)
  const system = enrichPrompt(opts, rules, zh)
  const user =
    (opts.tags ? (zh ? '现有标签：' : 'Existing tags: ') + JSON.stringify(tags) + '\n' : '') +
    (zh ? '书签：\n' : 'Bookmarks:\n') +
    lines.map((s, i) => `${i + 1}. ${s}`).join('\n')
  return [{ role: 'system', content: system }, { role: 'user', content: user }]
}

function toBatches(targets: Bookmark[], max = ENRICH_MAX_BATCHES): Array<Array<{ bookmark: Bookmark; text: string }>> {
  const batches: Array<Array<{ bookmark: Bookmark; text: string }>> = []
  let cur: Array<{ bookmark: Bookmark; text: string }> = []
  let used = 0
  for (const bookmark of targets) {
    const text = describeForLlm(bookmark)
    if (!text) continue
    const size = text.length + 5
    if (cur.length && (cur.length >= ENRICH_BATCH_SIZE || used + size > ITEMS_CHAR_BUDGET)) {
      batches.push(cur)
      if (batches.length >= max) return batches
      cur = []
      used = 0
    }
    cur.push({ bookmark, text })
    used += size
  }
  if (cur.length) batches.push(cur)
  return batches
}

/** 把没看过的全部补一遍要几次提问 */
export function estimateEnrichRounds(data: EnrichData, opts: EnrichOptions): number {
  const fresh = findEnrichTargets(data, opts).filter((b) => !triedIds.has(b.id))
  return Math.ceil(toBatches(fresh, Infinity).length / ENRICH_MAX_BATCHES)
}

/** 值得等一会儿再试的失败：分钟限流、断网 / 超时、服务端 5xx；额度用完（quota_exceeded）等 4xx 不是 */
function isTransient(e: unknown): boolean {
  const { status, code } = (e || {}) as { status?: number; code?: string }
  if (!status) return true
  return status >= 500 || (status === 429 && code !== 'quota_exceeded')
}

/** 按使用次数保留新标签：太零散的不建，总数封顶 */
function pickNewTags(rows: Array<{ tags: string[] }>, existing: Map<string, string>, targetCount: number, limit: number): Map<string, string> {
  const count = new Map<string, { name: string; n: number }>()
  for (const r of rows) {
    for (const name of r.tags) {
      const key = name.toLowerCase()
      if (existing.has(key)) continue
      const c = count.get(key) || { name, n: 0 }
      c.n++
      count.set(key, c)
    }
  }
  const min = targetCount >= LARGE_LIBRARY ? MIN_NEW_TAG_USES : 1
  return new Map(
    [...count].filter(([, c]) => c.n >= min).sort((a, b) => b[1].n - a[1].n).slice(0, limit).map(([k, c]) => [k, c.name]),
  )
}

export async function planBatchEnrich(
  data: EnrichData,
  opts: EnrichOptions,
  ctx?: {
    signal?: AbortSignal
    onProgress?: (done: number, total: number) => void
    turnId?: string
    /** 只处理本次打开还没看过的 */
    freshOnly?: boolean
    /** 最多再新建几个标签（默认 MAX_NEW_TAGS） */
    newTagLimit?: number
  },
): Promise<EnrichPlan> {
  const all = findEnrichTargets(data, opts)
  const targets = ctx?.freshOnly ? all.filter((b) => !triedIds.has(b.id)) : all
  const tagLimit = Math.min(ctx?.newTagLimit ?? MAX_NEW_TAGS, MAX_NEW_TAGS)
  const plan: EnrichPlan = {
    suggestions: [], total: targets.length, reviewed: 0, unknown: 0, remaining: targets.length, newTags: [], error: '', aborted: false,
  }
  if (!targets.length) return plan
  if (!getLlmConfig().enabled) return { ...plan, error: 'disabled' }

  const zh = getLocale() === 'zh-CN'
  const existing = new Map(usableTags(data.customAttributes).map((a) => [a.name.trim().toLowerCase(), a.name.trim()]))
  const catNames = new Map(data.categories.map((c) => [c.id, (c.name || '').trim().toLowerCase()]))
  let rules: string[] = []
  try { rules = buildProfileRules() } catch { /* 偏好读不到不影响补齐 */ }

  const batches = toBatches(targets)
  const planned = batches.reduce((n, b) => n + b.length, 0)
  // 由对话里的大模型发起时沿用那次提问的标识，整句话只扣一次
  const turnId = ctx?.turnId || 'enrich-' + crypto.randomUUID()
  const vocabulary = new Map(existing)
  const rows: Array<{ bookmark: Bookmark; note: string; tags: string[] }> = []

  const runBatch = async (batch: Array<{ bookmark: Bookmark; text: string }>): Promise<void> => {
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    ctx?.signal?.addEventListener('abort', onAbort)
    const timer = setTimeout(onAbort, TIMEOUT_MS)
    try {
      const reply = await askLlmRaw(
        buildEnrichMessages(batch.map((x) => x.text), [...vocabulary.values()], opts, rules, zh),
        { signal: controller.signal, temperature: 0.1, thinking: false, turnId },
      )
      if (ctx?.signal?.aborted) return
      const seen = new Set<number>()
      for (const r of parseEnrichReply(reply)) {
        const target = batch[r.i - 1]
        if (!target || seen.has(r.i)) continue
        seen.add(r.i)
        const cat = catNames.get(target.bookmark.categoryId)
        // 与所在分类同名的标签卡片上不显示，补了也看不见
        const tags = [...new Set(r.t.map(cleanTag).filter((x) => x && x.toLowerCase() !== cat))].slice(0, MAX_TAGS_PER_ITEM)
        rows.push({ bookmark: target.bookmark, note: cleanNote(r.d), tags })
        triedIds.add(target.bookmark.id)
      }
      if (!seen.size && !plan.error) { plan.error = 'empty'; plan.transient = true }
    } catch (e) {
      if (!ctx?.signal?.aborted) {
        // 几批的失败原因不同时，以不能重试的为准
        const transient = isTransient(e)
        if (!plan.error || (plan.transient && !transient)) {
          plan.error = e instanceof Error ? e.message : String(e)
          plan.transient = transient
        }
      }
    } finally {
      clearTimeout(timer)
      ctx?.signal?.removeEventListener('abort', onAbort)
      ctx?.onProgress?.(rows.length, planned)
    }
  }

  ctx?.onProgress?.(0, planned)
  await runBatch(batches[0])
  // 首批失败（未登录 / 次数用完 / 断网）就不再继续，免得把同样的错误重复几遍
  if (!plan.error && !ctx?.signal?.aborted) {
    for (const [k, name] of pickNewTags(rows, existing, planned, tagLimit)) vocabulary.set(k, name)
    const queue = batches.slice(1)
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length && !ctx?.signal?.aborted) await runBatch(queue.shift()!)
    }))
  }
  refreshAiAccessSoon()

  const newTags = pickNewTags(rows, existing, planned, tagLimit)
  const tagIds = new Set(data.customAttributes.filter((a) => !a.deletedAt && a.id !== ATTR_IS_GROUP).map((a) => a.id))
  const usedNew = new Set<string>()
  for (const { bookmark, note, tags } of rows) {
    const need = missing(bookmark, opts, tagIds)
    const s: EnrichSuggestion = { bookmark }
    if (need.notes && note && note !== stripTags(bookmark.notes || '').trim()) s.notes = note
    if (need.tags) {
      const kept = tags.map((x) => existing.get(x.toLowerCase()) || newTags.get(x.toLowerCase())).filter((x): x is string => !!x)
      if (kept.length) {
        s.tags = kept
        for (const x of kept) if (!existing.has(x.toLowerCase())) usedNew.add(x)
      }
    }
    if (s.notes || s.tags) plan.suggestions.push(s)
    else plan.unknown++
  }
  plan.reviewed = rows.length
  plan.newTags = [...usedNew]
  plan.aborted = !!ctx?.signal?.aborted
  // 只数还没看过的：看过仍认不出的不算「没轮到」
  plan.remaining = targets.filter((b) => !triedIds.has(b.id)).length
  return plan
}

/** 单测复位 */
export function _resetEnrichTried(): void {
  triedIds.clear()
}
