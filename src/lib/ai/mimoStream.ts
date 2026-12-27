/**
 * mimoStream.ts — MiMo 传输与 SSE 流解析层（自 mimoClient.ts 拆出）
 * 职责：官方 Edge Function 鉴权通道请求、SSE 流式消费（思考流/正文流/tool_calls 增量聚合）、
 * think 标签容错拆分与 Agent 工具调用解析。提示词组装见 mimoPrompt.ts，回复解析见 mimoReply.ts，
 * 公开导出统一经 mimoClient.ts Facade。
 */

import type { Category, CustomAttribute } from '../../types.js'
import type { AiCandidateBookmark } from '../../types/ai.js'
import { t } from '../../i18n/index.js'
import { ULINK_AGENT_TOOLS } from './tools.js'
import { edgeFnUrl } from '../cloudbase.js'
import { getApiToken } from '../authDriver.js'
import { buildUlinkSystemPrompt, fitSystemPromptBudget, wrapUntrustedData, type DynamicContextSlice } from './mimoPrompt.js'
import { parseMiMoReply } from './mimoReply.js'
import { isAiEnabled } from './aiEnabled.js'

export const DEFAULT_MIMO_BASE_URL = 'https://api.xiaomimimo.com/v1'
export const DEFAULT_MIMO_MODEL = 'mimo-v2.6-flash'

/**
 * 历史上下文总字符预算（不含媒体）：用户长粘贴不得撑爆上下文。
 * mimo-guard 整个请求上限 12 万字，余下 2 万留给系统提示词、本轮提问与工具结果的隔离标记。
 */
const MAX_HISTORY_CHARS = 100000
/** 历史条数上限：mimo-guard 整个请求最多 40 条，留出 system 与本轮 user 各一条 */
const MAX_HISTORY_MESSAGES = 38
/** 历史序列化字节上限（含内联图片）：网关入站约 512KB，余量留给系统提示词与工具定义 */
const MAX_HISTORY_BYTES = 470_000

export interface MiMoConfig {
  baseUrl: string
  model: string
  enabled: boolean
}

/**
 * 读取当前有效的 MiMo 配置。
 * 产品策略：AI 功能为与链会员专属能力，统一经由官方服务端鉴权通道转发。
 * 暂不允许用户调用自己的第三方 API，本地大模型（如 Ollama）未来再考虑开放接口。
 */
export function getMiMoConfig(): MiMoConfig {
  return {
    baseUrl: DEFAULT_MIMO_BASE_URL,
    model: DEFAULT_MIMO_MODEL,
    enabled: isAiEnabled(),
  }
}

/**
 * 链路追踪 ID：优先用调用方透传的 traceId，其次 crypto.randomUUID()，
 * 两者不可用/抛错时降级到简单随机串（仅用于链路追踪，非安全用途）。
 */
