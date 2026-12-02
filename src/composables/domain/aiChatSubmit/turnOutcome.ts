/**
 * aiChatSubmit/turnOutcome.ts — 助手轮次的结果文案与失败收尾（自 useAiChatSubmit.ts 拆出）
 */
import type { ChatTurn } from '../../../lib/ai/chatSessions.js'
import { notifyAiTrialExhausted } from '../useEntitlement.js'
import type { AiChatEnv } from '../aiChatContract.js'

type Translate = AiChatEnv['t']

/** 检索结果摘要：0 结果时改用空态引导文案，避免「甄选到 0 个」；
 *  全为通用兜底入口时不冒充个性化「甄选」，如实标注非个性化结果 */
export function formatFoundCount(t: Translate, n: number, videoTitle?: string, items?: Array<{ generic?: boolean }>): string {
  if (n <= 0) return t('ai.emptyResultsHint')
  const base = items && items.length > 0 && items.every((c) => c.generic)
    ? t('ai.foundCountFallback', { n })
    : t('ai.foundCountGeneric', { n })
  return videoTitle ? `${videoTitle} (${base})` : base
}

/**
 * 失败收尾（唯一收口点）：复位思考态、保留已生成片段、给出本地化原因。
 * 旧实现只置 loading=false，isThinking 仍为 true → 界面永远停在「正在思考…」；
 * 且把浏览器原始英文异常（如 network error）直接拼进中文提示，用户无法判断发生了什么。
 */
export function markTurnFailed(turn: ChatTurn, err: unknown, t: Translate) {
  turn.loading = false
  turn.isThinking = false
  turn.candidates = []
  const raw = err instanceof Error ? err.message : ''
  const streamErr = err as {
    isStreamError?: boolean
    partialContent?: string
    partialReasoning?: string
    code?: string
    status?: number
  } | null
  if (streamErr?.code === 'ai_trial_exhausted' || streamErr?.status === 402) {
    // 统一处理：归零本地镜像 + 带「升级 PRO」按钮的提示（不再只有一句失败文案）
    try { notifyAiTrialExhausted() } catch { /* ignore in test sandbox */ }
  }
  // 流式中断：已生成的思考/正文一律保留，正文后追加中断说明（可重试补齐）
  if (streamErr?.isStreamError) {
    if (streamErr.partialReasoning) turn.reasoning = streamErr.partialReasoning
    if (streamErr.partialContent && streamErr.partialContent.trim()) {
      turn.content = `${streamErr.partialContent}\n\n${t('ai.streamInterrupted')}`
      return
    }
  }
  // 服务端业务文案（额度超限 / 未配置等）本身已是可读中文，直接透出
  if (raw && /[\u4e00-\u9fa5]/.test(raw)) {
    turn.content = raw
    return
  }
  // 浏览器/传输层异常统一本地化，界面不再出现 network error 之类英文原文
  turn.content =
    streamErr?.isStreamError || /(network|fetch|terminated|aborted|offline|ERR_)/i.test(raw)
      ? t('ai.errNetwork')
      : t('ai.searchFailed')
}
