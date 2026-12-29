/**
 * useAiChatSessions.ts — AI 多会话管理（自 useAiChat.ts 纯搬运拆出）
 * 职责：
 * 1. 多会话状态与初始化（创建/切换/删除/清空/持久化、空会话自动清理）；
 * 2. 在途检索中止（abortInFlight）与停止生成；
 * 3. 终止态收尾（思考气泡置停、会话持久化）。
 * 共享状态（aiQuery/aiLoading/在途控制器槽位）由 useAiChat Facade 显式注入，
 * 不建模块级单例；行为与拆分前逐字一致。
 */
import { computed, getCurrentInstance, onUnmounted, ref, watch } from 'vue'
import type { AiChatEnv, AiChatRequestState, AiChatUiHooks } from './aiChatContract.js'
import { toast, toastWithUndo, showConfirm } from '../../lib/toast.js'
import { useToastStore } from '../../stores/toast.js'
import { useUIStore } from '../../stores/ui.js'
import { onAiSessionsReloaded, scheduleAiSync, unmarkSessionDeleted } from '../../lib/ai/aiSyncBus.js'
import {
  loadSessions,
  saveSessions,
  createNewSession,
  updateSession,
  renameSession,
  deleteSessionById,
  clearAllSessions,
  getCurrentSessionId,
  setCurrentSessionId,
  isDefaultSessionTitle,
  setSessionStorageErrorHandler,
  openVaultSessions,
  closeVaultSessions,
  type AiChatSession,
  type ChatTurn,
} from '../../lib/ai/chatSessions.js'

/** 对话轮次变化原因：submit/session/revoke/apply（应用草稿后给下一步）需主动回到底部，stream/action/stop 仅在跟随底部时自动滚动 */
export type ChatTurnsChangeReason = 'submit' | 'session' | 'stream' | 'action' | 'stop' | 'revoke' | 'apply'

/** 在途请求控制器槽位：请求编排层写入/接管，本层负责中止（等同原模块内 let 变量的可变句柄） */
export interface AbortControllerSlot {
  current: AbortController | null
}

/** 本层依赖的共享状态与 UI 回调（由 useAiChat Facade 注入；分组与所有权见 aiChatContract.ts） */
export type AiChatSessionsContext = Pick<AiChatRequestState, 'aiQuery' | 'aiLoading'> &
  Pick<AiChatEnv, 't'> &
  Pick<AiChatUiHooks, 'onTurnsChanged' | 'onQueryChanged' | 'focusInput' | 'closeSessionMenu'> & {
    /** 换空间时清掉输入历史与附件 */
    onSpaceReset?: () => void
  }

