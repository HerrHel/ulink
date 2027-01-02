/** 站内回信：换账号不串、只标看过的、取不到时不丢已有内容 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ dbRpc: vi.fn() }))
vi.mock('../../lib/dbApi.js', () => api)
const owner = vi.hoisted(() => ({ allowed: true }))
vi.mock('../../lib/dataOwner.js', async (orig) => ({ ...await orig<object>(), isSyncAllowedFor: () => owner.allowed }))

import { useMessagesStore, type FeedbackReply } from '../../stores/messages.js'
import { useAuthStore } from '../../stores/auth.js'
import { UPDATES } from '../../config/updates.js'

const reply = (id: string, at: string, unread = true): FeedbackReply => ({ id, message: 'm', sent_at: at, reply: 'r', replied_at: at, unread })
const answer = (...list: FeedbackReply[]) => api.dbRpc.mockResolvedValueOnce({ data: list, error: null })

describe('messages store', () => {
  beforeEach(() => { api.dbRpc.mockReset(); owner.allowed = true })

  it('没登录、归属不符时不请求；10 分钟内不重复查，强制除外', async () => {
    const s = useMessagesStore()
    await s.refresh(undefined)
    owner.allowed = false
    await s.refresh('a')
    expect(api.dbRpc).not.toHaveBeenCalled()
    owner.allowed = true
    answer(reply('1', '2027-01-02'))
    await s.refresh('a')
    await s.refresh('a')
    expect(api.dbRpc).toHaveBeenCalledTimes(1)
    answer()
    await s.refresh('a', true)
    expect(api.dbRpc).toHaveBeenCalledTimes(2)
  })

  it('换账号立即清空；上一个账号迟到的结果作废', async () => {
    const s = useMessagesStore()
    let late!: (v: unknown) => void
    api.dbRpc.mockReturnValueOnce(new Promise((r) => { late = r }))
    const first = s.refresh('a')
    answer(reply('b1', '2027-01-02', false))
    await s.refresh('b')
    late({ data: [reply('a1', '2027-01-02')], error: null })
    await first
    expect(s.replies.map((r) => r.id)).toEqual(['b1'])
    await s.refresh(undefined)
    expect(s.replies).toEqual([])
  })

  it('退出登录当场清空', async () => {
    const auth = useAuthStore()
    auth.user = { id: 'a' } as never
    const s = useMessagesStore()
    answer(reply('1', '2027-01-02'))
    await s.refresh('a')
    expect(s.hasUnread).toBe(true)
    auth.user = null
    expect(s.replies).toEqual([])
    expect(s.hasUnread).toBe(false)
  })

  it('只标点开的那封；失败时仍算未读，已读的不再请求', async () => {
    const s = useMessagesStore()
    answer(reply('2', '2027-01-03'), reply('1', '2027-01-02'), reply('0', '2027-01-01', false))
    await s.refresh('a')
    expect(s.hasUnread).toBe(true)
    api.dbRpc.mockResolvedValueOnce({ data: null, error: { message: 'x' } })
    await s.markRead('2')
    expect(s.replies[0].unread).toBe(true)
    api.dbRpc.mockResolvedValueOnce({ data: null, error: null })
    await s.markRead('2')
    expect(api.dbRpc).toHaveBeenLastCalledWith('mark_my_replies_read', { p_ids: ['2'], p_until: '2027-01-03' })
    expect(s.replies.map((r) => r.unread)).toEqual([false, true, false])
    const calls = api.dbRpc.mock.calls.length
    await s.markRead('0')
    expect(api.dbRpc).toHaveBeenCalledTimes(calls)
  })

  it('取不到时保留已有内容并标记失败', async () => {
    const s = useMessagesStore()
    answer(reply('1', '2027-01-02', false))
    await s.refresh('a')
    api.dbRpc.mockRejectedValueOnce(new Error('offline'))
    await s.refresh('a', true)
    expect(s.failed).toBe(true)
    expect(s.replies).toHaveLength(1)
  })
})

it('版本更新：新的在前，编号不重复，中英文齐全，每条不超过 3 点', () => {
  expect(UPDATES.map((u) => u.date)).toEqual(UPDATES.map((u) => u.date).sort().reverse())
  expect(new Set(UPDATES.map((u) => u.id)).size).toBe(UPDATES.length)
  for (const u of UPDATES) {
    expect(u.items.length).toBeLessThanOrEqual(3)
    for (const x of [u.title, ...u.items]) expect(x.zh && x.en).toBeTruthy()
  }
})
