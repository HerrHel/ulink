/**
 * useAiChat.ts — AI 侧边栏调度逻辑 Facade（自 DetailPanel.vue 纯搬运抽出，后按分层拆解）
 * 职责：
 * 1. 多会话状态与管理 → useAiChatSessions.ts（创建/切换/删除/清空/持久化/中止）；
 * 2. 核心提交调度 → useAiChatSubmit.ts（视频/网址/自然语言分流、MiMo Tool Calling 循环、
 *    role:'tool' 续轮、history 还原工具链、本地知识库兜底），工具分发 → useAiChatAgent.ts；
 * 3. 行动卡片（Action Card）执行与候选多选微操、草稿层、DAG流水线 → useAiActionCards.ts；
 * 4. 本 Facade 保留：AI 请求状态、斜杠指令快捷联想、空态情境提示、撤回/批量收录、
 *    终端式命令历史状态，并组装各层对外返回统一 API。
 * 仅含数据与调度，不碰任何 DOM：滚动到底、输入框聚焦/高度、会话菜单收起、切回对话 tab
 * 等 UI 副作用由 DetailPanel 通过回调注入（见 UseAiChatOptions），行为与抽取前逐字一致。
 */
import { computed, ref } from 'vue'
import { useUIStore } from '../../stores/ui.js'
import { useDataStore } from '../../stores/data.js'
import { useI18n } from '../../i18n/index.js'
import { toast } from '../../lib/toast.js'
import { saveCandidates } from '../../lib/ai/candidateSave.js'
import { holdReload } from '../../lib/chunkLoadRecovery.js'
import { samePageKey } from '../../lib/samePage.js'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'
import { saveAppData } from '../../stores/app.js'
import { updateSession, resetSessionToDraft, type ChatTurn } from '../../lib/ai/chatSessions.js'
export type { ChatTurn } from '../../lib/ai/chatSessions.js'
import type { AiSearchPreference, AiQuickHint } from '../../types/ai.js'
import { useAiChatSessions } from './useAiChatSessions.js'
import type { AiChatUiHooks } from './aiChatContract.js'
export type { ChatTurnsChangeReason } from './useAiChatSessions.js'
import { useAiChatSubmit } from './useAiChatSubmit.js'
import { useAiActionCards } from './useAiActionCards.js'
import { SLASH_COMMAND_KEYS as SLASH_COMMANDS } from '../../lib/ai/slashCommands.js'
export type { SlashCommandItem } from '../../lib/ai/slashCommands.js'

type QuickHint = AiQuickHint

/** useAiChat 可选回调：全部为宿主组件注入的 DOM 副作用钩子（真源 aiChatContract.AiChatUiHooks） */
export type UseAiChatOptions = AiChatUiHooks

