/**
 * aiChatSubmit/llmBranch.ts — 自然语言主链路：MiMo 流式首轮（Tool Calling）+ Agent 续轮
 * （自 useAiChatSubmit.ts 拆出，行为不变；失败如实报错，绝不伪装离线结果）
 */
import type { Ref, ComputedRef } from 'vue'
import { userGivenTexts } from '../../../lib/ai/urlProvenance.js'
import { askLlmStream, getLlmConfig } from '../../../lib/ai/llmClient.js'
import { replyDisplayContent } from '../../../lib/ai/llmReply.js'
import { updateSession, type AiChatSession, type ChatTurn } from '../../../lib/ai/chatSessions.js'
import { buildProfilePrompt } from '../../../lib/ai/aiProfile.js'
import { buildReplayHistory } from '../../../lib/ai/chatHistoryReplay.js'
import { collectViewContext, collectLibraryContext } from '../../../lib/ai/chatContextSlice.js'
import { isPrivateHost, sanitizeUrlForExternalService } from '../../../lib/ai/urlGuard.js'
import { loadWebsiteOverview } from '../../../lib/ai/websiteOverview.js'
import { buildSendSummary } from '../../../lib/ai/sendSummary.js'
import { createAiAgentToolRunner } from '../useAiChatAgent.js'
import type { AiChatEnv, AiChatUiHooks } from '../aiChatContract.js'
import { retrieveVaultKnowledge } from './vaultRetrieval.js'
import { checkWriteClaim, hasExecutedWrite } from '../../../lib/ai/claimCheck.js'
import { createAgentLoop, executeToolCall, missedWriteCall, CLAIM_REPLAY_MAX } from './agentLoop.js'
import type { BranchOutcome, SubmitRun, ToolResultRecord } from './types.js'

/** 模型接口拒收了请求本身（ai-chat 回 502，错误里带上游状态码 400） */
function isUpstreamBadRequest(err: unknown): boolean {
  const e = err as { status?: number; code?: string } | null
  return e?.status === 502 && /\(400\)/.test(e.code || '')
}

/** 重发前的等待：给上游一点恢复时间 */
const MEDIA_RETRY_DELAY_MS = 1500

/**
 * 带云端素材（音轨、关键帧）的提问被上游打回，值得原样再发一次：同一段素材时好时坏
 * （2026-12-30 实测 56.9 秒视频 3 次里 2 次 502），不是内容本身不合格。
 * 鉴权、限流、体积类状态重发也没用；504 已经等满近两分钟，也不再重发。
 */
function isRetryableMediaFailure(err: unknown, media: SubmitRun['unifiedMedia']): boolean {
  const remote = media.mediaParts?.some((p) => p.type === 'input_audio') || media.images?.some((u) => /^https:/i.test(u))
  const e = err as { status?: number; code?: string } | null
  if (!remote || e?.status !== 502) return false
  const upstream = Number(/\((\d{3})\)/.exec(e.code || '')?.[1] || 0)
  return !upstream || upstream === 400 || upstream === 408 || upstream >= 500
}

export interface LlmBranchDeps extends AiChatEnv {
  isZh: ComputedRef<boolean>
  chatTurns: Ref<ChatTurn[]>
  sessions: Ref<AiChatSession[]>
  currentSessionId: Ref<string>
  persistCurrentSession: () => void
  onTurnsChanged?: AiChatUiHooks['onTurnsChanged']
}