export function useAiChatSessions(context: AiChatSessionsContext) {
  const { aiQuery, aiLoading, t, onTurnsChanged, onQueryChanged, focusInput, closeSessionMenu, onSpaceReset } = context

  // 写盘失败不能只 console.error：界面看起来正常、刷新却丢整段，必须让用户看见
  setSessionStorageErrorHandler(() => toast(t('ai.sessionStorageWriteFailed'), false))

  /**
   * 单次撤销窗口内被删的所有会话。toastWithUndo 是单例（第二次会顶掉第一次），
   * 但闭包持有同一个数组，所以最后一次 toast 的撤销能一次性恢复全部，不再丢数据。
   */
  const deletedForUndo: AiChatSession[] = []
  let undoBatchTimer: ReturnType<typeof setTimeout> | null = null

  /** 撤销批次作废：清掉备份与定时器，并收起还挂着的撤销提示 */
  function dropPendingUndo() {
    deletedForUndo.length = 0
    if (undoBatchTimer) { clearTimeout(undoBatchTimer); undoBatchTimer = null }
    try { useToastStore().dismissUndo() } catch { /* Pinia 未初始化 */ }
  }

  // ── 多会话管理 (方案 A) ──
  const sessions = ref<AiChatSession[]>(loadSessions())
  const currentSessionId = ref<string>(getCurrentSessionId() || '')
  const chatTurns = ref<ChatTurn[]>([])

  const isCurrentSessionEmpty = computed(() => chatTurns.value.length === 0)

  /**
   * 历史列表展示用：只列有消息的会话。空会话是草稿（新建未发言、或首问被撤回到空），
   * 列出来只会是「0 条消息」、点了也没反应的空壳；当前会话以内存 chatTurns 为准。
   */
  const historySessions = computed(() =>
    sessions.value.filter((s) =>
      s.id === currentSessionId.value ? chatTurns.value.length > 0 : s.turns.length > 0,
    ),
  )

  /** 初始化当前会话 */
  function loadCurrent() {
    sessions.value = loadSessions()
    currentSessionId.value = getCurrentSessionId() || ''
    chatTurns.value = []
    if (!currentSessionId.value || !sessions.value.some((s) => s.id === currentSessionId.value)) {
      if (sessions.value.length > 0) {
        currentSessionId.value = sessions.value[0].id
        setCurrentSessionId(sessions.value[0].id)
        chatTurns.value = [...sessions.value[0].turns]
      } else {
        const fresh = createNewSession()
        currentSessionId.value = fresh.id
        sessions.value = [fresh]
        chatTurns.value = []
      }
    } else {
      const cur = sessions.value.find((s) => s.id === currentSessionId.value)
      if (cur) chatTurns.value = [...cur.turns]
    }
  }
  loadCurrent()

  // 自动清理历史中非当前会话的无内容空会话，保持会话列表整洁
  if (sessions.value.length > 1) {
    const cleaned = sessions.value.filter(
      (s) => s.id === currentSessionId.value || s.turns.length > 0,
    )
    if (cleaned.length !== sessions.value.length) {
      saveSessions(cleaned)
      sessions.value = cleaned
    }
  }

  const currentSessionTitle = computed(() => {
    const s = sessions.value.find((x) => x.id === currentSessionId.value)
    // 与列表/顶栏共用 ai.convUntitled（审计 #16），不再各自维护兜底文案
    if (!s || isDefaultSessionTitle(s.title)) return t('ai.convUntitled')
    return s.title
  })

  /** 手动重命名当前/指定会话；空标题 = 用内存首问恢复自动命名 */
  function handleRenameSession(id: string, title: string, fallbackQuery?: string) {
    if (!id) return
    sessions.value = renameSession(id, title, fallbackQuery)
  }

  // ── 停止生成 ──
  const abortSlot: AbortControllerSlot = { current: null }

  /** 持久化当前会话；会话可能已被删除，守卫防 updateSession 重建已删会话 */
  function persistCurrentSession() {
    const id = currentSessionId.value
    if (!id) return
    // 跨实例守卫（审计 #24）：AiWorkspace 与 DetailPanel 各持一份本 composable，
    // 内存里的 sessions 可能是旧快照。若该会话已被另一实例删除（磁盘上不存在），
    // 这里落盘会让 updateSession 走「找不到就新增」分支把会话**复活**。
    // 以磁盘为准：不存在就只把本地引用剔除，不写回。
    if (!loadSessions().some((s) => s.id === id)) {
      sessions.value = sessions.value.filter((s) => s.id !== id)
      return
    }
    sessions.value = updateSession(id, chatTurns.value)
  }

  /** 中止在途检索并收尾：终止请求、收起思考气泡、持久化当前会话（停止按钮/切会话/新建会话共用） */
  function abortInFlight() {
    if (abortSlot.current) {
      abortSlot.current.abort()
      abortSlot.current = null
    }
    aiLoading.value = false
    const last = chatTurns.value[chatTurns.value.length - 1]
    if (last && last.role === 'assistant' && last.loading) {
      last.loading = false
      last.isThinking = false
      if (!last.content && !last.reasoning) {
        last.content = t('ai.stopped')
      }
    }
    persistCurrentSession()
  }

  /** 进出私密空间：两边的会话、草稿和附件互不可见 */
  async function onSpaceChanged(space: string) {
    abortInFlight()
    // 被删会话的备份属于离开的那个空间，留着的话点「撤销」会写进另一边
    if (deletedForUndo.length > 0) dropPendingUndo()
    aiQuery.value = ''
    onSpaceReset?.()
    if (space === 'vault') await openVaultSessions()
    else closeVaultSessions()
    if (useUIStore().curSpace !== space) return
    loadCurrent()
    onTurnsChanged?.('session')
    onQueryChanged?.()
  }
  // sync：要赶在切换空间丢弃密钥之前把私密会话写回密文
  watch(() => useUIStore().curSpace, (space) => { void onSpaceChanged(space) }, { flush: 'sync' })
  if (useUIStore().curSpace === 'vault') void onSpaceChanged('vault')

  function handleStopGenerating() {
    abortInFlight()
    onTurnsChanged?.('stop')
  }

  function handleCreateSession() {
    // 若当前已经是新会话且已有空会话存在，不再重复创建新会话
    if (isCurrentSessionEmpty.value && sessions.value.length > 0) {
      closeSessionMenu?.()
      focusInput?.()
      return
    }
    abortInFlight()
    const fresh = createNewSession()
    currentSessionId.value = fresh.id
    sessions.value = loadSessions()
    chatTurns.value = []
    aiQuery.value = ''
    closeSessionMenu?.()
    onQueryChanged?.()
    focusInput?.()
  }

  function switchSession(id: string) {
    if (id === currentSessionId.value) {
      closeSessionMenu?.()
      return
    }
    // 离开前中止在途检索并持久化旧会话（含被停止的思考气泡），防悬挂气泡被带走/丢失
    abortInFlight()
    // 若离开当前会话时，当前会话未产生任何问答，自动清理此空会话，防止残留无用草稿
    if (chatTurns.value.length === 0 && currentSessionId.value) {
      deleteSessionById(currentSessionId.value)
      sessions.value = loadSessions()
    }
    const target = sessions.value.find((s) => s.id === id)
    if (!target) return
    currentSessionId.value = id
    setCurrentSessionId(id)
    chatTurns.value = [...target.turns]
    closeSessionMenu?.()
    onTurnsChanged?.('session')
    focusInput?.()
  }

  async function handleDeleteSession(id: string) {
    const isCurrent = currentSessionId.value === id
    // 非当前会话的磁盘副本可能落后，先同步一次；当前会话直接用内存 chatTurns 备份，
    // 否则「生成中删除再撤销」会恢复成空/旧会话。
    if (!isCurrent) persistCurrentSession()
    const target = sessions.value.find((s) => s.id === id)
    if (!target) return
    const title = target.title || t('ai.thisSession')

    const backupSession: AiChatSession = {
      ...target,
      turns: (isCurrent ? chatTurns.value : target.turns).map((turn) => ({ ...turn })),
    }
    sessions.value = deleteSessionById(id)
    if (isCurrent) {
      if (sessions.value.length > 0) {
        switchSession(sessions.value[0].id)
      } else {
        handleCreateSession()
      }
    }

    deletedForUndo.push(backupSession)
    if (undoBatchTimer) clearTimeout(undoBatchTimer)
    undoBatchTimer = setTimeout(() => {
      deletedForUndo.length = 0
      undoBatchTimer = null
    }, 6500)

    const msg = deletedForUndo.length > 1
      ? t('ai.sessionDeletedMany', { n: deletedForUndo.length })
      : t('ai.sessionDeleted', { title })
    toastWithUndo(msg, () => {
      const inVault = useUIStore().curSpace === 'vault'
      // 面板可能已卸载、收不到换空间通知：撤销时再核对一次，不属于当前空间的不恢复
      const restorable = deletedForUndo.filter((s) => (s.space === 'vault') === inVault)
      if (!restorable.length) {
        dropPendingUndo()
        return
      }
      const all = loadSessions()
      for (const backup of restorable) {
        if (!all.some((s) => s.id === backup.id)) all.unshift(backup)
        if (backup.space !== 'vault' && backup.turns.length > 0) {
          unmarkSessionDeleted(backup.id)
        }
      }
      saveSessions(all)
      scheduleAiSync()
      const firstId = restorable[0].id
      deletedForUndo.length = 0
      if (undoBatchTimer) clearTimeout(undoBatchTimer)
      undoBatchTimer = null
      sessions.value = loadSessions()
      switchSession(firstId)
    })
  }

  async function handleClearAllSessions() {
    closeSessionMenu?.()
    const ok = await showConfirm(t('ai.clearAllConfirm'), true)
    if (!ok) return

    // 清空前清理撤销栈：残留的「删除会话」undo toast 撤销闭包持有 deletedForUndo，
    // 点撤销会把刚清空的会话重新写回磁盘（复活）。先清空数组 + 定时器，再 dismiss toast。
    dropPendingUndo()

    clearAllSessions()
    sessions.value = []
    handleCreateSession()
    toast(t('ai.clearedAllToast'), true)
  }

  const stopSyncReload = onAiSessionsReloaded(() => {
    const latest = loadSessions()
    sessions.value = latest
    if (aiLoading.value) return
    const diskCurId = getCurrentSessionId()
    if (chatTurns.value.length === 0 && diskCurId && diskCurId !== currentSessionId.value) {
      const diskMatch = latest.find((s) => s.id === diskCurId)
      if (diskMatch && diskMatch.turns.length > 0) {
        currentSessionId.value = diskMatch.id
        chatTurns.value = [...diskMatch.turns]
        onTurnsChanged?.('session')
        return
      }
    }
    const curId = currentSessionId.value
    if (!curId) return
    const match = latest.find((s) => s.id === curId)
    if (match) {
      chatTurns.value = [...match.turns]
    } else if (chatTurns.value.length > 0) {
      if (latest.length > 0) {
        currentSessionId.value = latest[0].id
        setCurrentSessionId(latest[0].id)
        chatTurns.value = [...latest[0].turns]
      } else {
        const fresh = createNewSession()
        currentSessionId.value = fresh.id
        sessions.value = [fresh]
        chatTurns.value = []
      }
      onTurnsChanged?.('session')
    }
  })

  // AiWorkspace 与 DetailPanel 各持一份本 composable；切视图时旧组件卸载，
  // 若不中止在途请求，旧实例的 finally 会用旧 chatTurns 覆盖磁盘。
  // 非组件上下文（如单测直接调 useAiChat）无宿主实例，跳过注册以免 Vue 打生命周期告警。
  if (getCurrentInstance()) {
    onUnmounted(() => {
      if (abortSlot.current) {
        abortSlot.current.abort()
        abortSlot.current = null
      }
      if (chatTurns.value.length > 0) persistCurrentSession()
      if (undoBatchTimer) clearTimeout(undoBatchTimer)
      stopSyncReload()
    })
  }

  return {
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
  }
}
