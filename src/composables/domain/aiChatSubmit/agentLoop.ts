/**
 * aiChatSubmit/agentLoop.ts — Agent 工具执行与多步续轮（自 useAiChatSubmit.ts 拆出，行为不变）
 */
import type { Ref, ComputedRef } from 'vue'
import { askLlmStream, sanitizeToolResult, type LlmChatMessage } from '../../../lib/ai/llmClient.js'
import { replyDisplayContent } from '../../../lib/ai/llmReply.js'
import { pickImageUrls } from '../../../lib/ai/imageParts.js'
import { updateSession, type AiChatSession, type ChatTurn } from '../../../lib/ai/chatSessions.js'
import { inferToolExecStatus, formatToolResultForModel, allResultsHitlGated } from '../../../lib/ai/toolResult.js'
import { checkWriteClaim } from '../../../lib/ai/claimCheck.js'
import type { AiChatEnv, AiChatUiHooks } from '../aiChatContract.js'
import type { AgentToolRunner, AskLlmContext, BranchOutcome, LlmToolCall, SubmitRun, ToolResultRecord } from './types.js'

/**
 * 执行单个工具调用并推断语义状态（首轮与续轮共用；原先两处逐字复制）。
 * 单工具异常如实回传错误结果（role:'tool'），不冒充成功、不落入本地兜底改写。
 */
export async function executeToolCall(
  t: AiChatEnv['t'],
  assistantTurn: ChatTurn,
  controller: AbortController,
  runner: AgentToolRunner,
  call: LlmToolCall,
): Promise<ToolResultRecord> {
  const steps = (assistantTurn.steps ||= [])
  steps.push({ text: t('ai.toolCallStep', { name: call.name }), done: true })
  let resultText: string
  let threw = false
  try {
    resultText = await runner(assistantTurn, controller, call)
  } catch (toolErr) {
    console.warn('[ulink AI] tool execution failed:', toolErr)
    threw = true
    resultText = t('ai.toolResultError', { name: call.name })
    steps.push({ text: resultText, done: false })
  }
  // 语义状态：多数工具只生成 HITL 待确认卡片，不能让模型误以为「已办成」。
  // notExecutedTexts 用 t() 现算，避免依赖具体语言包字面量。
  const status = inferToolExecStatus({
    name: call.name,
    args: call.arguments,
    argsParseFailed: call.argsParseFailed,
    resultText,
    threw,
    notExecutedTexts: [
      t('ai.toolResultArgsInvalid', { name: call.name }),
      t('ai.toolResultArgsRejected', { name: call.name }),
      t('ai.toolResultNotExecuted', { name: call.name }),
      t('ai.toolResultUnknown', { name: call.name }),
    ],
  })
  return { id: call.id, name: call.name, resultText, status }
}

/**
 * 首轮 user 消息由 askLlmStream 组装成「文本 + image_url + mediaParts」多模态 content；
 * 续轮若只补回纯文本，模型从第 2 次 LLM 调用起就看不到图片/音视频。这里按首轮同口径重构。
 */
export function buildMultimodalUserContent(run: SubmitRun): LlmChatMessage['content'] {
  const roundImageUrls = pickImageUrls(run.unifiedMedia.images)
  const roundMediaParts = Array.isArray(run.unifiedMedia.mediaParts) ? run.unifiedMedia.mediaParts : []
  const imageParts: Array<Record<string, unknown>> = roundImageUrls.map((url) => ({
    type: 'image_url',
    image_url: { url },
  }))
  if (imageParts.length === 0 && roundMediaParts.length === 0) return run.promptWithCards
  return [{ type: 'text', text: run.promptWithCards }, ...imageParts, ...roundMediaParts]
}

/**
 * 模型没调工具就说「已保存」时，补一条「调用未执行」的结果让它重来。
 * 必须以 role:'tool' 收尾：服务端按最后一条消息归类，换成新的 user 消息会被当成另一个提问再扣一次
 * （cloudbase/_shared/turn-billing.ts）。只写事实、不写指令：工具结果在提示词里属于不可信内容。
 * 这条调用是程序补的，不写进会话的 toolCalls。
 */
