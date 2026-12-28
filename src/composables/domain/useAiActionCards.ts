/**
 * useAiActionCards.ts — 行动卡片（Action Card）回写执行（自 useAiChat.ts 纯搬运拆出）
 * 职责：
 * 1. 行动卡片执行（handleActionCardClick 全部分支：查重合并/回收站清空/收件箱清零/
 *    应用聚类/装配工作台/死链治愈/虚拟演练草稿应用/任务规划流水线执行）；
 * 2. 候选多选微操（初始化/勾选/全选/计数）；
 * 3. 虚拟演练草稿微操（单项切换/全选切换）；
 * 4. 任务规划流水线调度（单步触发/全量流式调度）；
 * 5. 卡片导航（getActionCardNavTarget / navigateToActionTarget）与域名格式化。
 * 共享状态由 useAiChat Facade 显式注入，行为与拆分前逐字一致。
 */
import { toast } from '../../lib/toast.js'
import { executeConfirmedDestructiveTool } from './useAiChatAgent.js'
import { DYNAMIC_NOT_EXECUTED_PREFIX, NOT_EXECUTED_TEXT_PREFIXES } from '../../lib/ai/toolResult.js'
import {
  dispatchSiteCommand,
  mergeDuplicateBookmarks,
  applyInboxZeroClustering,
  createTopicWorkspace,
  healDeadlink,
  batchTagBookmarks,
} from '../../lib/ai/siteCommander.js'
import { updateSession, type ChatTurn, type ChatActionCard } from '../../lib/ai/chatSessions.js'
import { applyDraftDiff, type DraftDiffPayload } from '../../lib/ai/draftDiff.js'
import { executeDagStep, executeAllDagSteps, type TaskDagPlan } from '../../lib/ai/taskPlanner.js'
import { useAppStore } from '../../stores/app.js'
import type { AiActionCardCandidate, AiCandidateBookmark } from '../../types/ai.js'
import type { AiChatEnv, AiChatSessionPort, AiChatUiHooks } from './aiChatContract.js'
import type { TaskDagStep } from '../../lib/ai/taskPlanner.js'

type ActionCardCandidate = AiActionCardCandidate

/** 本层依赖的共享状态与回调（由 useAiChat Facade 注入；分组契约见 aiChatContract.ts） */
export type AiActionCardsContext = AiChatEnv &
  Pick<AiChatSessionPort, 'chatTurns' | 'sessions' | 'currentSessionId'> &
  Pick<AiChatUiHooks, 'onTurnsChanged'>

/** batch_tag_bookmarks 条目（DAG 步骤参数与卡片 payload 同形） */
type BatchTagItem = Parameters<typeof batchTagBookmarks>[0][number]

/** 卡片 payload 的已知字段（payload 本身是 Record<string, unknown>，按需窄化读取） */
interface ActionCardPayloadShape {
  createdGid?: string
  candidates?: ActionCardCandidate[]
  diffPayload?: DraftDiffPayload
  plan?: TaskDagPlan
  topic?: string
  targetCatId?: string
  deadBmId?: string
  replacement?: AiCandidateBookmark
  items?: BatchTagItem[]
  toolCall?: { name: string; arguments?: Record<string, unknown> }
}

function payloadOf(card: ChatActionCard): ActionCardPayloadShape {
  return (card.payload ?? {}) as ActionCardPayloadShape
}

/** 读取 DAG 步骤 / 卡片 payload 里的 items 数组（非数组一律视为空） */
function readBatchTagItems(args: unknown): BatchTagItem[] {
  const items = (args as { items?: unknown } | null | undefined)?.items
  return Array.isArray(items) ? (items as BatchTagItem[]) : []
}

function resolveAppStore() {
  try {
    if (typeof useAppStore === 'function') return useAppStore()
  } catch {
    // 兼容部分仅 mock 了 saveAppData 的测试沙箱
  }
  return { save: () => {} } as unknown as ReturnType<typeof useAppStore>
}

