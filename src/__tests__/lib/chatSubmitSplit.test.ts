/**
 * handleAiSubmit 拆分出的纯函数：history 回放与情境切片采集
 * 锁定：排除本轮 user/assistant、跳过 loading、工具链协议序列还原、旧字段 id 兼容、限长；
 * 视图情境截断与总数、库级情境按关键词触发。
 */
import { describe, it, expect } from 'vitest'
import { buildReplayHistory, REPLAY_MSG_MAX_LEN } from '../../lib/ai/chatHistoryReplay.js'
import { collectViewContext, collectLibraryContext } from '../../lib/ai/chatContextSlice.js'
import type { ChatTurn } from '../../lib/ai/chatSessions.js'

describe('buildReplayHistory', () => {
  it('排除本轮 id 与 loading 轮次；user 回放 promptContent', () => {
    const turns: ChatTurn[] = [
      { id: 'u0', role: 'user', content: '旧问', promptContent: '附件+旧问', timestamp: 1 },
      { id: 'a0', role: 'assistant', content: '旧答', timestamp: 2 },
      { id: 'busy', role: 'assistant', content: '生成中', loading: true, timestamp: 3 },
      { id: 'now-user', role: 'user', content: '本轮', timestamp: 4 },
      { id: 'now-asst', role: 'assistant', content: '', timestamp: 5 },
    ]
    const h = buildReplayHistory(turns, { excludeIds: new Set(['now-user', 'now-asst']), isZh: true })
    expect(h).toEqual([
      { role: 'user', content: '附件+旧问' },
      { role: 'assistant', content: '旧答' },
    ])
  })

  it('工具链还原为 assistant(tool_calls) → tool → assistant，兼容旧版 id 字段并限长', () => {
    const long = 'x'.repeat(REPLAY_MSG_MAX_LEN + 50)
    const turns = [
      {
        id: 'a1',
        role: 'assistant',
        content: long,
        preToolContent: '先查一下',
        timestamp: 1,
        toolCalls: [{ id: 'c1', name: 'audit_vault', arguments: { a: 1 } }],
        toolResults: [{ id: 'c1', name: 'audit_vault', resultText: '体检完成', status: 'executed' }],
      },
    ] as unknown as ChatTurn[]
    const h = buildReplayHistory(turns, { excludeIds: new Set(), isZh: true })
    expect(h.map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant'])
    expect(h[0].tool_calls?.[0]).toMatchObject({ id: 'c1', function: { name: 'audit_vault', arguments: '{"a":1}' } })
    expect(h[1].tool_call_id).toBe('c1')
    expect(String(h[2].content).length).toBe(REPLAY_MSG_MAX_LEN)
  })
})

function makeStores() {
  const bm = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: 't' + id, url: 'https://' + id, attributes: {}, ...extra })
  const bookmarks = Array.from({ length: 12 }, (_, i) => bm('b' + i))
  bookmarks.push(bm('gone', { deletedAt: 1 }))
  const ds = {
    bookmarks,
    siblingGroups: [],
    categories: [{ id: 'c1', name: '工具' }],
    customAttributes: [],
    bookmarkMap: Object.fromEntries(bookmarks.map((b) => [b.id, b])),
    groupMap: { g1: { id: 'g1', name: '工作台', bookmarkIds: [...bookmarks.map((b) => b.id), 'missing'] } },
  }
  const ui = { focusedGroupId: 'g1', curCat: 'c1', batchMode: true, batchSelected: ['b1', 'gone'] }
  return { ds, ui } as never as { ds: Parameters<typeof collectViewContext>[0]; ui: Parameters<typeof collectViewContext>[1] }
}

describe('collectViewContext', () => {
  it('聚焦组取前 10 条并记录截断前总数（剔除软删与悬空 id）；批量选中同理', () => {
    const { ds, ui } = makeStores()
    const v = collectViewContext(ds, ui)
    expect(v.focusedGroupName).toBe('工作台')
    expect(v.focusedGroupTotal).toBe(12)
    expect(v.focusedGroupBookmarks).toHaveLength(10)
    expect(v.currentCategoryName).toBe('工具')
    expect(v.selectedTotal).toBe(1)
  })
})

describe('collectLibraryContext', () => {
  it('只有提问涉及标签 / 回收站时才注入对应明细', () => {
    const { ds, ui } = makeStores()
    expect(collectLibraryContext(ds, ui, '推荐几个网站', true).untaggedBookmarks).toBeUndefined()
    const tag = collectLibraryContext(ds, ui, '帮我补打标签', true)
    expect(tag.untaggedStats?.totalCount).toBe(12)
    expect(tag.untaggedBookmarks).toHaveLength(12)
    expect(collectLibraryContext(ds, ui, '看看回收站', true).trashedBookmarks).toHaveLength(1)
  })
})