function resolveTraceId(provided?: string): string {
  if (provided) return provided
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch {
    // 忽略，走降级
  }
  return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 带有限重试的 fetch：**仅对 HTTP 5xx** 重试，最多 2 次，退避 400ms / 800ms；
 * 响应带 Retry-After（秒，0~5s 内）时优先采用。2xx 立即返回（绝不重放已成功建立的
 * SSE 流，避免重复计费）。
 * ⚠️ 429 一律不重试：mimo-chat 把「分钟限流 / 日配额 / 月额度耗尽」都返回 429，
 * 这些是终局性拒绝。若当可重试错误处理，一次用户点击会连发 3 次，把
 * consume_rate_limit 计数、日配额与 reserve_quota 预扣同时放大 3 倍。
 * 重试前读空被丢弃响应的 body 以释放连接；signal 取消立即停止重试。
 * 返回的最终响应 body 未被消费，仍交给既有的错误解析逻辑。
 */
async function fetchWithRetry(
  endpoint: string,
  init: RequestInit,
  signal?: AbortSignal
): Promise<Response> {
  const backoffs = [400, 800]
  let attempt = 0
  for (;;) {
    const response = await fetch(endpoint, init)
    if (response.ok) return response
    // 429 是「限流 / 日配额 / 月额度耗尽」的终局性拒绝，绝不能重试（见函数头注释）
    // mimo-chat 的 502 发生在 reserve_quota / 日配额 / 限流计数之后，重试会把
    // 一次点击放大成 3 份计费。只有服务端明确标记「本次未计费」才允许重试。
    const retryable = response.headers?.get?.('x-ulink-retry-safe') === '1'
    if (!retryable || attempt >= backoffs.length || signal?.aborted) {
      return response
    }
    let delayMs = backoffs[attempt]
    const retryAfter = response.headers?.get?.('Retry-After')
    if (retryAfter) {
      const seconds = Number(retryAfter)
      if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 5) {
        delayMs = seconds * 1000
      }
    }
    // 读空将丢弃的响应 body，避免连接泄漏（最终响应不在此列）
    await response.text().catch(() => '')
    await new Promise<void>((resolve) => {
      if (signal?.aborted) { resolve(); return }
      const timer = setTimeout(finish, delayMs)
      function finish() {
        clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        resolve()
      }
      signal?.addEventListener('abort', finish, { once: true })
    })
    if (signal?.aborted) return response
    attempt++
  }
}

export interface MiMoStreamCallbacks {
  onReasoningDelta?: (delta: string, accumulatedReasoning: string) => void
  onContentDelta?: (delta: string, accumulatedContent: string) => void
  onToolCall?: (toolCall: AgentToolCall) => void
  /**
   * 流式空闲哨兵：连续 {@link STREAM_STALL_HINT_MS} 没收到任何增量时回调一次
   * （同一段空闲只触发一次，恢复数据后可再次触发），供上层提示「模型响应缓慢」，
   * 避免用户面对无限转圈无法判断。不中断请求。
   */
  onStall?: (idleMs: number) => void
}

/** 流式空闲提示阈值（毫秒）：超过该时长无任何增量即提示响应缓慢 */
export const STREAM_STALL_HINT_MS = 30000

export interface AgentToolCall {
  id: string
  name: string
  arguments: Record<string, any>
  /** 参数 JSON 解析失败标记：携带此标记的调用不得执行（防空参数误执行副作用），应回错误结果给模型 */
  argsParseFailed?: boolean
}

/**
 * SSE 流中断（响应体被掐断 / 上游报错）。
 * 携带已生成的部分内容：上层据此保留已输出片段，而不是整段替换成失败文案。
 * 用标记字段而非 instanceof 判定，避免测试 mock 掉 mimoClient Facade 后判定失效。
 */
export class MiMoStreamError extends Error {
  readonly isStreamError = true
  partialContent: string
  partialReasoning: string
  constructor(rawMessage: string, partialContent: string, partialReasoning: string) {
    super(rawMessage || 'stream interrupted')
    this.name = 'MiMoStreamError'
    this.partialContent = partialContent
    this.partialReasoning = partialReasoning
  }
}

/** 对话消息（含 tool 回传，支持真 Agent 循环） */
export interface MiMoChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | Array<Record<string, unknown>>
  tool_call_id?: string
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
}

/** 一组消息占用的预算：条数、文本字符（媒体块除外，口径同 mimo-guard）、序列化字节（含媒体） */
function measureMessages(messages: MiMoChatMessage[]): { count: number; chars: number; bytes: number } {
  const isMedia = (part: Record<string, unknown>) =>
    ['image_url', 'image', 'video_url', 'input_audio', 'audio_url'].includes(String(part?.type))
  let chars = 0
  for (const m of messages) {
    chars += typeof m.content === 'string'
      ? m.content.length
      : JSON.stringify((m.content || []).filter((part) => !isMedia(part))).length
    chars += m.role.length + (m.tool_call_id?.length || 0)
    if (m.tool_calls?.length) chars += JSON.stringify(m.tool_calls).length
  }
  return { count: messages.length, chars, bytes: new TextEncoder().encode(JSON.stringify(messages)).length }
}

