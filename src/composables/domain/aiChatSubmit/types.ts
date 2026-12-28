/**
 * aiChatSubmit/types.ts — 一次 AI 提交在各分支间共享的类型（自 useAiChatSubmit.ts 拆出）
 */
import type { askLlmStream } from '../../../lib/ai/llmClient.js'
import type { ChatTurn } from '../../../lib/ai/chatSessions.js'
import type { ResolvedCardContext } from '../../../lib/ai/cardReader.js'
import type { ToolExecStatus } from '../../../lib/ai/toolResult.js'
import type { createAiAgentToolRunner } from '../useAiChatAgent.js'

export type AskLlmContext = Parameters<typeof askLlmStream>[1]
export type LlmToolCall = NonNullable<Awaited<ReturnType<typeof askLlmStream>>['toolCalls']>[number]
export type AgentToolRunner = ReturnType<typeof createAiAgentToolRunner>

/** 单次工具执行结果（首轮与续轮同形） */
export interface ToolResultRecord {
  id: string
  name: string
  resultText: string
  status: ToolExecStatus
}

/** 统一媒体预处理产物（图片直接看 / 音视频 part / ASR·OCR 附加提示） */
export interface UnifiedMediaPayload {
  images: string[]
  mediaParts: Array<Record<string, unknown>>
  extraPrompt: string
  /** 有视频是整段直传的 */
  directVideo?: boolean
}

/**
 * 一次提交在各分支间共享的只读上下文。
 * assistantTurn 必须是 reactive 代理（流式写入经代理才能驱动 ChatStream 更新）。
 */
export interface SubmitRun {
  raw: string
  promptWithCards: string
  turnId: string
  resolvedCards: ResolvedCardContext[]
  /** 本次提问附加了文件 */
  hasFiles: boolean
  unifiedMedia: UnifiedMediaPayload
  /** 整段直传的视频被上游拒收时：改为端侧拆解，返回新的媒体与提示词 */
  degradeVideo?: () => Promise<{ unifiedMedia: UnifiedMediaPayload; promptWithCards: string }>
  assistantTurn: ChatTurn
  controller: AbortController
  failTurn: (err: unknown) => void
  onStreamStall: (idleMs: number) => void
}

/** 分支结果：stop = 已中止或已自行收尾（跳过卡片/预判挂载）；continue = 交回统一收尾 */
export type BranchOutcome = 'stop' | 'continue'
