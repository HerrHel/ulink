/**
 * useChatDisplay — AI 聊天展示层纯逻辑（自 DetailPanel.vue 抽出，行为零变化）
 *
 * 职责：展示格式化（时间/思考耗时/复制文本清洗/会话标题）+ 轮次渲染数据组装
 * （随文卡片解析合并 / 附件卡片回溯 / 附件笔记过滤）+ 复制消息（剪贴板 + 已复制态）。
 * 不触碰面板 DOM（滚动/输入框高度/手势等留在 DetailPanel）。
 */
import { computed, ref, onBeforeUnmount, getCurrentInstance, type Ref } from 'vue'
import { useI18n } from '../../i18n/index.js'
import { onLeavePrivateSpace } from '../../lib/privateSpace.js'
import { toast } from '../../lib/toast.js'
import { useDataStore } from '../../stores/data.js'
import {
  parseTurnContentSegments,
  arrangeTurnSegments,
  mergeParsedCandidates,
  type ChatContentSegment,
} from '../../lib/ai/chatStreamParser.js'
import type { ChatTurn, AiChatSession } from '../../lib/ai/chatSessions.js'
import { isDefaultSessionTitle, type AttachedCardMeta } from '../../lib/ai/chatSessions.js'

// 静态文字消息不依赖分类或随文卡片。弱引用随会话回收，退出私密空间时立即失效。
let completed = new WeakMap<ChatTurn, { text: string; segments: ChatContentSegment[] }>()
onLeavePrivateSpace(() => { completed = new WeakMap() })

export function useChatDisplay(chatTurns: Ref<ChatTurn[]>) {
  const { t, locale } = useI18n()
  const ds = useDataStore()
  const isZh = computed(() => locale.value.startsWith('zh'))

  function formatTimeAgo(timestamp: number): string {
    const diff = Date.now() - timestamp
    if (diff < 60000) return t('ai.timeJustNow')
    if (diff < 3600000) return t('ai.timeMinutesAgo', { n: Math.floor(diff / 60000) })
    if (diff < 86400000) return t('ai.timeHoursAgo', { n: Math.floor(diff / 3600000) })
    return new Date(timestamp).toLocaleDateString(isZh.value ? 'zh-CN' : 'en-US', { month: 'numeric', day: 'numeric' })
  }

  function formatReasoningSec(ms?: number): string {
    if (!ms || ms <= 0) return '1'
    const sec = (ms / 1000).toFixed(1)
    return sec.endsWith('.0') ? sec.slice(0, -2) : sec
  }

  function getCleanCopyText(content?: string): string {
    if (!content) return ''
    return content.replace(/```ulink-card\s*([\s\S]*?)```/gi, '').trim()
  }

  /**
   * 会话列表标题：未命名（含存量旧默认标题）回退到 i18n 默认标题。
   * 与顶栏 convHeaderTitle 用同一个键（ai.convUntitled，审计 #16）——此前列表
   * 用 sessionDefaultTitle「AI 工作台」、顶栏用「未命名对话」，同一条会话在两个
   * 位置显示不同名字，且两个键各改各的，迟早再漂。
   */
  function sessionItemTitle(s: AiChatSession): string {
    return isDefaultSessionTitle(s.title) ? t('ai.convUntitled') : s.title
  }

  const positions = computed(() => new Map(chatTurns.value.map((turn, i) => [turn.id, i])))

  function getTurnAttachedCards(turn: ChatTurn): AttachedCardMeta[] {
    if (turn.attachedCards && turn.attachedCards.length > 0) {
      return turn.attachedCards
    }
    const idx = positions.value.get(turn.id) ?? -1
    if (idx > 0) {
      const prevTurn = chatTurns.value[idx - 1]
      if (prevTurn?.role === 'user' && prevTurn.attachedCards?.length) {
        return prevTurn.attachedCards
      }
    }
    return []
  }

  function getAttachedNotes(turn: ChatTurn): AttachedCardMeta[] {
    return getTurnAttachedCards(turn).filter((c) => c.type === 'group')
  }

  function getTurnSegments(turn: ChatTurn): ChatContentSegment[] {
    if (!turn.content && (!turn.candidates || turn.candidates.length === 0)) {
      return []
    }

    const text = turn.content || ''
    const canReuse = !turn.loading && !turn.candidates?.length && text.length <= 8192
    if (canReuse) {
      const cached = completed.get(turn)
      if (cached?.text === text) return cached.segments
    }
    const { segments, allCandidates } = parseTurnContentSegments(
      turn.content || '',
      ds.categories,
      ds.customAttributes
    )

    // 同步随文卡片到 turn.candidates（流式期间持续全量合并去重，保证持久化与一键全部存入不漏卡）
    if (allCandidates.length) {
      const merged = mergeParsedCandidates(turn.candidates, allCandidates)
      if (merged !== turn.candidates) turn.candidates = merged
    }

    // 卡片嵌进正文：重复网站转紧凑链接；正文卡片块里没有的候选（旧会话 / 本地搜索）
    // 就近插到第一次提到它的段落后，实在找不到才收到末尾
    const arranged = arrangeTurnSegments(segments, turn.candidates)
    // 占位只在生成中有意义：停止生成 / 历史会话里残留的半截卡片块不再挂一张空卡
    if (turn.loading) return arranged
    const result = arranged.filter((seg) => seg.type !== 'card-pending')
    if (canReuse && !allCandidates.length && !text.includes('```')) completed.set(turn, { text, segments: result })
    return result
  }

  const copiedActionKey = ref<string | null>(null)
  let _copiedTimer: ReturnType<typeof setTimeout> | null = null

  async function copyMessage(text: string, actionKey?: string) {
    try {
      await navigator.clipboard.writeText(text)
      if (actionKey) {
        copiedActionKey.value = actionKey
        if (_copiedTimer) clearTimeout(_copiedTimer)
        _copiedTimer = setTimeout(() => {
          if (copiedActionKey.value === actionKey) {
            copiedActionKey.value = null
          }
        }, 1500)
      }
    } catch {
      toast(t('ai.copyFailed'), false)
    }
  }

  if (getCurrentInstance()) {
    onBeforeUnmount(() => {
      if (_copiedTimer) {
        clearTimeout(_copiedTimer)
        _copiedTimer = null
      }
    })
  }

  return {
    formatTimeAgo,
    formatReasoningSec,
    getCleanCopyText,
    sessionItemTitle,
    getTurnAttachedCards,
    getAttachedNotes,
    getTurnSegments,
    copiedActionKey,
    copyMessage,
  }
}
