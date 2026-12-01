/**
 * aiChatContract.ts — AI 对话各层（Sessions / Submit / ActionCards）共享状态的分组契约
 *
 * useAiChat 是唯一的组装点（Facade）：它创建下列四组状态，按需 Pick 注入各层。
 * 过去每层都手抄一份 20 字段的扁平 Context，且 UI 回调类型在 4 个文件各写一遍；
 * 现在按「谁拥有、谁能写」分成四组，各层的 Context 只做交集组合，字段名与扁平形态完全一致
 * （调用侧无需改动，也不引入运行时开销）。
 *
 * 所有权（拆分时必须遵守，否则会出现双写或丢响应）：
 *   - AiChatEnv          只读环境（store / i18n），各层可读不可替换
 *   - AiChatRequestState 由 Facade 创建；**只有 Submit 层写 aiLoading / loadingTextKey**，
 *                        Sessions 层仅在中止/切换时复位 aiLoading
 *   - AiChatSessionPort  由 Sessions 层创建并拥有；chatTurns 内元素必须是响应式代理
 *                        （新增轮次用 reactive() 包裹后再 push，见 useAiChatStreamReactivity 回归锁）
 *   - AiChatUiHooks      由宿主组件（AiWorkspace / DetailPanel）注入的 DOM 副作用；
 *                        composable 只调用、不关心实现，全部可选
 */
import type { Ref, ComputedRef } from 'vue'
import type { useI18n } from '../../i18n/index.js'
import type { useDataStore } from '../../stores/data.js'
import type { useUIStore } from '../../stores/ui.js'
import type { AiChatSession, ChatTurn } from '../../lib/ai/chatSessions.js'
import type { AiSearchPreference } from '../../types/ai.js'
import type { AbortControllerSlot, ChatTurnsChangeReason } from './useAiChatSessions.js'

/** 只读环境 */
export interface AiChatEnv {
  ds: ReturnType<typeof useDataStore>
  ui: ReturnType<typeof useUIStore>
  t: ReturnType<typeof useI18n>['t']
  tN: ReturnType<typeof useI18n>['tN']
}

/** 输入与请求态（Facade 创建） */
export interface AiChatRequestState {
  aiQuery: Ref<string>
  aiLoading: Ref<boolean>
  loadingTextKey: Ref<string>
  preferences: Ref<AiSearchPreference[]>
  inputHistory: Ref<string[]>
  historyCursor: Ref<number>
  isZh: ComputedRef<boolean>
}

/** 会话端口（Sessions 层产出） */
export interface AiChatSessionPort {
  chatTurns: Ref<ChatTurn[]>
  sessions: Ref<AiChatSession[]>
  currentSessionId: Ref<string>
  abortSlot: AbortControllerSlot
  persistCurrentSession: () => void
  handleCreateSession: () => void
}

/** 宿主注入的 UI 副作用钩子（全部可选；composable 不碰 DOM） */
export interface AiChatUiHooks {
  /** 对话轮次变化后需要滚动到底部时回调 */
  onTurnsChanged?: (reason?: ChatTurnsChangeReason) => void
  /** aiQuery 被代码改写后回调（供调用方重置输入框高度） */
  onQueryChanged?: () => void
  /** 需要聚焦输入框时回调（新建/切换会话、撤回消息、斜杠补全后） */
  focusInput?: () => void
  /** 收起会话历史下拉菜单时回调 */
  closeSessionMenu?: () => void
  /** 提交对话需切回「对话」tab 时回调 */
  showAiTab?: () => void
}
