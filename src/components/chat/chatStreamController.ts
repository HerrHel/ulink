/**
 * chatStreamController.ts — ChatStream 渲染组件与宿主（AiWorkspace / DetailPanel）之间的唯一契约
 *
 * 背景（2026-11-29 架构收口）：
 *   ChatStream 原先靠 12 个函数 props + 18 个 emits 与宿主对接，两个宿主逐字复制同一份
 *   30 行绑定（含两条内联改写 `turn._thinkingOpen = !turn._thinkingOpen` 的表达式），
 *   漏传一个函数 prop 只会在运行时报 "xxx is not a function"，类型系统拦不住。
 *
 * 边界约定（拆分/重构时必须遵守）：
 *   1. **数据走 props，行为走 controller**：
 *      - props（chatTurns / dynamicQuickHints / copiedActionKey / loadingText）是 Vue 追踪的响应式数据；
 *      - controller 是一组**稳定引用**的函数，宿主 setup 阶段创建一次，之后不替换。
 *   2. **查询函数（ChatStreamView）必须在渲染期调用**：它们内部读取 turn / card 上的响应式字段，
 *      依赖靠「模板渲染 effect 在调用时收集」成立。禁止把返回值缓存进普通变量、
 *      或在 setup 里预先算好再传下去——那样会丢依赖，流式内容/勾选态不再刷新。
 *   3. **查询函数必须是纯读**：渲染期写响应式状态会触发自激更新。需要初始化的状态
 *      （如候选默认全选）放在命令函数里惰性完成，查询侧用「未初始化 = 默认值」推导。
 *   4. **命令函数（ChatStreamActions）接收的 turn / card 一律是 chatTurns 里取出的响应式代理**，
 *      直接改字段即可触发渲染；不要 toRaw 后再写，也不要整体替换数组元素。
 */
import type { ChatTurn, ChatActionCard, AttachedCardMeta } from '../../lib/ai/chatSessions.js'
import type { ChatContentSegment } from '../../lib/ai/chatStreamParser.js'
import { classifyReply, parseSearchReply } from '../../lib/ai/suggestedReplies.js'
import { CAT_ALL } from '../../config/constants.js'
import { useUIStore } from '../../stores/ui.js'

import type { AiQuickHint, AiActionCardCandidate } from '../../types/ai.js'

/** 空态快捷提示项（真源 types/ai.ts，此处为组件侧别名） */
export type QuickHint = AiQuickHint
/** 行动卡片 payload 内的候选条目（真源 types/ai.ts） */
export type ActionCardCandidate = AiActionCardCandidate

/** 渲染期查询：纯读、可在模板中反复调用 */
export interface ChatStreamView {
  formatReasoningSec: (ms?: number) => string
  getCleanCopyText: (content?: string) => string
  getTurnSegments: (turn: ChatTurn) => ChatContentSegment[]
  getTurnAttachedCards: (turn: ChatTurn) => AttachedCardMeta[]
  getAttachedNotes: (turn: ChatTurn) => AttachedCardMeta[]
  hasUnaddedInTurn: (turn: ChatTurn) => boolean
  getCardCandidateList: (card: ChatActionCard) => ActionCardCandidate[]
  getSelectedCandidateCount: (card: ChatActionCard) => number
  isAllCandidatesSelected: (card: ChatActionCard) => boolean
  isCandidateSelected: (card: ChatActionCard, url: string) => boolean
  formatDomain: (url: string) => string
  getActionCardNavTarget: (card: ChatActionCard) => string | null
}

/** 用户交互命令：由 ChatStream 直接调用（替代原 18 个 emits） */
export interface ChatStreamActions {
  quickFill: (query: string) => void
  copyMessage: (text: string, actionKey?: string) => void | Promise<void>
  revokeUserMessage: (turn: ChatTurn) => void
  toggleThinkingOpen: (turn: ChatTurn) => void
  toggleTraceOpen: (turn: ChatTurn) => void
  addAllInTurn: (turn: ChatTurn) => void
  handleAppendToNote: (noteId: string, content: string) => void | Promise<void>
  handleReplaceNote: (noteId: string, content: string) => void | Promise<void>
  handleSaveAsNewNote: (content: string) => void | Promise<void>
  handleLocateCard: (id: string, type: 'bookmark' | 'group') => void
  toggleSelectAllCandidates: (card: ChatActionCard) => void
  toggleCandidateSelection: (card: ChatActionCard, url: string) => void
  handleActionCardClick: (card: ChatActionCard, turn: ChatTurn) => void | Promise<void>
  navigateToActionTarget: (card: ChatActionCard) => void
  toggleDiffItemSelection: (card: ChatActionCard, itemId: string) => void
  toggleSelectAllDiffItems: (card: ChatActionCard) => void
  runSingleDagStep: (card: ChatActionCard, stepId: string) => void | Promise<void>
  applySuggestedReply: (reply: string, turn: ChatTurn) => void
}

export type ChatStreamController = Readonly<ChatStreamView & ChatStreamActions>

/** 契约内由本模块自行实现的命令（宿主无需提供） */
type BuiltinActionKey = 'toggleThinkingOpen' | 'toggleTraceOpen' | 'applySuggestedReply'