/**
 * 切成不可拆分的消息组：assistant(tool_calls) 与紧随其后的全部 tool 结果为一组，其余每条一组。
 * 空消息与找不到所属 tool_calls 的 tool 结果直接丢弃（后者会被上游判为非法请求）。
 */
function groupToolChains(messages: MiMoChatMessage[]): MiMoChatMessage[][] {
  const groups: MiMoChatMessage[][] = []
  for (const m of messages) {
    if (m.role === 'tool') {
      const last = groups[groups.length - 1]
      if (last?.[0].tool_calls?.length) last.push(m)
    } else if (m.content || m.tool_calls?.length) {
      groups.push([m])
    }
  }
  return groups
}

/**
 * 历史上下文裁剪（唯一真源）：最近 4 条为基线，窗口里有 tool 结果时向前扩到那次提问的 user；
 * 再叠加条数 / 字符 / 字节预算，从最新往旧按组保留，tool 链不会被切散。
 *
 * 末尾是 tool 结果即为 Agent 续轮（请求里不再另带提问），此时本轮 user 消息（含图片 / 音视频）
 * 必定保留，预算不够先丢它之前的对话，再丢本轮较早的工具步骤。
 * 发送摘要（发送前透明披露）与实际请求共用本函数，保证「披露的即所发」。
 */
export function selectHistorySlice(history: MiMoChatMessage[]): MiMoChatMessage[] {
  if (!history?.length) return []
  let start = Math.max(0, history.length - 4)
  const firstTool = history.findIndex((h, i) => i >= start && h.role === 'tool')
  if (firstTool >= 0) {
    let asked = firstTool
    while (asked > 0 && history[asked].role !== 'user') asked--
    start = Math.min(start, asked)
  }

  const groups = groupToolChains(history.slice(start))
  if (!groups.length) return []

  // 续轮：本轮提问先占预算
  const isFollowUp = history[history.length - 1].role === 'tool'
  const pinned = isFollowUp ? groups.map((g) => g[0].role).lastIndexOf('user') : -1
  const left = { count: MAX_HISTORY_MESSAGES, chars: MAX_HISTORY_CHARS, bytes: MAX_HISTORY_BYTES }
  const take = (cost: typeof left) => {
    left.count -= cost.count
    left.chars -= cost.chars
    left.bytes -= cost.bytes
  }
  const fits = (cost: typeof left) =>
    cost.count <= left.count && cost.chars <= left.chars && cost.bytes <= left.bytes
  if (pinned >= 0) take(measureMessages(groups[pinned]))

  const kept: MiMoChatMessage[][] = []
  let i = groups.length - 1
  for (; i >= 0; i--) {
    if (i === pinned) {
      kept.unshift(groups[i])
      continue
    }
    let group = groups[i]
    // 最新一组必须带上；单轮并行调用多到自己就超限时，成对去掉最早的调用与结果
    if (i === groups.length - 1) {
      while (group.length > 2 && !fits(measureMessages(group))) group = dropOldestToolCall(group)
    } else if (!fits(measureMessages(group))) {
      break
    }
    take(measureMessages(group))
    kept.unshift(group)
  }
  // 在本轮工具步骤处就用完预算时，提问还没放进来
  if (pinned >= 0 && i > pinned) kept.unshift(groups[pinned])
  return kept.flat()
}

/** 去掉一组工具链里最早的一次调用及其结果，保持 tool_calls 与 tool 结果一一对应 */
function dropOldestToolCall([head, ...results]: MiMoChatMessage[]): MiMoChatMessage[] {
  const dropped = results[0].tool_call_id
  return [
    { ...head, tool_calls: head.tool_calls?.filter((c) => c.id !== dropped) },
    ...results.slice(1),
  ]
}

