/** 信箱：只有一封未读时直接展开，多封时停在列表；点开哪封标哪封 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const api = vi.hoisted(() => ({ dbRpc: vi.fn() }))
vi.mock('../../lib/dbApi.js', () => api)
vi.mock('../../lib/dataOwner.js', async (orig) => ({ ...await orig<object>(), isSyncAllowedFor: () => true }))

import MessagesModal from '../../components/modals/MessagesModal.vue'
import { useAuthStore } from '../../stores/auth.js'
import { useMessagesStore, type FeedbackReply } from '../../stores/messages.js'
import { useUIStore } from '../../stores/ui.js'

const reply = (id: string, unread = true, message = '问题'): FeedbackReply =>
  ({ id, message, sent_at: '2027-01-01T00:00:00Z', reply: `回信 ${id}`, replied_at: `2027-01-0${id}T00:00:00Z`, unread })

async function open(...replies: FeedbackReply[]) {
  api.dbRpc.mockImplementation(async (fn: string) => ({ data: fn === 'my_feedback_replies' ? replies : null, error: null }))
  useAuthStore().user = { id: 'a' } as never
  await useMessagesStore().refresh('a')
  useUIStore().overlays.messages = true
  const w = mount(MessagesModal, { attachTo: document.body })
  await flushPromises()
  return w
}
const marked = () => api.dbRpc.mock.calls.filter(([fn]) => fn === 'mark_my_replies_read').map(([, p]) => p.p_ids)

describe('信箱', () => {
  beforeEach(() => { api.dbRpc.mockReset(); document.body.innerHTML = '' })

  it('只有一封未读：直接展开并标已读；返回后焦点落回那一行', async () => {
    const w = await open(reply('2'), reply('1', false))
    expect(w.find('.msg-letter').text()).toBe('回信 2')
    expect(marked()[0]).toEqual(['2'])
    await w.find('[data-testid="lv-messages-back"]').trigger('click')
    await flushPromises()
    expect(document.activeElement?.getAttribute('data-key')).toBe('2')
    w.unmount()
  })

  it('多封未读：停在列表，只标点开的那封，看过的仍排在前面', async () => {
    const w = await open(reply('3', false), reply('2'), reply('1'))
    expect(w.find('.msg-letter').exists()).toBe(false)
    expect(marked()).toEqual([])
    const keys = () => w.findAll('.msg-row').slice(0, 2).map((r) => r.attributes('data-key'))
    expect(keys()).toEqual(['2', '1'])
    await w.find('[data-key="1"]').trigger('click')
    await flushPromises()
    expect(marked()).toEqual([['1']])
    await w.find('[data-testid="lv-messages-back"]').trigger('click')
    expect(keys()).toEqual(['2', '1'])
    expect(w.findAll('.msg-dot')).toHaveLength(1)
    w.unmount()
  })

  it('自己写的话太长时先收起，可以展开', async () => {
    const w = await open(reply('1', true, '很长的反馈'.repeat(40)))
    expect(w.find('.msg-yours-text--short').exists()).toBe(true)
    await w.find('.msg-more').trigger('click')
    expect(w.find('.msg-yours-text--short').exists()).toBe(false)
    w.unmount()
  })

  it('看信时退出登录：回信清空，回到列表', async () => {
    const w = await open(reply('1'))
    useAuthStore().user = null
    await flushPromises()
    expect(w.find('.msg-letter').exists()).toBe(false)
    expect(w.findAll('[data-kind="update"]').length).toBeGreaterThan(0)
    w.unmount()
  })
})