export function createLlmBranch(deps: LlmBranchDeps) {
  const { ds, ui, t, tN, isZh, chatTurns, sessions, currentSessionId, persistCurrentSession, onTurnsChanged } = deps
  const { runAgentFollowUps } = createAgentLoop({ ds, t, isZh, chatTurns, sessions, currentSessionId, onTurnsChanged })

  /** 自然语言：MiMo 流式首轮或网站介绍，必要时进入 Agent 续轮 */
  async function runLlmBranch(run: SubmitRun, websiteUrl?: URL): Promise<BranchOutcome> {
    const { raw, turnId, resolvedCards, assistantTurn, controller, failTurn, onStreamStall } = run
    let { promptWithCards, unifiedMedia } = run
    const userTurn = chatTurns.value.find((turn) => turn.id === turnId + '-user')
    let publicWebsiteUrl: string | undefined
    if (websiteUrl) {
      const host = websiteUrl.hostname.replace(/\.$/, '')
      if (isPrivateHost(host) || (!host.includes('.') && !host.startsWith('['))) {
        assistantTurn.content = t('ai.websitePrivate')
        assistantTurn.loading = false
        if (userTurn) userTurn.promptContent = assistantTurn.content
        return 'stop'
      }
      publicWebsiteUrl = sanitizeUrlForExternalService(websiteUrl.href).split('#', 1)[0]
      if (userTurn) userTurn.promptContent = publicWebsiteUrl
    }
    const llmConf = getLlmConfig()
    let llmSuccess = false
    // 一次用户提交（最多 1 首轮 + 4 续轮 = 5 次 LLM 调用）共用同一个 traceId：
    // 云函数把 X-Ulink-Trace-Id 写进结构化日志并回写响应头，Agent 会话才可串联。
    const requestTraceId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

    if (llmConf.enabled) {
      try {
        let query = promptWithCards
        if (publicWebsiteUrl) {
          const overviewPrompt = await loadWebsiteOverview(publicWebsiteUrl, isZh.value, controller.signal)
          if (controller.signal.aborted) return 'stop'
          if (!overviewPrompt) {
            assistantTurn.content = t('ai.websiteUnreadable')
            assistantTurn.loading = false
            return 'stop'
          }
          query = overviewPrompt
        }
        // 本轮 user 轮不进 history：本轮请求已包含其内容（防双份注入）
        const history = buildReplayHistory(chatTurns.value, {
          excludeIds: new Set([assistantTurn.id, turnId + '-user']),
          isZh: isZh.value,
        })

        let thinkingStartTime = 0

        // 动态情境切片：视图情境在 RAG 的 await 之前读取（与拆分前时序一致），库级情境在其后
        const view = collectViewContext(ds, ui)
        const retrievedVaultKnowledge = websiteUrl ? undefined : await retrieveVaultKnowledge({ ds, isZh: isZh.value }, raw, controller, requestTraceId)
        const library = collectLibraryContext(ds, ui, raw, isZh.value)

        // 请求与发送摘要共用同一对象，保证「披露的即所发」
        const contextSlice = {
          currentCategoryName: view.currentCategoryName,
          focusedGroupName: view.focusedGroupName,
          focusedGroupBookmarks: view.focusedGroupBookmarks,
          selectedBookmarks: view.selectedBookmarks,
          untaggedBookmarks: library.untaggedBookmarks,
          untaggedStats: library.untaggedStats,
          trashedBookmarks: library.trashedBookmarks,
          retrievedVaultKnowledge,
          mentalModelPrompt: library.mentalModelPrompt,
          habitPrompt: library.habitPrompt,
          attachedCards: resolvedCards.map((c) => ({
            type: c.type,
            title: c.title,
            url: c.url,
          })),
        }

        // 个人记忆小节（只读参考非指令）：显式记忆与长期偏好，约 500 tokens 截断
        const profilePrompt = buildProfilePrompt(550, isZh.value)

        // 发送前透明摘要：如实记录本次实际发给 AI 的数据构成（条数/字段/截断情况），
        // 挂在用户气泡下可展开查看（隐私透明）。历史裁剪与系统提示词口径均与请求一致。
        const recordSendSummary = () => {
          if (!userTurn) return
          userTurn.sendSummary = buildSendSummary({
            categories: ds.categories,
            customAttributes: ds.customAttributes,
            contextSlice,
            focusedGroupTotal: view.focusedGroupTotal,
            selectedTotal: view.selectedTotal,
            history,
            userPrompt: query,
            profilePrompt,
            // 多模态载荷过去完全没进「披露的即所发」统计
            mediaPartsCount: (unifiedMedia.images?.length || 0) + (unifiedMedia.mediaParts?.length || 0),
            // 与实际发送的媒体块同源：图片 data URL / 音视频 part 的序列化体积
            mediaChars:
              JSON.stringify(unifiedMedia.images || []).length + JSON.stringify(unifiedMedia.mediaParts || []).length,
          })
        }
        recordSendSummary()

        // 已预读网页的介绍轮只生成说明与卡片，其余首轮由模型选择工具。
        const askFirstRound = () => askLlmStream(
          query,
          {
            categories: ds.categories,
            customAttributes: ds.customAttributes,
            isZh: isZh.value,
            signal: controller.signal,
            enableTools: websiteUrl ? false : undefined,
            history,
            contextSlice,
            profilePrompt,
            images: unifiedMedia.images,
            mediaParts: unifiedMedia.mediaParts,
            traceId: requestTraceId,
            turnId: requestTraceId,
          },
          {
            onReasoningDelta(_delta, accumulatedReasoning) {
              if (controller.signal.aborted) return
              if (!thinkingStartTime) {
                thinkingStartTime = Date.now()
                assistantTurn.isThinking = true
                assistantTurn._thinkingOpen = true
              }
              assistantTurn.reasoning = accumulatedReasoning
              onTurnsChanged?.('stream')
            },
            onContentDelta(_delta, accumulatedContent) {
              if (controller.signal.aborted) return
              if (assistantTurn.isThinking) {
                assistantTurn.isThinking = false
                assistantTurn.reasoningTimeMs = Date.now() - (thinkingStartTime || Date.now())
                // 正式回答开始流出时，默认折叠思考过程，让出核心视线（用户可随时点击展开）
                assistantTurn._thinkingOpen = false
              }
              assistantTurn.content = accumulatedContent
              onTurnsChanged?.('stream')
            },
            onStall: onStreamStall,
          },
        )
        // 服务端回 502 前已退还次数；重发沿用同一 turnId 与同样的内容，整句话仍只扣一次
        const askWithRetry = async () => {
          try {
            return await askFirstRound()
          } catch (err) {
            if (controller.signal.aborted || !isRetryableMediaFailure(err, unifiedMedia)) throw err
            console.warn('[ulink AI] media request failed, retrying once:', err)
            assistantTurn._progressText = t('ai.mediaRetrying')
            try {
              await new Promise((r) => setTimeout(r, MEDIA_RETRY_DELAY_MS))
              controller.signal.throwIfAborted()
              return await askFirstRound()
            } finally {
              assistantTurn._progressText = undefined
            }
          }
        }
        let llmRes: Awaited<ReturnType<typeof askLlmStream>>
        try {
          llmRes = await askWithRetry()
        } catch (firstErr) {
          if (!run.degradeVideo || controller.signal.aborted || !isUpstreamBadRequest(firstErr)) throw firstErr
          // 整段视频被上游拒收：拆成音轨和画面重发一次（同一 turnId，失败那次不计次数）
          const next = await run.degradeVideo()
          if (controller.signal.aborted) return 'stop'
          ;({ unifiedMedia, promptWithCards } = next)
          Object.assign(run, next)
          query = promptWithCards
          if (userTurn) userTurn.promptContent = promptWithCards
          recordSendSummary()
          llmRes = await askWithRetry()
        }

        if (controller.signal.aborted) return 'stop'
        // MiMo 响应已成功落地：此后（工具链/持久化）异常不得再落入本地兜底改写结果，
        // 否则会把已发生副作用的工具链掩盖成「本地甄选」结果
        llmSuccess = true
        assistantTurn.loading = false
        assistantTurn.isThinking = false
        if (thinkingStartTime && !assistantTurn.reasoningTimeMs) {
          assistantTurn.reasoningTimeMs = Date.now() - thinkingStartTime
        }
        // 保留卡片块：卡片留在模型写它的位置，不再在收尾时整体跳到回复末尾
        assistantTurn.content = replyDisplayContent(llmRes.reply, llmRes.cleanText)
        assistantTurn.reasoning = llmRes.reasoning || assistantTurn.reasoning
        assistantTurn.candidates = llmRes.candidates
        if (llmRes.suggestedReplies?.length) {
          assistantTurn.suggestedReplies = llmRes.suggestedReplies
        }
        assistantTurn.steps = []

        // 兜底 A：模型只输出思考、不给正文（长 reasoning 后收束失败）时不得留白
        if ((websiteUrl || !llmRes.toolCalls?.length) && !assistantTurn.content.trim()) {
          assistantTurn.content = t('ai.emptyReply')
        }

        // Agent 工具执行器：首轮与续轮共用同一分发（单一分发点，防多轮复刻同类分支）
        const runner = createAiAgentToolRunner({
          ds, ui, t, tN, turnId: requestTraceId, userText: raw,
          userTexts: userGivenTexts(chatTurns.value),
        })

        const turnIndex = chatTurns.value.findIndex((x) => x.id === assistantTurn.id)
        const previousTurnWrote = hasExecutedWrite(
          chatTurns.value.slice(0, Math.max(0, turnIndex)).reverse().find((x) => x.role === 'assistant')?.toolResults,
        )

        // 若大模型自主触发了标准 Tool Calling，即刻调度并挂载行动卡片
        if (!websiteUrl && llmRes.toolCalls?.length) {
          // 工具调用流已触发：清空首轮预发言草稿，避免续轮流式输出时突兀覆盖闪烁
          assistantTurn.content = ''
          const toolResults: ToolResultRecord[] = []
          for (const call of llmRes.toolCalls) {
            // 「停止生成」后不再执行后续工具副作用（已执行的照常持久化）
            if (controller.signal.aborted) break
            toolResults.push(await executeToolCall(t, assistantTurn, controller, runner, call))
          }

          // 持久化到会话轮次：多轮对话还原 assistant→tool→assistant 协议链用。
          // 仅持久化真实执行过的调用，中止后未执行的不得混入协议链（否则 tool_calls 与 tool 结果数量不匹配）
          const executedCalls = llmRes.toolCalls.slice(0, toolResults.length)
          assistantTurn.preToolContent = llmRes.reply || ''
          assistantTurn.toolCalls = executedCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments }))
          assistantTurn.toolResults = toolResults.map((r) => ({
            toolCallId: r.id,
            name: r.name,
            resultText: r.resultText,
            status: r.status,
          }))
          sessions.value = updateSession(currentSessionId.value, chatTurns.value)

          // 已中止：不再续轮，但已执行工具的真实结果已持久化
          if (controller.signal.aborted) {
            assistantTurn.loading = false
            return 'stop'
          }

          const followUps = await runAgentFollowUps(
            run,
            { calls: llmRes.toolCalls, results: toolResults, reply: llmRes.reply || '' },
            { history, contextSlice, profilePrompt, requestTraceId, runner, previousTurnWrote },
          )
          if (followUps === 'stop') return 'stop'
        } else if (!websiteUrl && checkWriteClaim({ userText: raw, reply: llmRes.reply || '', previousTurnWrote })) {
          // 一个工具都没调就说「已保存」：先如实标注，再让模型补调用一次。
          // 标注先落在正文里，补调用期间断网或停止，留下的也不是假话；新回复到了会整段替换。
          assistantTurn.content += `\n\n${t('ai.writeNotApplied')}`
          assistantTurn.steps.push({ text: t('ai.writeRetryStep'), done: true })
          assistantTurn.toolCalls = []
          assistantTurn.toolResults = []
          const followUps = await runAgentFollowUps(
            run,
            { ...missedWriteCall(isZh.value), reply: (llmRes.reply || '').slice(0, CLAIM_REPLAY_MAX) },
            { history, contextSlice, profilePrompt, requestTraceId, runner, previousTurnWrote },
          )
          if (followUps === 'stop') return 'stop'
        }

        persistCurrentSession()
      } catch (llmErr: unknown) {
        if (controller.signal.aborted) return 'stop'
        // 仅 MiMo 请求本身失败才处理；工具链异常已在上游如实回传，不落兜底
        if (llmSuccess) {
          console.warn('[ulink AI] post-response processing failed:', llmErr)
          assistantTurn.loading = false
          assistantTurn.isThinking = false
          if (!assistantTurn.content) assistantTurn.content = t('ai.searchFailed')
          return 'stop'
        }
        console.warn('[ulink AI] MiMo API call failed:', llmErr)
        // 统一失败收口：复位思考态 + 保留流式中断前已生成的内容 + 本地化原因
        failTurn(llmErr)
      }
    } else {
      failTurn(new Error(t('ai.errDisabled')))
    }

    // 彻底废除保底假回复：AI 请求失败如实报错，绝不伪装成离线甄选搜索
    if (!llmSuccess) {
      assistantTurn.loading = false
      assistantTurn.isThinking = false
      assistantTurn.candidates = []
      if (!assistantTurn.content) {
        assistantTurn.content = t('ai.searchFailed')
      }
    }
    return 'continue'
  }

  return { runLlmBranch }
}