export function missedWriteCall(isZh: boolean): { calls: LlmToolCall[]; results: ToolResultRecord[] } {
  const id = `call_check_${Date.now().toString(36)}`
  return {
    calls: [{ id, name: 'manage_bookmarks', arguments: {} }],
    results: [{
      id,
      name: 'manage_bookmarks',
      status: 'not_executed',
      resultText: isZh
        ? '未执行：缺少 action、url、title 等参数。本轮没有任何写操作落地，书签、分类、标签和笔记组都没有变化，用户的要求还没有完成。'
        : 'Not executed: action, url, title and other arguments are missing. No write has been applied in this turn; bookmarks, categories, tags and workspaces are unchanged, and the user\'s request is still unfinished.',
    }],
  }
}

/** 补发时带回的原回复上限：chat-guard 单条 4000 字 */
export const CLAIM_REPLAY_MAX = 2000

export interface AgentLoopDeps extends Pick<AiChatEnv, 'ds' | 't'> {
  isZh: ComputedRef<boolean>
  chatTurns: Ref<ChatTurn[]>
  sessions: Ref<AiChatSession[]>
  currentSessionId: Ref<string>
  onTurnsChanged?: AiChatUiHooks['onTurnsChanged']
}

export function createAgentLoop({ ds, t, isZh, chatTurns, sessions, currentSessionId, onTurnsChanged }: AgentLoopDeps) {
  /**
   * 真 Agent 多步循环：首轮工具结果以 role:'tool' 回传后继续放开 Tool Calling，
   * 模型可自主串联多步工具链（如体检 → 收件箱清零 → 建工作台），直至收束结论或达到轮次上限。
   */
  async function runAgentFollowUps(
    run: SubmitRun,
    first: { calls: LlmToolCall[]; results: ToolResultRecord[]; reply: string },
    shared: {
      history: LlmChatMessage[]
      contextSlice: AskLlmContext['contextSlice']
      profilePrompt: string
      requestTraceId: string
      runner: AgentToolRunner
      previousTurnWrote?: boolean
    },
  ): Promise<BranchOutcome> {
    const { assistantTurn, controller, onStreamStall } = run
    const MAX_AGENT_ROUNDS = 4
    const roundHistory: LlmChatMessage[] = [
      ...shared.history,
      { role: 'user', content: buildMultimodalUserContent(run) },
    ]
    let pendingCalls = first.calls
    let pendingResults = first.results
    let pendingReply = first.reply
    let followUpDone = false
    // 首轮就是补调用时，不再补第二次
    let nudged = first.results.some((r) => r.id.startsWith('call_check_'))
    const checkClaim = (reply: string) => checkWriteClaim({
      userText: run.raw,
      reply,
      results: assistantTurn.toolResults,
      previousTurnWrote: shared.previousTurnWrote,
    })

    // 本轮工具全被确认门槛拦下（只出了确认卡）：续轮只会说「请点卡片确认」，
    // 却要多等一次首字、多扣一次 AI 次数 —— 直接固定提示收束（2026-11-29 审计）
    const skipFollowUp = allResultsHitlGated(first.results)
    if (skipFollowUp) assistantTurn.content = t('ai.hitlAwaitConfirm')

    for (let round = 0; !skipFollowUp && round < MAX_AGENT_ROUNDS && !controller.signal.aborted; round++) {
      // 本轮协议链：assistant(tool_calls) → tool(逐条结果)
      roundHistory.push({
        role: 'assistant',
        content: pendingReply,
        tool_calls: pendingCalls.map((c) => ({
          id: c.id,
          type: 'function' as const,
          function: { name: c.name, arguments: JSON.stringify(c.arguments || {}) },
        })),
      })
      for (const r of pendingResults) {
        roundHistory.push({
          role: 'tool',
          tool_call_id: r.id,
          // 状态标记必须在脱敏/限长之后拼，保证不被截断；模型据此区分
          // 「卡片已生成但未确认」与「操作已真实落地」。
          content: formatToolResultForModel(sanitizeToolResult(r.resultText), r.status, isZh.value),
        })
      }

      // 最后一轮强制收束为纯文本结论，保证必有最终答复
      const isLastRound = round === MAX_AGENT_ROUNDS - 1
      try {
        const followUpRes = await askLlmStream(
          '',
          {
            categories: ds.categories,
            customAttributes: ds.customAttributes,
            isZh: isZh.value,
            signal: controller.signal,
            history: roundHistory,
            enableTools: !isLastRound,
            // 续轮必须与首轮看到同一份动态情境，否则第 2 步起 Agent 在
            // 「失忆」状态下继续操作书签库（且 system prompt 前后不一致）。
            contextSlice: shared.contextSlice,
            profilePrompt: shared.profilePrompt,
            traceId: shared.requestTraceId,
            turnId: shared.requestTraceId,
          },
          {
            onContentDelta(_delta, accumulatedContent) {
              if (controller.signal.aborted) return
              assistantTurn.content = accumulatedContent
              onTurnsChanged?.('stream')
            },
            onStall: onStreamStall,
          },
        )
        if (controller.signal.aborted) return 'stop'
        followUpDone = true
        if (followUpRes.reply.trim()) {
          assistantTurn.content = replyDisplayContent(followUpRes.reply, followUpRes.cleanText)
          assistantTurn.candidates = followUpRes.candidates?.length ? followUpRes.candidates : assistantTurn.candidates
        }
        if (followUpRes.suggestedReplies?.length) {
          assistantTurn.suggestedReplies = followUpRes.suggestedReplies
        }

        // 模型不再请求工具：多步链收束
        if (!followUpRes.toolCalls?.length) {
          const claim = checkClaim(followUpRes.reply)
          if (!claim) break
          assistantTurn.content += `\n\n${t('ai.writeNotApplied')}`
          // 下一轮若已是禁用工具的收束轮，补了也调不了
          if (claim !== 'retry' || nudged || round + 1 >= MAX_AGENT_ROUNDS - 1) break
          nudged = true
          ;(assistantTurn.steps ||= []).push({ text: t('ai.writeRetryStep'), done: true })
          const missed = missedWriteCall(isZh.value)
          pendingCalls = missed.calls
          pendingResults = missed.results
          pendingReply = followUpRes.reply.slice(0, CLAIM_REPLAY_MAX)
          continue
        }

        // 模型继续请求工具：执行后下一轮以 role:'tool' 回传，形成完整多步链
        pendingCalls = followUpRes.toolCalls
        pendingReply = followUpRes.reply || ''
        // 补调用真的发出来了：上一版「没有改动」的标注作废，不能留到操作完成之后
        if (nudged && !pendingReply.trim()) assistantTurn.content = ''
        pendingResults = []
        for (const call of followUpRes.toolCalls) {
          // 「停止生成」后不再执行后续工具副作用（与首轮一致；已执行的照常持久化）
          if (controller.signal.aborted) break
          const result = await executeToolCall(t, assistantTurn, controller, shared.runner, call)
          pendingResults.push(result)
          // 多轮工具链累积持久化：多轮对话回放 assistant→tool 协议链不失忆
          if (assistantTurn.toolCalls && assistantTurn.toolResults) {
            assistantTurn.toolCalls.push({ id: call.id, name: call.name, arguments: call.arguments })
            assistantTurn.toolResults.push({
              toolCallId: call.id,
              name: call.name,
              resultText: result.resultText,
              status: result.status,
            })
          }
        }
        sessions.value = updateSession(currentSessionId.value, chatTurns.value)
        if (controller.signal.aborted) {
          assistantTurn.loading = false
          return 'stop'
        }
      } catch (followUpErr: unknown) {
        // 续轮失败不覆盖前面已执行的真实结果，仅记录并收束
        console.warn('[ulink AI] tool result follow-up failed:', followUpErr)
        break
      }
    }
    if (followUpDone && assistantTurn.toolResults?.length) (assistantTurn.steps ||= []).push({ text: t('ai.toolFollowUpStep'), done: true })
    // 兜底 B：工具确实执行了（有真实副作用），但模型没能给出总结时也不能留白，
    // 否则用户既看不到结果说明、也不知道刚才改了什么。提示里给出撤销入口。
    if (!assistantTurn.content.trim()) {
      assistantTurn.content = t('ai.emptyReplyAfterTools')
    }
    return 'continue'
  }

  return { runAgentFollowUps }
}