/** 宿主需要提供的全部成员；允许带额外字段（如直接传入 useAiChat() 的整份返回值） */
export type ChatStreamControllerSource = ChatStreamView &
  Omit<ChatStreamActions, BuiltinActionKey> & {
    /** 预判按钮落到「普通追问」分支时：把清洗后的文本作为新一轮提问提交 */
    resubmitQuery: (text: string) => void
  }

const VIEW_KEYS = [
  'formatReasoningSec',
  'getCleanCopyText',
  'getTurnSegments',
  'getTurnAttachedCards',
  'getAttachedNotes',
  'hasUnaddedInTurn',
  'getCardCandidateList',
  'getSelectedCandidateCount',
  'isAllCandidatesSelected',
  'isCandidateSelected',
  'formatDomain',
  'getActionCardNavTarget',
] as const satisfies ReadonlyArray<keyof ChatStreamView>

const SOURCE_ACTION_KEYS = [
  'quickFill',
  'copyMessage',
  'revokeUserMessage',
  'addAllInTurn',
  'handleAppendToNote',
  'handleReplaceNote',
  'handleSaveAsNewNote',
  'handleLocateCard',
  'toggleSelectAllCandidates',
  'toggleCandidateSelection',
  'handleActionCardClick',
  'navigateToActionTarget',
  'toggleDiffItemSelection',
  'toggleSelectAllDiffItems',
  'runSingleDagStep',
] as const satisfies ReadonlyArray<Exclude<keyof ChatStreamActions, BuiltinActionKey>>

/** 契约全部成员名（测试与运行时自检共用） */
export const CHAT_STREAM_CONTROLLER_KEYS: ReadonlyArray<keyof ChatStreamController> = [
  ...VIEW_KEYS,
  ...SOURCE_ACTION_KEYS,
  'toggleThinkingOpen',
  'toggleTraceOpen',
  'applySuggestedReply',
]

/**
 * 由宿主各 composable 的产出组装 controller：
 * - 只挑契约内的成员（多余字段不会泄漏进子组件）；
 * - 缺成员在开发期直接抛错，而不是等到用户点按钮才发现；
 * - 结果冻结，杜绝运行期被替换导致的「旧闭包」问题。
 */
export function createChatStreamController(source: ChatStreamControllerSource): ChatStreamController {
  const picked: Partial<Record<keyof ChatStreamController, unknown>> = {}
  for (const key of [...VIEW_KEYS, ...SOURCE_ACTION_KEYS]) {
    const fn = source[key]
    if (typeof fn !== 'function') {
      throw new TypeError(`[chatStreamController] 缺少契约成员 ${key}`)
    }
    picked[key] = fn
  }
  // 折叠态翻转：turn 来自 props.chatTurns（响应式代理），直接写字段即可触发渲染
  picked.toggleThinkingOpen = (turn: ChatTurn) => {
    turn._thinkingOpen = !turn._thinkingOpen
  }
  picked.toggleTraceOpen = (turn: ChatTurn) => {
    turn._traceOpen = !turn._traceOpen
  }
  if (typeof source.resubmitQuery !== 'function') {
    throw new TypeError('[chatStreamController] 缺少契约成员 resubmitQuery')
  }
  picked.applySuggestedReply = createSuggestedReplyHandler(source)
  return Object.freeze(picked as ChatStreamController)
}

/**
 * 预判快捷回复分流（原 AiWorkspace / DetailPanel 各一份逐字相同的实现，收口于此）：
 * 确认 → 执行本轮行动卡片；全部收藏 → 批量收录；存为笔记 → 新建笔记；搜书签 → 切到书签列表本地搜索；其余 → 清洗前缀后作为新提问。
 */
export function createSuggestedReplyHandler(
  deps: Pick<ChatStreamControllerSource, 'handleActionCardClick' | 'addAllInTurn' | 'handleSaveAsNewNote' | 'resubmitQuery'>,
): ChatStreamActions['applySuggestedReply'] {
  return (reply, turn) => {
    // 清理当前轮预判按钮，防止重复点击
    turn.suggestedReplies = []
    const intent = classifyReply(reply)
    if (intent === 'confirm' && turn.actionCard && !turn.actionCard.completed) {
      void deps.handleActionCardClick(turn.actionCard, turn)
      return
    }
    if (intent === 'saveAll') {
      deps.addAllInTurn(turn)
      return
    }
    if (intent === 'saveAsNote' && turn.content) {
      void deps.handleSaveAsNewNote(turn.content)
      return
    }
    if (intent === 'search') {
      const ui = useUIStore()
      ui.activeView = 'bookmarks'
      ui.focusedGroupId = null
      ui.curCat = CAT_ALL
      ui.activeAttrs = []
      ui.searchQuery = parseSearchReply(reply)
      // 手机上对话抽屉盖住列表，收起才看得到结果
      if (ui.isMobile) ui.panels.detail = false
      return
    }
    const cleanText = reply.replace(/^[\p{Emoji}\p{Symbol}\s]+/u, '').trim() || reply
    deps.resubmitQuery(cleanText)
  }
}
