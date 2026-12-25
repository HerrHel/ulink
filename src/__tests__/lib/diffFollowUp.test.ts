/** 草稿应用后的下一步：整理完接补齐、补齐完给搜索例子、没轮到的接着做；以及采纳统计 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const h = vi.hoisted(() => ({ track: vi.fn() }))
vi.mock('../../lib/funnel.js', async (orig) => ({ ...(await orig<object>()), trackFunnel: h.track }))
vi.mock('../../lib/toast.js', () => ({ toast: vi.fn() }))

import { useAiActionCards, type AiActionCardsContext } from '../../composables/domain/useAiActionCards.js'
import { createInboxZeroDraftDiff, type DraftDiffPayload } from '../../lib/ai/draftDiff.js'
import { createEnrichDraftDiff } from '../../lib/ai/enrichApply.js'
import { buildDraftDiffActionCard, buildInboxZeroActionCard } from '../../lib/ai/siteHitl.js'
import { parseEnrichIntent, parseInboxIntent } from '../../lib/ai/siteIntents.js'
import { parseSearchReply } from '../../lib/ai/suggestedReplies.js'
import { clearUndoStack, popUndoAction } from '../../lib/ai/siteUndoStack.js'
import { createSuggestedReplyHandler } from '../../components/chat/chatStreamController.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { loadLocale, setLocale, t, tN } from '../../i18n/index.js'
import { UI_STATE_KEY } from '../../config/constants.js'
import type { ChatActionCard, ChatTurn } from '../../lib/ai/chatSessions.js'
import type { Bookmark } from '../../types.js'

const bm = (i: number, extra: Partial<Bookmark> = {}): Bookmark => ({
  id: `x${i}`, title: `站点${i}`, url: `https://s${i}.example.com/`, icon: '', username: '', password: '',
  notes: '', categoryId: 'uncategorized', parentId: null, order: i, useCount: 0, attributes: {}, isExpanded: false,
  createdAt: 1, updatedAt: 1, ...extra,
} as Bookmark)

let ds: ReturnType<typeof useDataStore>
beforeEach(() => {
  setLocale('zh-CN')
  localStorage.clear()
  clearUndoStack()
  h.track.mockClear()
  ds = useDataStore()
  ds.categories = [{ id: 'dev', name: '开发', icon: 'star', color: '', order: 1 }] as never
  ds.customAttributes = []
  ds.bookmarks = [1, 2, 3].map((i) => bm(i))
  ds._syncMaps()
})

const inboxDiff = () => createInboxZeroDraftDiff({
  assignableClusters: [{ suggestedCategoryId: 'dev', suggestedCategoryName: '开发', bookmarks: ds.bookmarks.slice() }],
  relations: [], bookmarkMap: ds.bookmarkMap, categoryMap: ds.categoryMap,
})
const enrichDiff = (tags: string[][]) => createEnrichDraftDiff(ds.bookmarks.map((bookmark, i) => ({ bookmark, notes: '用途', tags: tags[i] })))

/** 点「应用」，返回随后追加的那条回复 */
async function apply(card: ChatActionCard): Promise<ChatTurn> {
  const chatTurns = ref<ChatTurn[]>([])
  const api = useAiActionCards({
    ds, ui: useUIStore(), chatTurns, sessions: ref([]), currentSessionId: ref('s1'), t, tN,
  } as unknown as AiActionCardsContext)
  await api.handleActionCardClick(card, {} as ChatTurn)
  return chatTurns.value[chatTurns.value.length - 1]
}
const applyDiff = (d: DraftDiffPayload) => apply(d.actionName === 'apply_enrich_diff' ? buildDraftDiffActionCard(d) : buildInboxZeroActionCard(3, d))