/** SSE 流中 tool_calls 增量的聚合（唯一真源，普通流与缓冲尾行共用） */
function mergeToolCallDelta(
  toolCallsMap: Record<number, { id: string; name: string; argumentsStr: string }>,
  deltas: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>,
): void {
  for (const tc of deltas) {
    const idx = tc.index ?? 0
    if (!toolCallsMap[idx]) {
      toolCallsMap[idx] = {
        id: tc.id || `call_${Date.now()}_${idx}`,
        name: tc.function?.name || '',
        argumentsStr: tc.function?.arguments || '',
      }
    } else {
      if (tc.id) toolCallsMap[idx].id = tc.id
      if (tc.function?.name) toolCallsMap[idx].name += tc.function.name
      if (tc.function?.arguments) toolCallsMap[idx].argumentsStr += tc.function.arguments
    }
  }
}

/** askMiMoStream 请求体组装所需上下文（与 askMiMoStream 的 context 同构的子集） */
export interface MiMoChatRequestContext {
  categories: Category[]
  customAttributes: CustomAttribute[]
  isZh?: boolean
  history?: Array<MiMoChatMessage>
  enableTools?: boolean
  contextSlice?: DynamicContextSlice
  profilePrompt?: string
  images?: string[]
  mediaParts?: Array<Record<string, unknown>>
}

/**
 * 对话请求体组装（纯函数，唯一真源）：askMiMoStream 与真模型 golden 评测共用，
 * 保证评测打出去的 system / history / tools 与生产逐字一致。
 */
export function buildMiMoChatRequestBody(
  userQuery: string,
  context: MiMoChatRequestContext,
  model: string,
): Record<string, any> {
  // 先把动态情境压进 mimo-guard 单条 4000 字上限（超了整轮 413），再组装
  const fitted = fitSystemPromptBudget({
    categories: context.categories,
    customAttributes: context.customAttributes,
    isZh: context.isZh,
    contextSlice: context.contextSlice,
    profilePrompt: context.profilePrompt,
  })
  const systemPrompt = buildUlinkSystemPrompt({
    categories: context.categories,
    customAttributes: context.customAttributes,
    isZh: context.isZh,
    contextSlice: fitted.contextSlice,
    profilePrompt: fitted.profilePrompt,
  })

  const messages: MiMoChatMessage[] = [{ role: 'system', content: systemPrompt }]

  // 加入最近几轮历史上下文（裁剪规则见 selectHistorySlice，与发送摘要共用同一真源）
  // #9：工具结果（尤其 read_webpage 抓回的网页正文）是提示词注入的主要载体，
  // 以 role:'tool' 回传前统一包进不可信数据隔离标记。wrapUntrustedData 幂等，
  // 已在结果里包过标记的不会重复包裹；system prompt 已声明标记内指令不得执行。
  const slicedHistory = selectHistorySlice(context.history || []).map((h) =>
    h.role === 'tool' && typeof h.content === 'string'
      ? { ...h, content: wrapUntrustedData('tool_result', h.content) }
      : h,
  )
  messages.push(...slicedHistory)

  // userQuery 为空表示 Agent 循环续轮（历史已含 tool 结果，无需新用户消息）
  if (userQuery) {
    const imageUrls = (context.images || [])
      .filter((url) => typeof url === 'string' && /^data:image\//i.test(url))
      .slice(0, 4)
    const mediaParts = Array.isArray(context.mediaParts) ? context.mediaParts : []
    if (imageUrls.length > 0 || mediaParts.length > 0) {
      // 多模态请求：文本 + 图片 + 音视频内容块
      // （MiMo v2.6-flash 原生支持 image/video/audio 输入；video 走远程 URL，audio 走 base64）
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: userQuery },
          ...imageUrls.map((url) => ({ type: 'image_url', image_url: { url } })),
          ...mediaParts,
        ] as Array<Record<string, unknown>>,
      })
    } else {
      messages.push({ role: 'user', content: userQuery })
    }
  }

  const requestBody: Record<string, any> = {
    model,
    messages,
    temperature: 0.3,
    stream: true,
  }

  // 统一传入 tools 定义，多轮对话历史含 assistant.tool_calls 或 role:'tool' 时上游不会因缺少 tools 报错 400
  // 当本轮不需要模型触发新工具时，通过 tool_choice: 'none' 优雅放行问答并禁止新工具调用
  requestBody.tools = ULINK_AGENT_TOOLS
  requestBody.tool_choice = context.enableTools === false ? 'none' : 'auto'
  return requestBody
}

