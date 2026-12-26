/**
 * 书签重复审查（2026-12-25）· 新增入口与合并部分：把「现在就是这样」的行为钉下来，供修复前对照。
 *
 * 用例名带【现状】的断言的是有问题的当前行为，修复时应改成期望行为，不是要保留的约定。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { shallowMount } from '@vue/test-utils'

const choice = vi.hoisted(() => ({ next: 'sibling' as string | null, during: null as null | (() => void) }))
vi.mock('../../lib/toast.js', () => ({
  toast: vi.fn(), toastWithUndo: vi.fn(),
  showConfirm: vi.fn(async () => true),
  showChoice: vi.fn(async () => { choice.during?.(); return choice.next }),
}))
vi.mock('../../stores/app.js', () => ({
  saveAppData: vi.fn(async () => true), debouncedSaveAppData: vi.fn(),
  useAppStore: () => ({ save: vi.fn() }),
}))

import AiInlineCard from '../../components/cards/AiInlineCard.vue'
import { useDataStore } from '../../stores/data.js'
import { markDataReady } from '../../lib/dataReady.js'
import { saveBm, bmForm, saveFromExtension, findDuplicateBookmarks } from '../../composables/domain/useBookmark.js'
import { quickSaveUrl } from '../../composables/domain/quickSave.js'
import { _mergeBookmarks } from '../../composables/domain/useDataIO.js'
import { useAiChat } from '../../composables/domain/useAiChat.js'
import { executeManageBookmarks } from '../../lib/ai/agent/bookmarks.js'
import { mergeDuplicateBookmarks } from '../../lib/ai/siteActions.js'
import { createDedupDraftDiff, applyDraftDiff } from '../../lib/ai/draftDiff.js'
import { findDuplicateCandidates, normalizeUrlForDedup } from '../../lib/ai/localClustering.js'
import { popUndoAction, clearUndoStack } from '../../lib/ai/siteUndoStack.js'
import { bookmarkUrlKey, isExactDuplicate } from '../../lib/bookmarkDedup.js'
import { normalizeSyncUrl } from '../../composables/domain/syncDedup.js'

let ds: ReturnType<typeof useDataStore>
const app = { save: vi.fn() } as never
const URL_X = 'https://a.example/x'
const bm = (id: string, url: string, extra: Record<string, unknown> = {}) => ({
  id, title: id, url, username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized', parentId: null,
  order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1, ...extra,
}) as never
const alive = () => ds.bookmarks.filter(b => !b.deletedAt)
const card = (url: string, extra: Record<string, unknown> = {}) => ({ title: 'X', url, notes: '', highlight: '', tag: '', icon: '', ...extra }) as never
const fillForm = (url: string, id = '') => Object.assign(bmForm, {
  id, url, title: 't', username: '', password: '', notes: '', icon: '', iconDark: '', categoryId: '', parentId: null, attributes: {},
  _aiOrigin: null, _requireEncryption: false,
})

beforeEach(() => {
  ds = useDataStore()
  ds.bookmarks = []; ds.siblingGroups = []; ds.categories = []; ds.customAttributes = []
  ds._syncMaps()
  markDataReady()
  clearUndoStack()
  choice.next = 'sibling'; choice.during = null
})

describe('四套规则对同一对网址的判断', () => {
  const same = (a: string, b: string) => ({
    手动: isExactDuplicate(a, b),
    同步与导入: normalizeSyncUrl(a) === normalizeSyncUrl(b),
    从分享保存: bookmarkUrlKey(a) === bookmarkUrlKey(b),
    AI合并: normalizeUrlForDedup(a) === normalizeUrlForDedup(b),
  })
  it.each([
    ['协议不同', 'http://a.example/x', URL_X, [false, false, true, true]],
    ['www', 'https://www.a.example/x', URL_X, [false, false, true, true]],
    ['子页末尾斜杠', 'https://a.example/x/', URL_X, [false, true, true, true]],
    ['首页末尾斜杠', 'https://a.example/', 'https://a.example', [true, true, true, true]],
    ['跟踪参数', `${URL_X}?utm_source=wx`, URL_X, [false, false, false, true]],
    ['页内锚点', `${URL_X}#top`, URL_X, [false, false, true, true]],
    // 以下几对其实是不同页面，判成重复就是误判
    ['单页应用路由', 'https://a.example/#/a', 'https://a.example/#/b', [false, false, true, true]],
    ['路径大小写', 'https://youtu.be/AbC', 'https://youtu.be/aBc', [false, false, true, false]],
    ['端口', 'http://localhost:3000/', 'http://localhost:5173/', [false, false, false, true]],
    ['有含义的 from 参数', 'https://a.example/t?from=en', 'https://a.example/t?from=ja', [false, false, false, true]],
  ])('%s', (_n, a, b, want) => {
    expect(Object.values(same(a, b))).toEqual(want)
  })
})

describe('新增入口', () => {
  it('手动、快速保存、扩展 / 手机分享：完全相同会拦下', async () => {
    ds.addBookmark(bm('old', URL_X))
    fillForm(URL_X); await saveBm()
    expect((await quickSaveUrl(URL_X)).status).toBe('duplicate')
    expect(saveFromExtension(URL_X)).toBe(false)
    expect(alive()).toHaveLength(1)
  })

  it.each([['http', 'http://a.example/x'], ['www', 'https://www.a.example/x'], ['斜杠', `${URL_X}/`], ['跟踪参数', `${URL_X}?utm_source=wx`]])(
    '【现状】ext_save / 手机分享只差 %s 就静默再存一份；手动与快速保存用同一判断，也不算重复', async (_n, url) => {
      ds.addBookmark(bm('old', URL_X))
      expect(findDuplicateBookmarks(url).exact).toBeNull()
      expect(saveFromExtension(url)).toBe(true)
      expect(alive()).toHaveLength(2)
    })

  it.each([['斜杠', `${URL_X}/`, 1], ['跟踪参数', `${URL_X}?utm_source=wx`, 1], ['http', 'http://a.example/x', 0], ['www', 'https://www.a.example/x', 0]])(
    '【现状】手动添加只差 %s：斜杠 / 参数会问「子书签还是同级」，协议 / www 什么都不问，最后都存成两份', async (_n, url, asked) => {
      const { showChoice } = await import('../../lib/toast.js')
      ds.addBookmark(bm('old', URL_X))
      fillForm(url); await saveBm()
      expect(vi.mocked(showChoice)).toHaveBeenCalledTimes(asked)
      expect(alive()).toHaveLength(2)
    })

  it('连点保存：手动、快速保存、扩展都只存一份', async () => {
    fillForm(URL_X); await Promise.all([saveBm(), saveBm()])
    expect(alive()).toHaveLength(1)
    await Promise.all([quickSaveUrl('https://b.example/y'), quickSaveUrl('https://b.example/y')])
    expect(alive()).toHaveLength(2)
    saveFromExtension('https://c.example/z'); saveFromExtension('https://c.example/z')
    expect(alive()).toHaveLength(3)
  })

  it('【现状】「作为子书签还是同级」弹窗开着时，同一网址从别处进来 → 选完仍会再存一份', async () => {
    ds.addBookmark(bm('root', 'https://a.example'))
    choice.during = () => ds.addBookmark(bm('synced', URL_X))
    fillForm(URL_X); await saveBm()
    expect(alive().filter(b => b.url === URL_X)).toHaveLength(2)
  })

  it('【现状】编辑书签时把网址改成已有的，不查重', async () => {
    ds.addBookmark(bm('a', URL_X)); ds.addBookmark(bm('b', 'https://b.example/y'))
    fillForm(URL_X, 'b'); await saveBm()
    expect(alive().filter(b => b.url === URL_X)).toHaveLength(2)
  })

  const addByAi = (args: Record<string, unknown>) =>
    executeManageBookmarks({ action: 'add', title: 'X', ...args } as never, { ds, app } as never)
  const VARIANTS = [URL_X, `${URL_X}/`, 'http://a.example/x', 'https://www.a.example/x', `${URL_X}?utm_source=wx`, `${URL_X}#top`]
  const OTHERS = ['https://a.example/X', 'https://a.example:8443/x', `${URL_X}?from=en`, `${URL_X}#/a`, `${URL_X}#!b`, `${URL_X}/y`]

  it.each(VARIANTS)('AI 对话添加 %s：已有同一页 → 不添加、说明在哪，也不留下空标签', async (url) => {
    ds.addBookmark(bm('old', URL_X))
    const res = await addByAi({ url, tags: ['新标签'] })
    expect(res.success).toBe(false)
    expect(res.message).toContain('「old」')
    expect(alive()).toHaveLength(1)
    expect(ds.customAttributes).toHaveLength(0)
  })

  it.each(OTHERS)('AI 对话添加 %s：不同页面照常添加', async (url) => {
    ds.addBookmark(bm('old', URL_X))
    expect((await addByAi({ url })).success).toBe(true)
    expect(alive()).toHaveLength(2)
  })

  it('AI 对话添加：用户明确要求可再存一份；回收站里的不算已有', async () => {
    ds.addBookmark(bm('old', URL_X))
    expect((await addByAi({ url: URL_X, allowDuplicate: true })).success).toBe(true)
    expect(alive()).toHaveLength(2)
    ds.bookmarks = [bm('gone', URL_X, { deletedAt: 5 })]; ds._syncMaps()
    expect((await addByAi({ url: URL_X })).success).toBe(true)
  })

  const turnOf = (...candidates: unknown[]) => ({ id: 't', role: 'assistant', content: '', timestamp: 1, candidates }) as never

  it('发现好站：单独存过一张卡后再点「全部存入」，只存剩下的，存完按钮消失', () => {
    const turn = turnOf(card(URL_X), card('https://b.example/y')) as { candidates: never[] }
    const wrapper = shallowMount(AiInlineCard, { props: { candidate: turn.candidates[0] } })
    ;(wrapper.vm as unknown as { saveToVault: () => void }).saveToVault()
    const ai = useAiChat()
    expect(ai.hasUnaddedInTurn(turn as never)).toBe(true)
    ai.addAllInTurn(turn as never)
    expect(alive().map(b => b.url).sort()).toEqual([URL_X, 'https://b.example/y'])
    expect(ai.hasUnaddedInTurn(turn as never)).toBe(false)
    ai.addAllInTurn(turn as never)
    expect(alive()).toHaveLength(2)
  })

  it.each(VARIANTS)('发现好站：库里早有同一页（推荐的是 %s）→ 不重复存，也不显示「全部存入」', (url) => {
    ds.addBookmark(bm('old', URL_X))
    const ai = useAiChat()
    expect(ai.hasUnaddedInTurn(turnOf(card(url)))).toBe(false)
    ai.addAllInTurn(turnOf(card(url)))
    expect(alive()).toHaveLength(1)
  })

  it('发现好站：同一批里重复的只存一份，不同页面都存；从书签里删掉后可以再存', () => {
    const ai = useAiChat()
    ai.addAllInTurn(turnOf(...VARIANTS.map(u => card(u)), ...OTHERS.map(u => card(u))))
    expect(alive()).toHaveLength(1 + OTHERS.length)
    ds.deleteBookmark(alive().find(b => b.url === URL_X)!.id)
    expect(ai.hasUnaddedInTurn(turnOf(card(URL_X)))).toBe(true)
  })

  it('导入：完全相同与只差斜杠会跳过；【现状】只差协议 / www / 跟踪参数会再存一份', () => {
    ds.addBookmark(bm('old', URL_X))
    const r = _mergeBookmarks(ds, [bm('i1', URL_X), bm('i2', `${URL_X}/`), bm('i3', 'http://a.example/x'), bm('i4', 'https://www.a.example/x'), bm('i5', `${URL_X}?utm_source=wx`)])
    expect(r.imported).toBe(3)
  })

  it('【现状】删除后重新存了一份，再从回收站还原旧的 → 两份', () => {
    ds.addBookmark(bm('old', URL_X))
    ds.deleteBookmark('old')
    expect(saveFromExtension(URL_X)).toBe(true)
    ds.restoreBookmark('old')
    expect(alive()).toHaveLength(2)
  })
})

describe('合并重复书签', () => {
  const run = async (kind: string) => {
    if (kind === '直接合并') await mergeDuplicateBookmarks({ ds, app })
    else await applyDraftDiff(createDedupDraftDiff({ duplicates: findDuplicateCandidates(ds.bookmarks) }), { ds, app })
  }
  const kinds = [['直接合并'], ['预览后应用']]

  it.each(kinds)('%s：备注、使用次数、子书签、所在组会并过来', async (kind) => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10, notes: '甲' }))
    ds.addBookmark(bm('dup', URL_X, { notes: '乙', useCount: 1 }))
    ds.addBookmark(bm('kid', 'https://a.example/x/1', { parentId: 'dup' }))
    ds.addGroup({ id: 'g', name: 'g', categoryId: 'uncategorized', icon: '', order: 0, isExpanded: false, attributes: {}, bookmarkIds: ['dup'], notes: '', useCount: 0, updatedAt: 1 } as never)
    await run(kind)
    expect(ds.bookmarkMap.main.notes).toBe('甲\n乙')
    expect(ds.bookmarkMap.main.useCount).toBe(11)
    expect(ds.bookmarkMap.kid.parentId).toBe('main')
    expect(ds.groupMap.g.bookmarkIds).toEqual(['main'])
  })

  it.each(kinds)('【现状】%s：副本的账号、密码、置顶、图标不会并过来，也没有提示', async (kind) => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10 }))
    ds.addBookmark(bm('dup', URL_X, { username: 'me', password: 'cHc=', pinnedAt: 5, icon: 'data:x' }))
    await run(kind)
    const m = ds.bookmarkMap.main
    expect([m.username, m.password, m.pinnedAt, m.icon]).toEqual(['', '', undefined, ''])
    expect(ds.bookmarkMap.dup.deletedAt).toBeTruthy()
  })

  it.each(kinds)('【现状】%s：两条账号密码不同的也会合并', async (kind) => {
    ds.addBookmark(bm('work', URL_X, { username: 'work', password: 'YQ==', useCount: 5 }))
    ds.addBookmark(bm('home', URL_X, { username: 'home', password: 'Yg==' }))
    await run(kind)
    expect(alive().map(b => b.id)).toEqual(['work'])
  })

  it.each(kinds)('【现状】%s：主书签标签为 false、副本为 true 时标签丢失', async (kind) => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10, attributes: { ai: false } }))
    ds.addBookmark(bm('dup', URL_X, { attributes: { ai: true } }))
    await run(kind)
    expect(ds.bookmarkMap.main.attributes.ai).toBe(false)
  })

  it.each(kinds)('【现状】%s：笔记正文里的卡片仍指向被删的那条', async (kind) => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10 }))
    ds.addBookmark(bm('dup', URL_X))
    const notes = '<p><span class="group-inline-card" data-bm-id="dup">x</span></p>'
    ds.addGroup({ id: 'g', name: 'g', categoryId: 'uncategorized', icon: '', order: 0, isExpanded: false, attributes: {}, bookmarkIds: ['dup'], notes, useCount: 0, updatedAt: 1 } as never)
    await run(kind)
    expect(ds.groupMap.g.bookmarkIds).toEqual(['main'])
    expect(ds.groupMap.g.notes).toContain('data-bm-id="dup"')
  })

  it.each([
    ['单页应用不同页面', 'https://a.example/#/a', 'https://a.example/#/b'],
    ['本机不同端口', 'http://localhost:3000/', 'http://localhost:5173/'],
    ['from 参数有含义', 'https://a.example/t?from=en', 'https://a.example/t?from=ja'],
  ])('【现状】把不同页面当成重复合并：%s', async (_n, a, b) => {
    ds.addBookmark(bm('p1', a)); ds.addBookmark(bm('p2', b))
    await run('直接合并')
    expect(alive()).toHaveLength(1)
  })

  it('子书签与组里的副本：子书签不参与查找，永远不会被清理', () => {
    ds.addBookmark(bm('main', URL_X)); ds.addBookmark(bm('p', 'https://p.example'))
    ds.addBookmark(bm('kid', URL_X, { parentId: 'p' }))
    expect(findDuplicateCandidates(ds.bookmarks)).toEqual([])
  })

  it.each(kinds)('%s：立刻撤销能还原书签、备注、子书签、组', async (kind) => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10, notes: '甲' }))
    ds.addBookmark(bm('dup', URL_X, { notes: '乙', username: 'me' }))
    ds.addBookmark(bm('kid', 'https://a.example/x/1', { parentId: 'dup' }))
    ds.addGroup({ id: 'g', name: 'g', categoryId: 'uncategorized', icon: '', order: 0, isExpanded: false, attributes: {}, bookmarkIds: ['dup'], notes: '', useCount: 0, updatedAt: 1 } as never)
    await run(kind)
    await popUndoAction()!.revert()
    expect(ds.bookmarkMap.main.notes).toBe('甲')
    expect(ds.bookmarkMap.dup).toMatchObject({ notes: '乙', username: 'me' })
    expect(ds.bookmarkMap.dup.deletedAt).toBeUndefined()
    expect(ds.bookmarkMap.kid.parentId).toBe('dup')
    expect(ds.groupMap.g.bookmarkIds).toEqual(['dup'])
  })

  it.each(kinds)('【现状】%s：合并后又改了备注再撤销，新改的备注被旧值盖掉', async (kind) => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10, notes: '甲' }))
    ds.addBookmark(bm('dup', URL_X, { notes: '乙' }))
    await run(kind)
    ds.updateBookmark('main', { notes: '合并后写的' })
    await popUndoAction()!.revert()
    expect(ds.bookmarkMap.main.notes).toBe('甲')
  })
})