describe('整理未分类应用之后', () => {
  it('提示缺备注或标签的数量，按钮说法能被识别为补齐', async () => {
    ds.bookmarks[0].notes = '有备注'
    ds.customAttributes = [{ id: 'tag', name: '标签', type: 'boolean' }]
    ds.bookmarks[0].attributes = { tag: true }
    const turn = await applyDiff(inboxDiff())
    expect(turn.content).toContain('还有 2 个书签缺备注或标签')
    expect(turn.suggestedReplies).toEqual(['补齐备注和标签'])
  })

  it('还有没轮到的：先接着整理，再补齐', async () => {
    const d = inboxDiff()
    d.nextReplies = [t('aiCmd.inboxNext')]
    expect((await applyDiff(d)).suggestedReplies).toEqual(['整理未分类', '补齐备注和标签'])
  })

  it('关掉了 AI：不提示补齐', async () => {
    localStorage.setItem(UI_STATE_KEY, JSON.stringify({ aiEnabled: false }))
    const turn = await applyDiff(inboxDiff())
    expect(turn.content).not.toContain('缺备注')
    expect(turn.suggestedReplies).toBeUndefined()
  })

  it('两种语言的按钮说法都能触发对应动作', async () => {
    for (const loc of ['zh-CN', 'en-US'] as const) {
      setLocale(loc)
      await loadLocale(loc)
      expect(parseEnrichIntent(t('aiCmd.followEnrichReply')), loc).toMatchObject({ notes: true, tags: true, rewrite: false })
      expect(parseInboxIntent(t('aiCmd.inboxNext')), loc).toBe(true)
      expect(parseSearchReply(t('ai.reply.searchTag', { tag: 'A 设计' })), loc).toBe('A 设计')
    }
    setLocale('zh-CN')
  })
})

describe('补齐应用之后', () => {
  it('用这次补上、覆盖最多的标签给搜索例子；没轮到的按钮不丢', async () => {
    const d = enrichDiff([['设计'], ['设计', '影音'], ['影音', '设计']])
    d.nextReplies = ['继续补齐备注和标签']
    const turn = await applyDiff(d)
    expect(turn.content).toContain('有 3 个带「设计」标签')
    expect(turn.suggestedReplies).toEqual(['继续补齐备注和标签', '在书签里搜「设计」'])
  })

  it('标签都只用在一个书签上，或只补了备注：不硬凑例子', async () => {
    expect((await applyDiff(enrichDiff([['甲'], ['乙'], ['丙']]))).suggestedReplies).toBeUndefined()
  })

  it('点搜索按钮：本地搜索，不发给 AI', () => {
    const ui = useUIStore()
    ui.activeView = 'ai'
    ui.curCat = 'dev'
    ui.isMobile = true
    ui.panels.detail = true
    const resubmitQuery = vi.fn()
    createSuggestedReplyHandler({ resubmitQuery, handleActionCardClick: vi.fn(), addAllInTurn: vi.fn(), handleSaveAsNewNote: vi.fn() })(
      '在书签里搜「设计」', { id: 'a', role: 'assistant', content: 'x', timestamp: 1 })
    expect(resubmitQuery).not.toHaveBeenCalled()
    expect(ui).toMatchObject({ activeView: 'bookmarks', curCat: 'all', searchQuery: '设计' })
    expect(ui.panels.detail).toBe(false)
  })
})

describe('采纳统计', () => {
  it('应用与撤销各报一次，整理和补齐分开计', async () => {
    await applyDiff(inboxDiff())
    await popUndoAction()!.revert()
    await applyDiff(enrichDiff([['设计'], ['设计'], ['设计']]))
    expect(h.track.mock.calls.flat()).toEqual(['organize_apply', 'organize_undo', 'enrich_apply'])
  })

  it('一项都没勾：不算应用，也不给下一步', async () => {
    const d = inboxDiff()
    d.items.forEach((i) => { i.selected = false })
    expect((await applyDiff(d)).suggestedReplies).toBeUndefined()
    expect(h.track).not.toHaveBeenCalled()
  })
})