export function useAiActionCards(context: AiActionCardsContext) {
  const { ds, ui, chatTurns, sessions, currentSessionId, t, tN, onTurnsChanged } = context
  const app = resolveAppStore()

  function getActionCardNavTarget(card: ChatActionCard): string | null {
    if (card.resultGid && ds.groupMap[card.resultGid]) {
      return card.resultGid
    }
    const payloadGid = payloadOf(card).createdGid
    if (payloadGid && ds.groupMap[payloadGid]) {
      return payloadGid
    }
    return null
  }

  function navigateToActionTarget(card: ChatActionCard) {
    const gid = getActionCardNavTarget(card)
    if (!gid) return
    const group = ds.groupMap[gid]
    if (group) {
      if (group.categoryId) {
        ui.curCat = group.categoryId
      }
      ui.focusedGroupId = group.id
      ui.activeView = 'bookmarks'
      if (typeof window !== 'undefined' && window.innerWidth < 768) {
        ui.panels.detail = false
      }
    }
  }

  function getCardCandidateList(card: ChatActionCard): ActionCardCandidate[] {
    const candidates = payloadOf(card).candidates
    return Array.isArray(candidates) ? candidates : []
  }

  /**
   * 当前勾选集合（纯读）：未初始化即「默认全选」。
   * 旧实现在 isCandidateSelected / getSelectedCandidateCount 里顺手写 selectedCandidateUrls，
   * 这两个函数在模板渲染期被调用 → 渲染期写响应式状态（自激更新 + 隐含依赖）。
   * 现在查询侧只推导，真正落盘由命令侧（toggle / 执行）经 initCardCandidateSelection 完成。
   */
  function selectedUrlsOf(card: ChatActionCard): string[] {
    return card.selectedCandidateUrls ?? getCardCandidateList(card).map((c) => c.url).filter(Boolean)
  }

  /** 命令侧：首次改动勾选前把「默认全选」物化到卡片上 */
  function initCardCandidateSelection(card: ChatActionCard) {
    if (!card.selectedCandidateUrls) {
      card.selectedCandidateUrls = selectedUrlsOf(card)
    }
  }

  function isCandidateSelected(card: ChatActionCard, url: string): boolean {
    return selectedUrlsOf(card).includes(url)
  }

  function getSelectedCandidateCount(card: ChatActionCard): number {
    return selectedUrlsOf(card).length
  }

  function isAllCandidatesSelected(card: ChatActionCard): boolean {
    const all = getCardCandidateList(card)
    if (all.length === 0) return false
    return getSelectedCandidateCount(card) === all.length
  }

  function toggleCandidateSelection(card: ChatActionCard, url: string) {
    if (card.completed || card.executing) return
    initCardCandidateSelection(card)
    const current = card.selectedCandidateUrls || []
    if (current.includes(url)) {
      card.selectedCandidateUrls = current.filter((u) => u !== url)
    } else {
      card.selectedCandidateUrls = [...current, url]
    }
  }

  function toggleSelectAllCandidates(card: ChatActionCard) {
    if (card.completed || card.executing) return
    const all = getCardCandidateList(card)
    if (isAllCandidatesSelected(card)) {
      card.selectedCandidateUrls = []
    } else {
      card.selectedCandidateUrls = all.map((c) => c.url).filter(Boolean)
    }
  }

  function formatDomain(url: string): string {
    try {
      return new URL(url).hostname.replace(/^www\./, '')
    } catch {
      return url.slice(0, 20)
    }
  }

  // ── 虚拟演练草稿层辅助 ──
  function getDiffPayload(card: ChatActionCard): DraftDiffPayload | null {
    return payloadOf(card).diffPayload || null
  }

  function toggleDiffItemSelection(card: ChatActionCard, itemId: string) {
    if (card.completed || card.executing) return
    const diff = getDiffPayload(card)
    if (!diff) return
    const item = diff.items.find((i) => i.id === itemId)
    if (item) {
      item.selected = !item.selected
    }
  }

  function toggleSelectAllDiffItems(card: ChatActionCard) {
    if (card.completed || card.executing) return
    const diff = getDiffPayload(card)
    if (!diff || diff.items.length === 0) return
    const allSelected = diff.items.every((i) => i.selected)
    for (const item of diff.items) {
      item.selected = !allSelected
    }
  }

  // ── 任务规划流水线辅助 ──
  function getDagPlan(card: ChatActionCard): TaskDagPlan | null {
    return payloadOf(card).plan || null
  }

  /** DAG 步骤执行器（单步触发与全量调度共用一份分发，原先两处逐字复制） */
  async function runDagStepAction(step: TaskDagStep): Promise<{ success: boolean; output: string }> {
    if (step.actionName === 'audit_vault') {
      const res = await dispatchSiteCommand('/health', { ds, ui, app })
      return { success: true, output: res.reply }
    } else if (step.actionName === 'inbox_zero') {
      const res = await applyInboxZeroClustering({ ds, ui, app })
      // 真有归类落盘，或未分类本就清零，才算这一步成功；取消 / 一项没动但仍有剩余 → 如实判失败
      const ok = res.movedCount > 0 || res.nestedCount > 0 || res.remaining === 0
      return { success: ok, output: res.message }
    } else if (step.actionName === 'merge_duplicates') {
      const res = await mergeDuplicateBookmarks({ ds, ui, app })
      const ok = res.mergedCount > 0 || !res.message.includes('取消')
      return { success: ok, output: res.message }
    } else if (step.actionName === 'batch_tag_bookmarks') {
      const res = await batchTagBookmarks(readBatchTagItems(step.actionArgs), { ds, ui, app })
      return { success: res.success, output: res.message }
    }
    return { success: true, output: t('ai.dagStepSuccess') }
  }

  async function runSingleDagStep(card: ChatActionCard, stepId: string) {
    const plan = getDagPlan(card)
    if (!plan || card.completed || card.executing) return
    // 捕获执行开始时的会话：await 期间用户可能切换会话，结果必须写回原会话
    const sessionIdAtStart = currentSessionId.value
    const turnsAtStart = chatTurns.value
    const persistTurns = () => { sessions.value = updateSession(sessionIdAtStart, turnsAtStart) }
    card.executing = true
    try {
      await executeDagStep(plan, stepId, runDagStepAction)
      if (plan.status === 'completed') {
        card.completed = true
      }
    } finally {
      card.executing = false
      persistTurns()
      onTurnsChanged?.('action')
    }
  }

  async function handleActionCardClick(card: ChatActionCard, _turn: ChatTurn) {
    if (card.completed || card.executing) return
    // 捕获执行开始时的会话：确认弹窗/网络等待期间切换会话时，结果必须回写原会话，
    // 不能 push 到切换后的 chatTurns 并被 updateSession 持久化到错误的会话。
    const sessionIdAtStart = currentSessionId.value
    const turnsAtStart = chatTurns.value
    const persistTurns = () => { sessions.value = updateSession(sessionIdAtStart, turnsAtStart) }
    const candidatesInCard = getCardCandidateList(card)
    if (
      card.actionName === 'create_topic_workspace' &&
      candidatesInCard.length > 0 &&
      getSelectedCandidateCount(card) === 0
    ) {
      toast(t('ai.noCandidatesSelected'), false)
      return
    }
    card.executing = true
    try {
      if (card.type === 'draft_diff' || card.actionName === 'apply_inbox_zero_diff' || card.actionName === 'apply_dedup_diff') {
        const payload = getDiffPayload(card)
        if (payload) {
          const res = await applyDraftDiff(payload, { ds, app })
          card.completed = true
          toast(res.message, true)
          // 下一步提示只是锦上添花：分包没下载到就只报结果
          const next = res.appliedCount > 0
            ? await import('../../lib/ai/diffFollowUp.js').then((m) => m.buildDiffFollowUp(payload, ds)).catch(() => null)
            : null
          turnsAtStart.push({
            id: 'turn-' + Date.now() + '-assistant',
            role: 'assistant',
            content: [res.message, ...(next?.lines || [])].join('\n\n'),
            steps: [{ text: res.message, done: true }],
            ...(next?.replies.length ? { suggestedReplies: next.replies } : {}),
            timestamp: Date.now(),
          })
          onTurnsChanged?.('apply')
          persistTurns()
        }
      } else if (card.type === 'dag_plan' || card.actionName === 'execute_dag_plan') {
        const plan = getDagPlan(card)
        if (plan) {
          await executeAllDagSteps(plan, runDagStepAction)
          card.completed = plan.status === 'completed'
          if (plan.status === 'completed') {
            toast(t('ai.dagPlanCompleted'), true)
          } else if (plan.status === 'paused') {
            toast(t('ai.dagPlanPaused') || '任务暂停', false)
          } else {
            toast(t('ai.actionFailed'), false)
          }
          onTurnsChanged?.('action')
          persistTurns()
        }
      } else if (card.actionName === 'merge_dedup') {
        const res = await mergeDuplicateBookmarks({ ds, ui, app })
        if (res.mergedCount > 0) {
          card.completed = true
          toast(res.message, true)
          turnsAtStart.push({
            id: 'turn-' + Date.now() + '-assistant',
            role: 'assistant',
            content: res.message,
            steps: [{ text: t('ai.mergeStep', { n: res.mergedCount }), done: true }],
            timestamp: Date.now(),
          })
          onTurnsChanged?.('action')
          persistTurns()
        } else {
          if (res.message) toast(res.message, false)
        }
      } else if (card.actionName === 'trash_clear') {
        const res = await dispatchSiteCommand('/trash clear', { ds, ui, app })
        if (res.success !== false) {
          card.completed = true
        }
        turnsAtStart.push({
          id: 'turn-' + Date.now() + '-assistant',
          role: 'assistant',
          content: res.reply,
          steps: res.steps,
          timestamp: Date.now(),
        })
        onTurnsChanged?.('action')
        persistTurns()
      } else if (card.actionName === 'inbox_zero') {
        const res = await dispatchSiteCommand('/inbox', { ds, ui, app })
        turnsAtStart.push({
          id: 'turn-' + Date.now() + '-assistant',
          role: 'assistant',
          content: res.reply,
          steps: res.steps,
          actionCard: res.actionCard,
          timestamp: Date.now(),
        })
        onTurnsChanged?.('action')
        persistTurns()
      } else if (card.actionName === 'apply_inbox_zero') {
        const res = await applyInboxZeroClustering({ ds, ui, app })
        const applied = res.movedCount > 0 || res.nestedCount > 0
        // 取消或一项未动时卡片保持可再次执行，提示不报成功
        if (applied) card.completed = true
        if (res.message) toast(res.message, applied)
        if (res.message) turnsAtStart.push({
          id: 'turn-' + Date.now() + '-assistant',
          role: 'assistant',
          content: res.message,
          steps: [{ text: tN('ai.inboxStepDone', res.movedCount, { n: res.movedCount }), done: true }],
          timestamp: Date.now(),
        })
        onTurnsChanged?.('action')
        persistTurns()
      } else if (card.actionName === 'create_topic_workspace') {
        const payload = payloadOf(card)
        const rawCandidates = getCardCandidateList(card)
        initCardCandidateSelection(card)
        const selectedUrls = new Set(card.selectedCandidateUrls || [])
        // 候选条目由 AI 工具结果写入，形态即 AiCandidateBookmark（title/url + 可选元数据）
        const finalCandidates = rawCandidates.filter((c) => selectedUrls.has(c.url)) as unknown as AiCandidateBookmark[]

        const res = await createTopicWorkspace(
          payload.topic || t('ai.wsTopicDefault'),
          finalCandidates,
          payload.targetCatId,
          { ds, ui, app },
        )
        if (res.success) {
          card.completed = true
          if (res.group?.id) {
            card.resultGid = res.group.id
            card.resultCatId = res.group.categoryId
          }
          toast(res.message, true)
          turnsAtStart.push({
            id: 'turn-' + Date.now() + '-assistant',
            role: 'assistant',
            content: res.message,
            steps: res.group
              ? [
                  { text: tN('ai.wsStepStore', res.totalBookmarks, { n: res.totalBookmarks }), done: true },
                  { text: t('ai.wsStepCreateGroup', { name: res.group.name }), done: true },
                  { text: t('ai.wsStepFocus'), done: true },
                ]
              : [],
            timestamp: Date.now(),
          })
          onTurnsChanged?.('action')
          persistTurns()
        } else {
          if (res.message) toast(res.message, false)
        }
      } else if (card.actionName === 'heal_deadlink') {
        const payload = payloadOf(card)
        if (payload.deadBmId && payload.replacement) {
          const res = await healDeadlink(payload.deadBmId, payload.replacement, {
            ds,
            ui,
            app,
          })
          if (res.success !== false && !res.message?.includes('取消')) {
            card.completed = true
            toast(res.message, true)
            turnsAtStart.push({
              id: 'turn-' + Date.now() + '-assistant',
              role: 'assistant',
              content: res.message,
              steps: [
                { text: t('ai.deadlinkVerifyStep'), done: true },
                { text: t('ai.deadlinkReplaceStep', { title: payload.replacement.title }), done: true },
              ],
              timestamp: Date.now(),
            })
            onTurnsChanged?.('action')
            persistTurns()
          } else {
            if (res.message) toast(res.message, false)
          }
        }
      } else if (card.actionName === 'batch_tag_bookmarks') {
        const items = readBatchTagItems(card.payload)
        if (items.length > 0) {
          const res = await batchTagBookmarks(items, { ds, ui, app })
          if (res.success && res.taggedCount > 0) {
            card.completed = true
            turnsAtStart.push({
              id: 'turn-' + Date.now() + '-assistant',
              role: 'assistant',
              content: res.message,
              steps: [{ text: `已成功为 ${res.taggedCount} 个书签写入标签`, done: true }],
              timestamp: Date.now(),
            })
            onTurnsChanged?.('action')
            persistTurns()
          } else {
            toast(res.message || t('ai.actionFailed'), false)
          }
        }
      } else if (card.actionName === 'confirm_destructive_tool') {
        // 2026-11-14 审计 #9：破坏性写工具（删除/移动/清空回收站/导出/合并去重）
        // 必须由用户显式确认。确认后**直接执行**同一个 tool call（走同一分发器与门槛），
        // 并把结果作为一条 assistant 回合回写 —— 不再要求用户「重发上一条指令」。
        const toolCall = payloadOf(card).toolCall
        if (!toolCall) {
          toast(t('ai.actionFailed'), false)
        } else {
          const turn: ChatTurn = {
            id: 'turn-' + Date.now() + '-assistant',
            role: 'assistant',
            content: '',
            timestamp: Date.now(),
          }
          const msg = await executeConfirmedDestructiveTool(toolCall, { ds, ui, t, tN }, turn)
          const failed = NOT_EXECUTED_TEXT_PREFIXES.some((p) => msg.startsWith(p))
          if (failed) {
            // 执行失败：卡片保持可点，用户可再试；错误如实回显（不吞）
            toast((msg.startsWith(DYNAMIC_NOT_EXECUTED_PREFIX) ? msg.slice(DYNAMIC_NOT_EXECUTED_PREFIX.length) : msg) || t('ai.actionFailed'), false)
          } else {
            card.completed = true
            turnsAtStart.push({
              ...turn,
              content: turn.content || msg,
              ...(turn.steps ? { steps: turn.steps } : {}),
              ...(turn.actionCard ? { actionCard: turn.actionCard } : {}),
            })
            onTurnsChanged?.('action')
            persistTurns()
            toast(t('ai.destructiveToolConfirmed'), true)
          }
        }
      }
    } catch (err: unknown) {
      console.error('handleActionCardClick error:', err)
      toast((err instanceof Error && err.message) || t('ai.actionFailed'), false)
    } finally {
      card.executing = false
      persistTurns()
    }
  }

  return {
    handleActionCardClick,
    getActionCardNavTarget,
    navigateToActionTarget,
    getCardCandidateList,
    initCardCandidateSelection,
    isCandidateSelected,
    getSelectedCandidateCount,
    isAllCandidatesSelected,
    toggleCandidateSelection,
    toggleSelectAllCandidates,
    formatDomain,
    getDiffPayload,
    toggleDiffItemSelection,
    toggleSelectAllDiffItems,
    getDagPlan,
    runSingleDagStep,
  }
}
