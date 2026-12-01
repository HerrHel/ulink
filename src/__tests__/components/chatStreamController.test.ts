/**
 * chatStreamController — ChatStream ↔ 宿主契约测试
 * 锁定：契约成员完整性（缺成员即抛）、只暴露契约内成员且冻结、预判回复分流、
 * ChatStream 交互直达 controller、折叠态经响应式代理翻转后视图同步刷新。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick, reactive } from 'vue'
import ChatStream from '../../components/chat/ChatStream.vue'
import {
  createChatStreamController,
  createSuggestedReplyHandler,
  CHAT_STREAM_CONTROLLER_KEYS,
  type ChatStreamControllerSource,
} from '../../components/chat/chatStreamController.js'
import { makeTestStreamController } from '../helpers/chatStreamController.js'
import { setLocale } from '../../i18n/index.js'
import type { ChatTurn, ChatActionCard } from '../../lib/ai/chatSessions.js'

function fullSource(): ChatStreamControllerSource & { extra: string } {
  const noop = () => {}
  return {
    formatReasoningSec: () => '',
    getCleanCopyText: () => '',
    getTurnSegments: () => [],
    getTurnAttachedCards: () => [],
    getAttachedNotes: () => [],
    hasUnaddedInTurn: () => false,
    getCardCandidateList: () => [],
    getSelectedCandidateCount: () => 0,
    isAllCandidatesSelected: () => false,
    isCandidateSelected: () => false,
    formatDomain: () => '',
    getActionCardNavTarget: () => null,
    quickFill: noop,
    copyMessage: noop,
    revokeUserMessage: noop,
    addAllInTurn: noop,
    handleAppendToNote: noop,
    handleReplaceNote: noop,
    handleSaveAsNewNote: noop,
    handleLocateCard: noop,
    toggleSelectAllCandidates: noop,
    toggleCandidateSelection: noop,
    handleActionCardClick: noop,
    navigateToActionTarget: noop,
    toggleDiffItemSelection: noop,
    toggleSelectAllDiffItems: noop,
    runSingleDagStep: noop,
    resubmitQuery: noop,
    // 宿主常直接传入 useAiChat() 的整份返回值，多余字段必须被挡在契约外
    extra: 'should-not-leak',
  }
}

describe('createChatStreamController', () => {
  it('只暴露契约成员且结果冻结', () => {
    const ctl = createChatStreamController(fullSource())
    expect(Object.keys(ctl).sort()).toEqual([...CHAT_STREAM_CONTROLLER_KEYS].sort())
    expect('extra' in ctl).toBe(false)
    expect(Object.isFrozen(ctl)).toBe(true)
  })

  it('缺任一契约成员立即抛错（不等到用户点按钮才暴露）', () => {
    const src = fullSource() as Partial<ChatStreamControllerSource>
    delete src.runSingleDagStep
    expect(() => createChatStreamController(src as ChatStreamControllerSource)).toThrow(/runSingleDagStep/)
    const src2 = fullSource() as Partial<ChatStreamControllerSource>
    delete src2.resubmitQuery
    expect(() => createChatStreamController(src2 as ChatStreamControllerSource)).toThrow(/resubmitQuery/)
  })
})

describe('createSuggestedReplyHandler — 预判回复分流', () => {
  const deps = () => ({
    handleActionCardClick: vi.fn(),
    addAllInTurn: vi.fn(),
    handleSaveAsNewNote: vi.fn(),
    resubmitQuery: vi.fn(),
  })

  it('普通追问：清洗前缀符号后重新提交，并清空本轮预判按钮', () => {
    const d = deps()
    const turn: ChatTurn = { id: 'a', role: 'assistant', content: 'x', timestamp: 1, suggestedReplies: ['🔍 再找几个'] }
    createSuggestedReplyHandler(d)('🔍 再找几个', turn)
    expect(d.resubmitQuery).toHaveBeenCalledWith('再找几个')
    expect(turn.suggestedReplies).toEqual([])
  })

  it('有待执行卡片时的确认类回复直接执行卡片，不再提交新问题', () => {
    const d = deps()
    const card = { actionName: 'merge_dedup', completed: false } as unknown as ChatActionCard
    const turn: ChatTurn = { id: 'a', role: 'assistant', content: 'x', timestamp: 1, actionCard: card }
    createSuggestedReplyHandler(d)('好的，执行', turn)
    expect(d.handleActionCardClick).toHaveBeenCalledWith(card, turn)
    expect(d.resubmitQuery).not.toHaveBeenCalled()
  })
})

describe('ChatStream × controller', () => {
  beforeEach(() => setLocale('zh-CN'))

  it('空态快捷提示点击直达 controller.quickFill', async () => {
    const quickFill = vi.fn()
    const wrapper = mount(ChatStream, {
      props: {
        chatTurns: [],
        dynamicQuickHints: [{ label: '查重', query: '检查重复' }],
        copiedActionKey: null,
        loadingText: '',
        controller: makeTestStreamController({ quickFill }),
      },
    })
    await wrapper.find('.hint-text-btn').trigger('click')
    expect(quickFill).toHaveBeenCalledWith('检查重复')
  })

  it('思考折叠：内置 toggleThinkingOpen 改写响应式轮次后视图同步刷新', async () => {
    const turns = reactive<ChatTurn[]>([
      { id: 'a1', role: 'assistant', content: '答', reasoning: '想', loading: false, timestamp: 1, _thinkingOpen: false },
    ])
    const wrapper = mount(ChatStream, {
      props: {
        chatTurns: turns,
        dynamicQuickHints: [],
        copiedActionKey: null,
        loadingText: '',
        controller: makeTestStreamController(),
      },
    })
    const header = wrapper.find('.chat-thinking-header')
    expect(header.attributes('aria-expanded')).toBe('false')
    await header.trigger('click')
    await nextTick()
    expect(turns[0]._thinkingOpen).toBe(true)
    expect(wrapper.find('.chat-thinking-header').attributes('aria-expanded')).toBe('true')
  })
})
