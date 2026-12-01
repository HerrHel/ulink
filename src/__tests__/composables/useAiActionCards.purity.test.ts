/**
 * useAiActionCards — 候选勾选查询的纯读回归锁
 * 背景：isCandidateSelected / getSelectedCandidateCount 在模板渲染期被调用，旧实现会顺手写
 * card.selectedCandidateUrls（渲染期写响应式状态 → 自激更新）。现约定：查询侧只推导
 * 「未初始化 = 默认全选」，物化只发生在命令侧（toggle / 执行）。
 */
import { describe, it, expect, vi } from 'vitest'
import { ref, reactive, watch, nextTick } from 'vue'

vi.mock('../../stores/app.js', () => ({ useAppStore: () => ({ save: vi.fn() }) }))
vi.mock('../../lib/toast.js', () => ({ toast: vi.fn() }))

import { useAiActionCards } from '../../composables/domain/useAiActionCards.js'
import type { ChatActionCard, ChatTurn, AiChatSession } from '../../lib/ai/chatSessions.js'
import type { AiActionCardsContext } from '../../composables/domain/useAiActionCards.js'

function setup() {
  const ctx = {
    ds: { groupMap: {} },
    ui: {},
    chatTurns: ref<ChatTurn[]>([]),
    sessions: ref<AiChatSession[]>([]),
    currentSessionId: ref('s1'),
    t: (k: string) => k,
    tN: (k: string) => k,
  } as unknown as AiActionCardsContext
  return useAiActionCards(ctx)
}

function makeCard(): ChatActionCard {
  return reactive({
    actionName: 'create_topic_workspace',
    payload: { candidates: [{ title: 'A', url: 'https://a.com' }, { title: 'B', url: 'https://b.com' }] },
  }) as unknown as ChatActionCard
}

describe('useAiActionCards — 候选查询纯读', () => {
  it('查询不写卡片：未初始化时按默认全选推导', () => {
    const api = setup()
    const card = makeCard()
    expect(api.isCandidateSelected(card, 'https://a.com')).toBe(true)
    expect(api.getSelectedCandidateCount(card)).toBe(2)
    expect(api.isAllCandidatesSelected(card)).toBe(true)
    expect(card.selectedCandidateUrls).toBeUndefined()
  })

  it('查询期间不触发卡片字段的依赖更新', async () => {
    const api = setup()
    const card = makeCard()
    const spy = vi.fn()
    const stop = watch(() => card.selectedCandidateUrls, spy)
    api.getSelectedCandidateCount(card)
    api.isCandidateSelected(card, 'https://b.com')
    await nextTick()
    expect(spy).not.toHaveBeenCalled()
    stop()
  })

  it('命令侧首次切换时物化默认全选，再去掉被点的那一项', () => {
    const api = setup()
    const card = makeCard()
    api.toggleCandidateSelection(card, 'https://a.com')
    expect(card.selectedCandidateUrls).toEqual(['https://b.com'])
    expect(api.getSelectedCandidateCount(card)).toBe(1)
    expect(api.isAllCandidatesSelected(card)).toBe(false)
  })
})