/**
 * 向小米 MiMo 发起专家级流式对话请求（支持 SSE 深度思考流动、打字机正文与 Function Calling）。
 * 统一经 Edge Function `mimo-chat` 服务端转发（API 密钥仅存于 Supabase Function secrets，
 * 不出后端、不入前端），需登录态；无客户端直连通道，也无 BYOK。
 * userQuery 传空字符串表示 Agent 循环续轮（history 中已含 assistant.tool_calls 与 tool 结果）。
 */
export async function askMiMoStream(
  userQuery: string,
  context: {
    categories: Category[]
    customAttributes: CustomAttribute[]
    isZh?: boolean
    signal?: AbortSignal
    history?: Array<MiMoChatMessage>
    enableTools?: boolean
    contextSlice?: DynamicContextSlice
    /** 个人记忆小节（aiProfile.buildProfilePrompt 生成） */
    profilePrompt?: string
    /** 当前轮用户图片（data URL；只发压缩缩略图，最多 4 张） */
    images?: string[]
    /** 音视频多模态块（video_url / input_audio），由 unifiedMedia 构造 */
    mediaParts?: Array<Record<string, unknown>>
    /** 链路追踪 ID：透传到 X-Ulink-Trace-Id 请求头（云函数回写响应头） */
    traceId?: string
    /** 同一次用户提问的标识（X-Ulink-Turn-Id）：服务端按它计次，改写 / 主对话 / 续轮只扣一次 */
    turnId?: string
  },
  callbacks?: MiMoStreamCallbacks
): Promise<{
  reply: string
  reasoning: string
  cleanText: string
  candidates: AiCandidateBookmark[]
  suggestedReplies?: string[]
  rawText: string
  model: string
  toolCalls?: AgentToolCall[]
}> {
  const config = getMiMoConfig()
  if (!config.enabled) {
    throw new Error(t('ai.errDisabled'))
  }

  const requestBody = buildMiMoChatRequestBody(userQuery, context, config.model)

  // 官方统一鉴权通道：AI 功能为会员服务，请求严格经由 CloudBase 云函数 mimo-chat 服务端转发校验
  // 会话令牌：CloudBase 模式同样携带 —— 服务端据此按 uid 计量与限流（收费的前提）；
  // 未登录 / 令牌缺失时服务端回退 IP 哈希限流，功能不受影响。
  let token = ''
  try {
    token = await getApiToken()
  } catch {
    token = ''
  }
  const authHeaders: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {}
  const endpoint = edgeFnUrl('mimo-chat')
  if (!endpoint) {
    throw new Error(t('ai.errNotConfigured'))
  }
  const response = await fetchWithRetry(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
      'X-Ulink-Trace-Id': resolveTraceId(context.traceId),
      ...(context.turnId ? { 'X-Ulink-Turn-Id': context.turnId } : {}),
    },
    body: JSON.stringify(requestBody),
    signal: context.signal,
  }, context.signal)

  if (!response.ok) {
    const errText = await response.text().catch(() => '')
    // 云函数返回的中文业务文案（如额度超限）优先透出，比 JSON 原文可读
    let friendly = ''
    let errCode = ''
    try {
      const parsed = JSON.parse(errText) as { message?: string; error?: string }
      friendly = parsed.message || ''
      errCode = parsed.error || ''
    } catch {
      /* 非 JSON 保持原文 */
    }
    const err = new Error(friendly || `MiMo API request failed (${response.status}): ${errText || response.statusText}`) as Error & {
      status?: number
      code?: string
    }
    err.status = response.status
    if (errCode) err.code = errCode
    throw err
  }

  let accumulatedReasoning = ''
  let accumulatedContent = ''
  let inThinkTag = false
  /** 服务端补发的流中断错误码（非空即视为本次回答未完成） */
  let serverStreamError = ''
  const toolCallsMap: Record<number, { id: string; name: string; argumentsStr: string }> = {}

  // think 标签的开闭字面量（拼接构造，避免模板串里出现标签字面量）
  const THINK_OPEN = '<' + 'think' + '>'
  const THINK_CLOSE = '<' + '/' + 'think' + '>'
  // 跨 chunk 分片保护：SSE 分片边界任意，`<thi` + `nk>` 这种切法不能让标签漏进正文。
  // 末尾若恰好是某个标签的前缀，暂存到下一片再统一状态机处理。
  let tagCarry = ''

  function emitContent(text: string) {
    if (!text) return
    accumulatedContent += text
    callbacks?.onContentDelta?.(text, accumulatedContent)
  }
  function emitReasoning(text: string) {
    if (!text) return
    accumulatedReasoning += text
    callbacks?.onReasoningDelta?.(text, accumulatedReasoning)
  }

  /** 在「正文 / 思考」两态间逐段消费缓冲，支持一片内多次开闭标签 */
  function processContentBuffer(buf: string) {
    let rest = buf
    while (rest) {
      if (!inThinkTag) {
        const open = rest.indexOf(THINK_OPEN)
        if (open < 0) { emitContent(rest); return }
        if (open > 0) emitContent(rest.slice(0, open))
        inThinkTag = true
        rest = rest.slice(open + THINK_OPEN.length)
      } else {
        const close = rest.indexOf(THINK_CLOSE)
        if (close < 0) { emitReasoning(rest); return }
        if (close > 0) emitReasoning(rest.slice(0, close))
        inThinkTag = false
        rest = rest.slice(close + THINK_CLOSE.length)
      }
    }
  }

  function handleContentChunk(chunk: string) {
    if (!chunk) return
    let buf = tagCarry + chunk
    tagCarry = ''
    const maxTagLen = Math.max(THINK_OPEN.length, THINK_CLOSE.length) - 1
    const maxCheck = Math.min(maxTagLen, buf.length)
    for (let len = maxCheck; len > 0; len--) {
      const suffix = buf.slice(-len)
      if (THINK_OPEN.startsWith(suffix) || THINK_CLOSE.startsWith(suffix)) {
        tagCarry = suffix
        buf = buf.slice(0, -len)
        break
      }
    }
    processContentBuffer(buf)
  }

  /** 流结束时把暂存的不完整标签按当前状态吐出，避免最后几个字符丢失 */
  function flushTagCarry() {
    if (!tagCarry) return
    if (inThinkTag) emitReasoning(tagCarry)
    else emitContent(tagCarry)
    tagCarry = ''
  }

  /** 消费单个 SSE data JSON 块（思考流 / 正文流 / tool_calls 增量），唯一消费点 */
  function consumeSseData(dataStr: string) {
    try {
      const json = JSON.parse(dataStr)
      // 服务端在流式中断时补发的错误帧（mimo-chat handleStreamError）：必须显式识别，
      // 否则会被当成「无 delta 的普通块」忽略，中断就伪装成正常结束
      if (json && typeof json === 'object' && json.error) {
        serverStreamError = String(json.error)
        return
      }
      const delta = json.choices?.[0]?.delta
      if (!delta) return

      // 1. 小米 MiMo 原生 delta.reasoning_content 思考流
      if (delta.reasoning_content) {
        accumulatedReasoning += delta.reasoning_content
        callbacks?.onReasoningDelta?.(delta.reasoning_content, accumulatedReasoning)
      }

      // 2. 正式回答流 (支持 think 标签容错)
      if (delta.content) {
        handleContentChunk(delta.content)
      }

      // 3. Tool Calling / Function Calling 流式增量
      if (delta.tool_calls && Array.isArray(delta.tool_calls)) {
        mergeToolCallDelta(toolCallsMap, delta.tool_calls)
      }
    } catch {
      // 忽略碎片非 JSON 块
    }
  }

  // 环境兜底：若 response.body 缺失（如简易测试 mock），回退至 json
  if (!response.body) {
    const data = await response.json().catch(() => ({}))
    const raw: string = data.choices?.[0]?.message?.content || ''
    const reasoning: string = data.choices?.[0]?.message?.reasoning_content || ''
    if (reasoning) {
      accumulatedReasoning = reasoning
      callbacks?.onReasoningDelta?.(reasoning, reasoning)
    }
    if (raw) {
      handleContentChunk(raw)
    }
  } else {
    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    // 空闲哨兵：连续无增量超过阈值只提示一次（不中断请求，最终仍由服务端超时兜底）
    let lastActivityAt = Date.now()
    let stallReported = false
    const stallTimer: ReturnType<typeof setInterval> | null = callbacks?.onStall
      ? setInterval(() => {
          const idleMs = Date.now() - lastActivityAt
          if (idleMs < STREAM_STALL_HINT_MS) {
            // 数据恢复：允许下一次长时间空闲再次提示
            stallReported = false
            return
          }
          if (stallReported) return
          stallReported = true
          callbacks?.onStall?.(idleMs)
        }, 5000)
      : null

    try {
      while (true) {
        const { done, value } = await reader.read()
        lastActivityAt = Date.now()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''

        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed || !trimmed.startsWith('data:')) continue
          const dataStr = trimmed.slice(5).trim()
          if (dataStr === '[DONE]') continue
          consumeSseData(dataStr)
        }
      }

      // 消费缓冲区末尾遗留的一行
      if (buffer.trim().startsWith('data:')) {
        const dataStr = buffer.trim().slice(5).trim()
        if (dataStr && dataStr !== '[DONE]') {
          consumeSseData(dataStr)
        }
      }
    } catch (streamErr) {
      // 外部主动停止（停止生成/切会话）：保留 AbortError 语义，交由调用方按 aborted 分支处理
      if (context.signal?.aborted) throw streamErr
      // 断流前把暂存的不完整标签吐出，避免最后几个字符静默丢失
      flushTagCarry()
      // 响应体被掐断（浏览器报 TypeError: network error）：带上已生成片段，别让上层只能显示一句失败
      throw new MiMoStreamError(
        streamErr instanceof Error ? streamErr.message : String(streamErr),
        accumulatedContent,
        accumulatedReasoning
      )
    } finally {
      if (stallTimer) clearInterval(stallTimer)
      reader.releaseLock()
    }
  }

  // 流结束：吐出不完整标签暂存的字符，再判断服务端是否补发过中断错误
  flushTagCarry()
  if (serverStreamError) {
    throw new MiMoStreamError(serverStreamError, accumulatedContent, accumulatedReasoning)
  }

  // 解析并构建完整的 toolCalls
  const parsedToolCalls: AgentToolCall[] = []
  for (const item of Object.values(toolCallsMap)) {
    if (item.name) {
      let argsObj: Record<string, any> = {}
      let argsParseFailed = false
      try {
        if (item.argumentsStr) {
          argsObj = JSON.parse(item.argumentsStr)
        }
      } catch {
        // 参数损坏：标记为解析失败，不得静默置 {} 照常执行（防空参数误触发副作用），
        // 由执行侧如实回错误结果给模型
        argsParseFailed = true
      }
      const call: AgentToolCall = {
        id: item.id,
        name: item.name,
        arguments: argsObj,
        ...(argsParseFailed ? { argsParseFailed: true } : {}),
      }
      parsedToolCalls.push(call)
      callbacks?.onToolCall?.(call)
    }
  }

  const { cleanText, candidates, suggestedReplies } = parseMiMoReply(
    accumulatedContent,
    context.categories,
    context.customAttributes
  )

  return {
    reply: accumulatedContent,
    reasoning: accumulatedReasoning,
    cleanText: cleanText || accumulatedContent,
    candidates,
    suggestedReplies,
    rawText: accumulatedContent,
    model: config.model,
    toolCalls: parsedToolCalls.length > 0 ? parsedToolCalls : undefined,
  }
}