export function useAiChat(options: UseAiChatOptions = {}) {
  const { onTurnsChanged, onQueryChanged, focusInput, closeSessionMenu, showAiTab } = options

  const { t, tN, locale } = useI18n()
  const isZh = computed(() => locale.value.startsWith('zh'))

  const ui = useUIStore()
  const ds = useDataStore()

  // ── AI 请求状态 ──
  const aiQuery = ref('')
  const aiLoading = ref(false)
  // 加载态提示按分流切换：思考中 → 甄选/分析/提炼中
  const loadingTextKey = ref('ai.thinking')
  const loadingText = computed(() => t(loadingTextKey.value))
  // 默认采用最佳偏好（完全免费 + 国内直连），无需用户在界面手动配置
  const preferences = ref<AiSearchPreference[]>(['free', 'no_proxy'])

  // ── 多会话管理层（useAiChatSessions）──
  const {
    sessions,
    historySessions,
    currentSessionId,
    chatTurns,
    isCurrentSessionEmpty,
    currentSessionTitle,
    persistCurrentSession,
    abortSlot,
    abortInFlight,
    handleStopGenerating,
    handleCreateSession,
    switchSession,
    handleRenameSession,
    handleDeleteSession,
    handleClearAllSessions,
  } = useAiChatSessions({
    aiQuery,
    aiLoading,
    t,
    onTurnsChanged,
    onQueryChanged,
    focusInput,
    closeSessionMenu,
    onSpaceReset: () => {
      inputHistory.value = []
      historyCursor.value = -1
      tempInput.value = ''
      ui.aiAttachedFiles = []
    },
  })

  // ── 终端式命令历史回溯 (↑ / ↓) 状态（handleAiSubmit 记录，DetailPanel.handleKeyDown 回溯）──
  const inputHistory = ref<string[]>([])
  const historyCursor = ref(-1)
  const tempInput = ref('')

  const dynamicQuickHints = computed<QuickHint[]>(() => {
    const hints: QuickHint[] = []

    // 1. 情境感知：若当前聚焦在某个笔记组（工作台）
    if (ui.focusedGroupId && ds.groupMap[ui.focusedGroupId]) {
      const group = ds.groupMap[ui.focusedGroupId]
      const gName = group.name.length > 8 ? group.name.slice(0, 8) + '…' : group.name
      hints.push({
        label: isZh.value ? `扩展「${gName}」工具` : `Tools for ${gName}`,
        query: isZh.value ? `帮我找找适合「${group.name}」的优质工具网站` : `Recommend tools for ${group.name}`,
      })
      hints.push({
        label: isZh.value ? '查重清理' : 'Deduplicate',
        query: isZh.value ? '检查库内是否有重复书签并清理' : 'Check for duplicate bookmarks in my vault',
      })
    } else if (ui.curCat && ui.curCat !== CAT_ALL && ui.curCat !== CAT_UNCATEGORIZED) {
      // 2. 情境感知：若当前选定了特定分类
      const cat = ds.categories.find((c) => !c.deletedAt && c.id === ui.curCat)
      if (cat?.name) {
        const cName = cat.name.length > 8 ? cat.name.slice(0, 8) + '…' : cat.name
        hints.push({
          label: isZh.value ? `探索「${cName}」精选` : `${cName} tools`,
          query: isZh.value ? `帮我找找「${cat.name}」分类下的优质网站` : `Recommend websites for ${cat.name}`,
        })
      }
    }

    // 3. 收件箱未分类检测
    const uncatCount = ds.bookmarks.filter(
      (b) => !b.deletedAt && (!b.categoryId || b.categoryId === CAT_UNCATEGORIZED) && !b.parentId && !b.id.startsWith('bm_ulink_'),
    ).length
    if (uncatCount > 0 && hints.length < 4) {
      hints.push({
        label: isZh.value ? `整理未分类 (${uncatCount})` : `Triage Inbox (${uncatCount})`,
        query: isZh.value ? '帮我整理一下未分类书签' : 'Please triage my uncategorized bookmarks',
      })
    }

    // 4. 查重合并
    if (hints.length < 4) {
      hints.push({
        label: isZh.value ? '查重合并' : 'Deduplicate',
        query: isZh.value ? '检查库内是否有重复书签并清理' : 'Check for duplicate bookmarks in my vault',
      })
    }

    // 5. 发现好站
    if (hints.length < 4) {
      hints.push({
        label: isZh.value ? '发现好站' : 'Discover Sites',
        query: isZh.value ? '推荐几个好用的效率工具网站' : 'Recommend some useful productivity websites',
      })
    }

    // 6. 书签库体检
    if (hints.length < 4) {
      hints.push({
        label: isZh.value ? '资产体检' : 'Library health',
        query: isZh.value ? '帮我给书签库做一次健康体检' : 'Audit my bookmark vault health',
      })
    }

    return hints.slice(0, 4)
  })

  // ── 行动卡片回写层（useAiActionCards）──
  const {
    handleActionCardClick: runActionCard,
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
    runSingleDagStep: runDagStep,
  } = useAiActionCards({
    ds,
    ui,
    chatTurns,
    sessions,
    currentSessionId,
    t,
    tN,
    onTurnsChanged,
  })

  // ── 请求编排层（useAiChatSubmit）──
  const { handleAiSubmit: submitAi, formatFoundCount } = useAiChatSubmit({
    ds,
    ui,
    aiQuery,
    aiLoading,
    loadingTextKey,
    preferences,
    inputHistory,
    historyCursor,
    chatTurns,
    sessions,
    currentSessionId,
    abortSlot,
    isZh,
    t,
    tN,
    persistCurrentSession,
    handleCreateSession,
    onTurnsChanged,
    onQueryChanged,
    showAiTab,
  })

  // 新版本刷新要等这些做完：中途刷新，提问和还没落盘的结果都会丢
  const handleAiSubmit = () => holdReload(submitAi)
  const handleActionCardClick: typeof runActionCard = (card, turn) => holdReload(() => runActionCard(card, turn))
  const runSingleDagStep: typeof runDagStep = (card, stepId) => holdReload(() => runDagStep(card, stepId))

  function revokeUserMessage(turn: ChatTurn) {
    const idx = chatTurns.value.findIndex((t) => t.id === turn.id)
    if (idx === -1) return

    // 0. 若当前有在途生成请求，立即中止
    abortInFlight()

    // 1. 将原输入内容填回输入框
    aiQuery.value = turn.content
    // 恢复原消息附加的卡片与文件附件
    if (turn.attachedCards?.length) {
      ui.aiAttachedCards = turn.attachedCards.map((c) => ({ type: c.type, id: c.id }))
    }
    if (turn.attachedFiles?.length) {
      ui.aiAttachedFiles = [...turn.attachedFiles]
    }
    onQueryChanged?.()

    // 2. 从对话流中截断移除该条消息及其后续所有消息（因果链回滚到该轮发起前，对齐主流 Agent 标准行为）
    chatTurns.value.splice(idx)

    // 3. 持久化当前会话；撤回到空时清掉由旧首问提炼的标题，
    //    否则会话退回草稿后仍挂着旧标题，重新提问也不会按新首问命名
    sessions.value = chatTurns.value.length === 0
      ? resetSessionToDraft(currentSessionId.value)
      : updateSession(currentSessionId.value, chatTurns.value)

    // 4. 通知对话流变化
    onTurnsChanged?.('revoke')

    // 5. 聚焦输入框便于修改重发（视觉状态已清晰直达，无需全局弹窗阻断）
    focusInput?.()
  }

  const savedPages = computed(() => new Set(ds.bookmarks.filter(b => !b.deletedAt).map(b => samePageKey(b.url))))

  /** 还能存的候选：没存过、书签库里没有同一页（单张卡存入的也在库里），同一批里也不重复 */
  function unsavedCandidates(turn: ChatTurn) {
    const seen = new Set<string>()
    return (turn.candidates || []).filter(c => {
      if (c.isAdded) return false
      const key = samePageKey(c.url)
      if (!key) return true
      if (seen.has(key) || savedPages.value.has(key)) return false
      seen.add(key)
      return true
    })
  }

  function hasUnaddedInTurn(turn: ChatTurn): boolean {
    return unsavedCandidates(turn).length > 0
  }

  function addAllInTurn(turn: ChatTurn) {
    if (!turn.candidates || !turn.candidates.length) return
    const pending = unsavedCandidates(turn)
    if (!pending.length) {
      toast(t('ai.allInLibrary'))
      return
    }
    const skipped = turn.candidates.filter(c => !c.isAdded).length - pending.length
    const count = saveCandidates(ds, pending).length
    if (count > 0) {
      for (const c of pending) c.isAdded = true
      saveAppData()
      toast(t(skipped ? 'ai.addedBatchSkipped' : 'ai.addedBatchSuccess', { n: count, skipped }), true)
    }
  }

  function applySlashCommand(cmd: string) {
    aiQuery.value = cmd + ' '
    onQueryChanged?.()
    focusInput?.()
  }

  return {
    // 会话状态与管理
    sessions,
    historySessions,
    currentSessionId,
    chatTurns,
    isCurrentSessionEmpty,
    currentSessionTitle,
    handleCreateSession,
    switchSession,
    handleRenameSession,
    handleDeleteSession,
    handleClearAllSessions,
    persistCurrentSession,
    // AI 请求状态
    aiQuery,
    aiLoading,
    loadingTextKey,
    loadingText,
    preferences,
    // 核心调度
    handleAiSubmit,
    handleActionCardClick,
    formatFoundCount,
    hasUnaddedInTurn,
    addAllInTurn,
    revokeUserMessage,
    abortSlot,
    abortInFlight,
    handleStopGenerating,
    // 卡片辅助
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
    // 虚拟演练草稿与任务规划
    getDiffPayload,
    toggleDiffItemSelection,
    toggleSelectAllDiffItems,
    getDagPlan,
    runSingleDagStep,
    // 斜杠命令
    SLASH_COMMANDS,
    dynamicQuickHints,
    applySlashCommand,
    // 终端式命令历史状态（DetailPanel.handleKeyDown 回溯用）
    inputHistory,
    historyCursor,
    tempInput,
    // 语言判断（formatTimeAgo / copyMessage 等 UI 格式化用）
    isZh,
  }
}
