/**
 * queryExpand.ts — 模型辅助查询改写（模糊查询的检索增强）
 *
 * 场景：用户用模糊/口语化表达提问（如「找个能做旅行攻略的地方」）时，本地混合 RAG
 * 召回薄弱（<3 条）。此时让模型仅基于「用户 query 本身」生成概念扩展词，再并入检索词
 * 重查，命中概念簇的概率显著提升。
 *
 * 隐私红线：外发内容只有用户 query + 固定系统提示，绝不携带分类/标签/书签数据。
 * 容错策略：任何失败（网络/超时/未登录/垃圾回复）fail-open 返回 []，不阻塞主问答流程。
 * 缓存：内存 LRU 80 条 + localStorage 持久化，同一 query 不重复请求。
 */

import { createBoundedCache } from '../boundedCache.js'
import { safeGetItem, safeSetItem, safeJsonParse } from '../storageSafe.js'
import { redactSensitivePatterns } from './secretFilter.js'
import { queryExpandPrompt } from '../../contracts/aiHelperPrompts/queryExpand.js'
import { askLlmRaw, type LlmChatMessage } from './llmClient.js'
import { inPrivateSpace, isPrivateAiBlocked, onLeavePrivateSpace } from '../privateSpace.js'
import { getDataOwner, isWriteAllowed } from '../dataOwner.js'

/** 持久化键（bump 版本号可整体作废旧缓存） */
const K_EXPAND_CACHE = 'lv_ai_query_expand_v1'
/** 内存/持久化缓存上限 */
const CACHE_MAX = 80
/** 单次改写请求超时（毫秒） */
const TIMEOUT_MS = 4000
/** 扩展词数量上限 */
const MAX_TERMS = 8
/** 单个扩展词长度上限 */
const MAX_TERM_LEN = 12

