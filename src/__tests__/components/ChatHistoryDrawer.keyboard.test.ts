import { describe, it, expect } from 'vitest'
import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import ChatHistoryDrawer from '../../components/chat/ChatHistoryDrawer.vue'
import type { AiChatSession } from '../../lib/ai/chatSessions.js'

const sessions = [
  { id: 's1', title: '帮我查找类似网站', turns: [], createdAt: 1, updatedAt: 2 },
  { id: 's2', title: '整理工具分类', turns: [], createdAt: 1, updatedAt: 1 },
] as unknown as AiChatSession[]

function mountDrawer() {
  return mount(ChatHistoryDrawer, {
    props: {
      open: true,
      sessions,
      currentSessionId: 's1',
      sessionItemTitle: (s: AiChatSession) => s.title || '',
      formatTimeAgo: () => '刚刚',
    },
    global: { stubs: { Teleport: true, Transition: false } },
    attachTo: document.body,
  })
}

describe('ChatHistoryDrawer — 键盘可达与单一高亮', () => {
  it('会话行可 Tab 聚焦，Enter 选中；当前会话以 aria-current 标记', async () => {
    const w = mountDrawer()
    const cards = w.findAll('.drawer-session-card')
    expect(cards).toHaveLength(2)
    expect(cards[0].attributes('tabindex')).toBe('0')
    expect(cards[0].attributes('role')).toBe('button')
    expect(cards[0].attributes('aria-current')).toBe('true')
    expect(cards[1].attributes('aria-current')).toBeUndefined()
    await cards[1].trigger('keydown', { key: 'Enter' })
    expect(w.emitted('select')?.[0]).toEqual(['s2'])
    w.unmount()
  })

  it('打开后焦点进入搜索框', async () => {
    const w = mountDrawer()
    await nextTick()
    await nextTick()
    expect(document.activeElement?.classList.contains('history-search-input')).toBe(true)
    w.unmount()
  })
})