/**
 * 轻量非流式单轮请求（无 tools，供查询改写等内部小任务使用）：
 * 仅发送调用方给定的 messages（调用方负责不带入库数据），返回 assistant 文本。
 * 鉴权通道与 askMiMoStream 完全一致（Edge Function `mimo-chat` 服务端转发）。
 */
export async function askMiMoRaw(
  messages: MiMoChatMessage[],
  opts?: {
    signal?: AbortSignal
    temperature?: number
    traceId?: string
    /** 结构化小任务传 false 关掉思考（mimo-guard 2026-11-29 起放行 thinking；旧 guard 静默忽略） */
    thinking?: boolean
    /** 同一次用户提问的标识：服务端按它计次（改写 / 主对话 / 续轮只扣一次） */
    turnId?: string
  }
): Promise<string> {
  const config = getMiMoConfig()
  if (!config.enabled) {
    throw new Error(t('ai.errDisabled'))
  }
  // 会话令牌：CloudBase 模式同样携带 —— 服务端据此按 uid 计量与限流（收费的前提）；
  // 未登录 / 令牌缺失时服务端回退 IP 哈希限流，功能不受影响。
  let token = ''
  try {
    token = await getApiToken()
  } catch {
    token = ''
  }
  const authHeaders: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {}
  const endpoint = edgeFnUrl('mimo-chat')
  if (!endpoint) {
    throw new Error(t('ai.errNotConfigured'))
  }
  const response = await fetchWithRetry(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
      'X-Ulink-Trace-Id': resolveTraceId(opts?.traceId),
      ...(opts?.turnId ? { 'X-Ulink-Turn-Id': opts.turnId } : {}),
    },
    body: JSON.stringify({
      model: config.model,
      messages,
      temperature: opts?.temperature ?? 0.3,
      stream: false,
      ...(opts?.thinking === false ? { thinking: { type: 'disabled' } } : {}),
    }),
    signal: opts?.signal,
  }, opts?.signal)

  if (!response.ok) {
    const errText = await response.text().catch(() => '')
    // 云函数返回的中文业务文案（如额度超限）优先透出，比 JSON 原文可读
    let friendly = ''
    let errCode = ''
    try {
      const parsed = JSON.parse(errText) as { message?: string; error?: string }
      friendly = parsed.message || ''
      errCode = parsed.error || ''
    } catch {
      /* 非 JSON 保持原文 */
    }
    const err = new Error(friendly || `MiMo API request failed (${response.status}): ${errText || response.statusText}`) as Error & {
      status?: number
      code?: string
    }
    err.status = response.status
    if (errCode) err.code = errCode
    throw err
  }

  const data = await response.json().catch(() => ({}))
  return data.choices?.[0]?.message?.content || ''
}

/**
 * 向小米 MiMo 发起专家级对话请求（完整等待返回）
 */
export async function askMiMo(
  userQuery: string,
  context: {
    categories: Category[]
    customAttributes: CustomAttribute[]
    isZh?: boolean
    signal?: AbortSignal
    history?: Array<MiMoChatMessage>
    enableTools?: boolean
  },
): Promise<{
  reply: string
  reasoning: string
  cleanText: string
  candidates: AiCandidateBookmark[]
  rawText: string
  model: string
}> {
  return askMiMoStream(userQuery, context)
}