/** 固定小系统提示：只描述任务，不带任何用户库数据 */
/** 垃圾/客套回复前缀：整段拒答或寒暄不得混进检索词 */
const GARBAGE_TERM_RE = /^(抱歉|对不起|好的|你好|以下是|请注意|我(不|无法|不能)|sorry|ok|okay|sure|here (are|is)|i (cannot|can't|am sorry))/i

/** 内存缓存 + 插入序镜像（BoundedCache 不可迭代，持久化序列化需要顺序） */
const cache = createBoundedCache<string, string[]>(CACHE_MAX)
const cacheKeys: string[] = []
let cacheOwner: string | undefined

/** 首次使用时从 localStorage 恢复持久化缓存（失败静默，仅内存生效） */
function ensureCacheLoaded(owner: string): void {
  if (cacheOwner === owner) return
  cache.clear()
  cacheKeys.length = 0
  cacheOwner = owner
  const record = safeJsonParse<Record<string, string[]>>(safeGetItem(K_EXPAND_CACHE), {})
  if (!record || typeof record !== 'object' || Array.isArray(record)) return
  const entries = Object.entries(record).slice(-CACHE_MAX)
  for (const [key, value] of entries) {
    if (!Array.isArray(value) || !value.length || value.length > MAX_TERMS ||
      !value.every(term => typeof term === 'string' && term.length <= MAX_TERM_LEN)) continue
    cache.set(key, value)
    cacheKeys.push(key)
  }
}

/** 写缓存（内存 LRU + 插入序镜像同步 + 持久化） */
function cacheSet(key: string, value: string[]): void {
  if (inPrivateSpace()) return
  const isNew = !cache.has(key)
  // BoundedCache 满时淘汰最早插入项，镜像同步移除队首以保持一致
  if (isNew && cache.size >= CACHE_MAX) cacheKeys.shift()
  cache.set(key, value)
  if (isNew) cacheKeys.push(key)
  const record: Record<string, string[]> = {}
  for (const k of cacheKeys) {
    const v = cache.get(k)
    if (v) record[k] = v
  }
  safeSetItem(K_EXPAND_CACHE, JSON.stringify(record))
}

/** 规范化 query 作为缓存键：去首尾空白 + 小写 + 折叠连续空白 */
export function normalizeExpandKey(query: string): string {
  return (query || '').trim().toLowerCase().replace(/\s+/g, ' ')
}

/** 词条清洗：脱敏、去引号、截断、去重、限量 */
function normalizeTerms(items: string[]): string[] {
  const out: string[] = []
  for (const item of items) {
    let term = redactSensitivePatterns(String(item ?? ''))
      .replace(/^[\"'\s「【\[]+|[\"'\s」】\].。!！?？]+$/g, '')
      .slice(0, MAX_TERM_LEN)
      .trim()
    if (!term || GARBAGE_TERM_RE.test(term)) continue
    if (!out.some((t) => t.toLowerCase() === term.toLowerCase())) out.push(term)
    if (out.length >= MAX_TERMS) break
  }
  return out
}

/** 回复解析容错：JSON 数组优先，逗号/顿号/空白分割兜底，垃圾回复→[] */
export function parseExpandReply(raw: string): string[] {
  const text = redactSensitivePatterns(String(raw ?? '')).trim()
  if (!text) return []

  // 1. JSON 数组（可能是「好的，以下是 ["a","b"]」这类夹带文本，取首个中括号段）
  const jsonMatch = text.match(/\[[\s\S]*?\]/)
  if (jsonMatch) {
    try {
      const arr = JSON.parse(jsonMatch[0])
      if (Array.isArray(arr)) return normalizeTerms(arr.map((x) => String(x)))
    } catch {
      // 破损 JSON 落入文本分割兜底
    }
  }

  // 2. 逗号/顿号/分号/换行/空白分割
  const splitTerms = normalizeTerms(text.split(/[,，、;；\n\r\s]+/))
  if (splitTerms.length > 0) return splitTerms

  // 3. 无任何分隔符的极短单回复可整体作为单个扩展词，长文本视为垃圾→[]
  const whole = text.slice(0, MAX_TERM_LEN).trim()
  return whole && text.length <= MAX_TERM_LEN && !GARBAGE_TERM_RE.test(whole) ? [whole] : []
}

/** 站内操作 / 指令类诉求：答案不靠检索，扩展词毫无用处 */
const OPERATION_INTENT_RE =
  /(导出|备份|删除|删掉|删了|清空|清理|合并|去重|重复|切换|主题|深色|浅色|暗色|布局|体检|移到|挪到|移动|新建|创建|重命名|改名|打标|标签|置顶|恢复|撤销|回收站|export|backup|delete|remove|merge|duplicate|theme|dark mode|layout|rename|restore|trash)/i
/** 明确指向用户自己书签库的说法：这类才值得为召回多花一次请求 */
const OWN_LIBRARY_RE = /(我(的|收藏|存|保存|记|之前|以前|上次)|收藏过|存过|库里|书签里|笔记里|my (bookmarks?|notes?|library|vault)|i (saved|bookmarked))/i
/** 「找东西」的说法：带上它，操作词 / 泛问句也可能是在检索自己的库 */
const RETRIEVAL_RE = /(找|搜|哪个|哪些|有没有|在哪|之前|以前|上次|相关|关于|find|search|which|where)/i
/** 只要外部推荐 / 泛知识问答：模型自身知识回答，与本地召回无关 */
const GENERAL_ASK_RE = /(推荐|有哪些值得|有什么好用|是什么|怎么用|区别|对比|你.{0,2}(能|会|可以)|recommend|what is|how to|compare|can you)/i

/**
 * 召回薄弱时是否值得发起查询改写（2026-11-29 审计）。
 *
 * 改写请求串行挡在主对话之前：MiMo 实测 2.4~3.5 秒（超时上限 4 秒），而且在服务端
 * 与主对话一样计 1 次 AI 次数（免费试用直接少一次）。旧实现只看「本地召回 < 3 条」，
 * 导出 / 删除 / 推荐 / 能力询问这类与检索无关的提问几乎每次都会触发。
 * 这里只在「像是在找自己库里的东西」时才改写：带网址一律跳过；站内操作、泛知识问答
 * 不带「找 / 哪个 / 有没有」这类检索说法时跳过。
 */
export function shouldExpandQuery(query: string): boolean {
  const q = (query || '').trim()
  if (q.length < 4) return false
  if (/https?:\/\//i.test(q)) return false
  const retrieval = RETRIEVAL_RE.test(q)
  // 「库里有重复帮我合并」是操作不是检索：操作词优先于「我的 / 库里」
  if (OPERATION_INTENT_RE.test(q) && !retrieval) return false
  if (OWN_LIBRARY_RE.test(q)) return true
  // 直接写作、翻译和寒暄不需要串行改写。明确要求检索或提到个人库时仍保留。
  if (!retrieval && /^(?:(?:请|麻烦)?(?:帮我|给我)?(?:翻译|润色|改写|写一|写个|解释一下|总结以下|总结这段)|(?:please\s+)?(?:translate|rewrite|proofread|write|summarize|explain)\b|(?:你好|您好|谢谢|hello|thanks)[！!。,.，\s]*$)/i.test(q)) return false
  if (GENERAL_ASK_RE.test(q) && !retrieval) return false
  return true
}

/**
 * 模型辅助查询改写：仅外发用户 query 本身生成概念扩展词。
 *
 * @param query 用户原始查询
 * @param opts.signal 外部中止信号（与内部 4s 超时联动）
 * @param opts.isZh 语言（决定系统提示语种）
 * @returns 扩展词数组；任何失败 fail-open 返回 []（含缓存命中时直接返回缓存值）
 */
export async function expandQueryTerms(
  query: string,
  opts?: { signal?: AbortSignal; isZh?: boolean; turnId?: string }
): Promise<string[]> {
  const normalized = normalizeExpandKey(query)
  if (!normalized || opts?.signal?.aborted || isPrivateAiBlocked() || !isWriteAllowed()) return []
  const owner = getDataOwner()
  const privateRequest = inPrivateSpace()
  const key = (opts?.isZh === false ? 'en:' : 'zh:') + normalized
  if (!privateRequest) {
    ensureCacheLoaded(owner)
    const cached = cache.get(key)
    if (cached) return [...cached]
  }

  try {
    // 内部超时与外部中止信号联动到同一个 controller
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    const release = privateRequest ? onLeavePrivateSpace(onAbort) : undefined
    opts?.signal?.addEventListener('abort', onAbort)
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)

    let reply = ''
    try {
      const messages: LlmChatMessage[] = [
        { role: 'system', content: queryExpandPrompt(opts?.isZh !== false) },
        // 隐私红线：仅携带用户 query，绝不携带分类/标签/书签数据
        { role: 'user', content: query.trim().slice(0, 500) },
      ]
      // 关掉思考（纯结构化小任务，实测 3.5s → 2.4s）；turnId 让服务端把这次改写算进同一次提问
      reply = await askLlmRaw(messages, {
        signal: controller.signal,
        temperature: 0.3,
        thinking: false,
        turnId: opts?.turnId,
        traceId: opts?.turnId,
      })
    } finally {
      clearTimeout(timer)
      release?.()
      opts?.signal?.removeEventListener('abort', onAbort)
    }

    if (controller.signal.aborted || privateRequest !== inPrivateSpace() ||
      owner !== getDataOwner() || !isWriteAllowed()) return []
    const terms = parseExpandReply(reply)
    // 空结果不入缓存：模型偶发空回复不应长期污染同一 query
    if (!privateRequest && terms.length > 0) cacheSet(key, [...terms])
    return terms
  } catch {
    // fail-open：网络/超时/未登录等任何失败不阻塞主问答流程
    return []
  }
}
