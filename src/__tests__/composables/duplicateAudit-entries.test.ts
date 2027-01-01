/**
 * 书签重复审查（2026-12-25）· 新增入口与合并部分。新增入口已统一用 lib/samePage.ts 判断。
 *
 * 合并的查找、补齐与撤销见 lib/ai/mergeBookmarks.ts；这里同时跑「直接合并」与「预览后应用」两条路。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, shallowMount } from '@vue/test-utils'

const choice = vi.hoisted(() => ({ next: 'sibling' as string | null, during: null as null | (() => void) }))
vi.mock('../../lib/toast.js', () => ({
  toast: vi.fn(), toastWithUndo: vi.fn(), toastWithAction: vi.fn(),
  showConfirm: vi.fn(async () => true),
  showChoice: vi.fn(async () => { choice.during?.(); return choice.next }),
}))
vi.mock('../../stores/app.js', () => ({
  saveAppData: vi.fn(async () => true), debouncedSaveAppData: vi.fn(),
  useAppStore: () => ({ save: vi.fn() }),
}))

import GroupEditor from '../../components/editor/GroupEditor.vue'
import { EditorManager } from '../../lib/editor.js'
import AiInlineCard from '../../components/cards/AiInlineCard.vue'
import { useDataStore } from '../../stores/data.js'
import { markDataReady } from '../../lib/dataReady.js'
import { showChoice, toastWithAction } from '../../lib/toast.js'
import { saveBm, bmForm, openBmModal, saveFromExtension, confirmUrlEdit } from '../../composables/domain/useBookmark.js'
import { quickSaveUrl } from '../../composables/domain/quickSave.js'
import { _mergeBookmarks } from '../../composables/domain/useDataIO.js'
import { useAiChat } from '../../composables/domain/useAiChat.js'
import { executeManageBookmarks } from '../../lib/ai/agent/bookmarks.js'
import { mergeDuplicateBookmarks } from '../../lib/ai/siteActions.js'
import { createDedupDraftDiff, applyDraftDiff } from '../../lib/ai/draftDiff.js'
import { findDuplicateCandidates, findNestedDuplicates } from '../../lib/ai/localClustering.js'
import { popUndoAction, clearUndoStack } from '../../lib/ai/siteUndoStack.js'
import { preparePasswordCompare } from '../../lib/ai/mergeBookmarks.js'
import { useE2EStore } from '../../stores/e2e.js'
import { samePageKey } from '../../lib/samePage.js'
import { openSaveForPage } from '../../composables/useExtPanel.js'
import { countRestoredDuplicates } from '../../components/modals/trashOps.js'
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
  bmForm._confirmedKey = ''
  vi.mocked(showChoice).mockClear()
})

describe('两种用途的判断口径', () => {
  // 新增入口最宽（只提示）；同步去重与导入最严（没人确认）；合并用「同一页」＋账号不冲突，且须用户确认
  const same = (a: string, b: string) => [
    samePageKey(a) === samePageKey(b),
    normalizeSyncUrl(a) === normalizeSyncUrl(b),
  ]
  it.each([
    ['协议不同', 'http://a.example/x', URL_X, [true, false]],
    ['www', 'https://www.a.example/x', URL_X, [true, false]],
    ['子页末尾斜杠', 'https://a.example/x/', URL_X, [true, true]],
    ['首页末尾斜杠', 'https://a.example/', 'https://a.example', [true, true]],
    ['跟踪参数', `${URL_X}?utm_source=wx`, URL_X, [true, false]],
    ['页内锚点', `${URL_X}#top`, URL_X, [true, false]],
    ['单页应用路由', 'https://a.example/#/a', 'https://a.example/#/b', [false, false]],
    ['路径大小写', 'https://youtu.be/AbC', 'https://youtu.be/aBc', [false, false]],
    ['端口', 'http://localhost:3000/', 'http://localhost:5173/', [false, false]],
    ['有含义的 from 参数', 'https://a.example/t?from=en', 'https://a.example/t?from=ja', [false, false]],
  ])('%s', (_n, a, b, want) => {
    expect(same(a, b)).toEqual(want)
  })
})

const VARIANTS = [URL_X, `${URL_X}/`, 'http://a.example/x', 'https://www.a.example/x', `${URL_X}?utm_source=wx`, `${URL_X}#top`]
const OTHERS = ['https://a.example/X', 'https://a.example:8443/x', `${URL_X}?from=en`, `${URL_X}#/a`, `${URL_X}#!b`, `${URL_X}/y`]

describe('新增入口', () => {
  it.each(VARIANTS)('快速保存、扩展退回保存 / 手机分享 %s：已有同一页 → 不直接存，点「仍然保存」才存', async (url) => {
    ds.addBookmark(bm('old', URL_X))
    expect(await quickSaveUrl(url)).toMatchObject({ status: 'duplicate', title: 'old' })
    expect(saveFromExtension(url)).toBe(false)
    expect(alive()).toHaveLength(1)
    expect((await quickSaveUrl(url, true)).status).toBe('saved')
    vi.mocked(toastWithAction).mock.lastCall![2]()
    expect(alive()).toHaveLength(3)
  })

  it.each(OTHERS)('快速保存、扩展退回保存 %s：不同页面照常存', async (url) => {
    ds.addBookmark(bm('old', URL_X))
    expect(saveFromExtension(url)).toBe(true)
    ds.deleteBookmark(alive().find(b => b.id !== 'old')!.id)
    expect((await quickSaveUrl(url)).status).toBe('saved')
  })

  it.each(VARIANTS)('手动添加 %s：已有同一页 → 先问；返回则不存且填写内容还在，选「仍然保存」才存', async (url) => {
    ds.addBookmark(bm('old', URL_X))
    fillForm(url); bmForm.username = '小号'
    choice.next = null; await saveBm()
    expect(alive()).toHaveLength(1)
    expect(bmForm).toMatchObject({ url, username: '小号' })
    choice.next = 'keep'; await saveBm()
    expect(alive()).toHaveLength(2)
    expect(ds.bookmarks[ds.bookmarks.length - 1]).toMatchObject({ username: '小号', parentId: null })
    expect(vi.mocked(showChoice)).toHaveBeenCalledTimes(2)
  })

  it('手动添加：选「打开已有的」→ 切到那条的编辑，不新增；网址一字不差的优先', async () => {
    ds.addBookmark(bm('slash', `${URL_X}/`)); ds.addBookmark(bm('old', URL_X))
    fillForm(URL_X); choice.next = 'view'; await saveBm()
    expect(alive()).toHaveLength(2)
    expect(bmForm.id).toBe('old')
  })

  it('手动添加：选过「仍然保存」后因故没存成，再点保存不重复问；重新打开弹窗要重新问', async () => {
    ds.addBookmark(bm('old', URL_X))
    fillForm(URL_X); choice.next = 'keep'
    const add = vi.spyOn(ds, 'addBookmark').mockReturnValueOnce(false as never)
    await saveBm(); await saveBm()
    add.mockRestore()
    expect(alive()).toHaveLength(2)
    expect(vi.mocked(showChoice)).toHaveBeenCalledTimes(1)
    await openBmModal(); bmForm.url = URL_X; choice.next = null; await saveBm()
    expect(vi.mocked(showChoice)).toHaveBeenCalledTimes(2)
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

  it('「作为子书签还是同级」弹窗开着时，同一网址从别处进来 → 选完再问一次，不悄悄存成两份', async () => {
    ds.addBookmark(bm('root', 'https://a.example'))
    choice.during = () => { if (!ds.bookmarkMap.synced) ds.addBookmark(bm('synced', URL_X)) }
    fillForm(URL_X); await saveBm()
    expect(vi.mocked(showChoice)).toHaveBeenCalledTimes(2)
    expect(alive().filter(b => b.url === URL_X)).toHaveLength(1)
  })

  it('编辑书签时把网址改成已有的 → 先问；没改网址或只改写法不问', async () => {
    ds.addBookmark(bm('a', URL_X)); ds.addBookmark(bm('b', 'https://b.example/y'))
    fillForm(`${URL_X}/`, 'b'); choice.next = null; await saveBm()
    expect(ds.bookmarkMap.b.url).toBe('https://b.example/y')
    choice.next = 'keep'; await saveBm()
    expect(ds.bookmarkMap.b.url).toBe(`${URL_X}/`)
    vi.mocked(showChoice).mockClear()
    expect(await confirmUrlEdit('b', URL_X)).toBe(true)
    expect(await confirmUrlEdit('b', 'https://c.example')).toBe(true)
    expect(vi.mocked(showChoice)).not.toHaveBeenCalled()
  })

  it('扩展侧边栏：保存当前页时已收藏则打开编辑；拖进来的链接先问，选「仍然保存」后不再问第二次', async () => {
    ds.addBookmark(bm('old', URL_X))
    const tab = { url: 'http://a.example/x', title: '标题' }
    await openSaveForPage(tab)
    expect(bmForm.id).toBe('old')
    expect(vi.mocked(showChoice)).not.toHaveBeenCalled()
    choice.next = 'keep'; await openSaveForPage(tab, true)
    expect(bmForm).toMatchObject({ id: '', url: tab.url })
    await saveBm()
    expect(alive()).toHaveLength(2)
    expect(vi.mocked(showChoice)).toHaveBeenCalledTimes(1)
  })

  const addByAi = (args: Record<string, unknown>) =>
    executeManageBookmarks({ action: 'add', title: 'X', ...args } as never, { ds, app } as never)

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

  it.each(VARIANTS)('单张推荐卡 %s：已有同一页显示已收藏', (url) => {
    ds.addBookmark(bm('old', URL_X))
    const w = shallowMount(AiInlineCard, { props: { candidate: card(url) } })
    expect(w.find('.inline-save-btn').exists()).toBe(false)
  })

  it('导入没法逐条询问，只跳过网址一致（或只差末尾斜杠）的，其余写法照常导入，免得备份恢复时丢书签', () => {
    ds.addBookmark(bm('old', URL_X))
    const r = _mergeBookmarks(ds, VARIANTS.map((u, i) => bm(`i${i}`, u)))
    expect(r.imported).toBe(4)
  })

  it('导入：同网址的另一个账号、本机那条缺的密码不会被跳过；账号相同或没带账号的仍跳过', () => {
    const imp = (id: string, extra = {}) => _mergeBookmarks(ds, [bm(id, URL_X, extra)]).imported
    ds.addBookmark(bm('work', URL_X, { username: 'work' }))
    expect(imp('plain')).toBe(0)
    expect(imp('same', { username: 'work' })).toBe(0)
    expect(imp('home', { username: 'home', password: 'cHc=' })).toBe(1)
    expect(imp('pw', { username: 'work', password: 'cHc=' })).toBe(1)
    expect(imp('pw2', { username: 'work', password: 'cHc=' })).toBe(0)
  })

  it('删除后重新存了一份，再从回收站还原旧的 → 照常还原，并数出重复供提示', () => {
    ds.addBookmark(bm('old', URL_X)); ds.addBookmark(bm('solo', 'https://b.example'))
    ds.deleteBookmark('old'); ds.deleteBookmark('solo')
    expect(saveFromExtension(`${URL_X}/`)).toBe(true)
    ds.restoreBookmark('old'); ds.restoreBookmark('solo')
    expect(alive()).toHaveLength(3)
    expect(countRestoredDuplicates(ds, [{ type: 'bookmark', id: 'old' }, { type: 'bookmark', id: 'solo' }])).toBe(1)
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

  it.each(kinds)('%s：主书签缺的账号、密码、置顶、图标、分类、标签都补上', async (kind) => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10, attributes: { ai: false, 'dark-invert': false } }))
    ds.addBookmark(bm('dup', `${URL_X}/`, { username: 'me', password: 'cHc=', pinnedAt: 5, icon: 'data:x', iconDark: 'data:d', attributes: { ai: true, 'dark-invert': true } }))
    await run(kind)
    expect(alive().map(b => b.id)).toEqual(['main'])
    // 「图标反色」关闭是明确选择，保留主书签的
    expect(ds.bookmarkMap.main).toMatchObject({
      username: 'me', password: 'cHc=', pinnedAt: 5, icon: 'data:x', iconDark: 'data:d', attributes: { ai: true, 'dark-invert': false },
    })
  })

  it.each(kinds)('%s：账号不同、密码不同、只有密码对不上号的都留着', async (kind) => {
    ds.addBookmark(bm('work', URL_X, { username: 'work', password: 'YQ==', useCount: 5 }))
    ds.addBookmark(bm('home', URL_X, { username: 'home', password: 'Yg==' }))
    ds.addBookmark(bm('work2', URL_X, { username: 'work', password: 'Yw==' }))
    ds.addBookmark(bm('anon', URL_X, { password: 'ZA==' }))
    await run(kind)
    expect(alive()).toHaveLength(4)
  })

  it.each(kinds)('%s：同一页有两个账号和一条空白 → 空白的并掉，两个账号各留一条；同账号的照常合并', async (kind) => {
    ds.addBookmark(bm('blank', URL_X, { useCount: 10, notes: '空' }))
    ds.addBookmark(bm('a1', URL_X, { username: 'a', password: 'YQ==' }))
    ds.addBookmark(bm('b1', URL_X, { username: 'b', password: 'Yg==' }))
    ds.addBookmark(bm('a2', URL_X, { username: 'a', notes: '甲' }))
    await run(kind)
    expect(alive().map(b => b.username).sort()).toEqual(['a', 'b'])
    expect(alive().find(b => b.username === 'a')).toMatchObject({ password: 'YQ==' })
    expect(alive().map(b => b.notes).join()).toMatch(/空/)
    expect(alive().map(b => b.notes).join()).toMatch(/甲/)
  })

  const CIPHER = `${'A'.repeat(44)}.${'B'.repeat(16)}.${'C'.repeat(24)}`
  const enc = (data: string) => ({ encrypted: true, data, iv: 'i', salt: 's' })
  it.each([
    ['账号未解锁', { username: CIPHER }],
    ['备注未解锁', { notes: CIPHER }],
    ['密码都已加密，看不出是否相同', { username: 'me', password: enc('2') }],
  ])('不合并：%s', async (_n, extra) => {
    ds.addBookmark(bm('main', URL_X, { username: 'me', password: enc('1') })); ds.addBookmark(bm('dup', URL_X, extra))
    await run('直接合并')
    expect(alive()).toHaveLength(2)
  })

  const newKey = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const seal = async (plain: string, key: CryptoKey) => {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer)))
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain))
    return { encrypted: true, data: b64(data), iv: b64(iv), salt: b64(crypto.getRandomValues(new Uint8Array(32))) }
  }

  it.each(kinds)('%s：已解锁时，密码加密后不同但其实一样的能合并，真不同或解不开的留着', async (kind) => {
    const key = await newKey(), other = await newKey()
    useE2EStore().setKey(key)
    ds.addBookmark(bm('main', URL_X, { username: 'me', password: await seal('pw', key), useCount: 9 }))
    ds.addBookmark(bm('same', URL_X, { username: 'me', password: await seal('pw', key) }))
    ds.addBookmark(bm('plain', URL_X, { username: 'me', password: btoa('pw') }))
    ds.addBookmark(bm('diff', URL_X, { username: 'me', password: await seal('pw2', key) }))
    ds.addBookmark(bm('broken', URL_X, { username: 'me', password: await seal('pw', other) }))
    // 预览入口（面板、/dedup）在列出之前先比对过密码
    if (kind !== '直接合并') await preparePasswordCompare(ds.bookmarks)
    await run(kind)
    expect(alive().map(b => b.id).sort()).toEqual(['broken', 'diff', 'main'])
  })

  it('锁定后重新查找：加密密码不再当成相同', async () => {
    const key = await newKey()
    useE2EStore().setKey(key)
    ds.addBookmark(bm('a', URL_X, { username: 'me', password: await seal('pw', key) }))
    ds.addBookmark(bm('b', URL_X, { username: 'me', password: await seal('pw', key) }))
    await preparePasswordCompare(ds.bookmarks)
    expect(findDuplicateCandidates(ds.bookmarks)).toHaveLength(1)
    useE2EStore().setKey(null)
    await preparePasswordCompare(ds.bookmarks)
    expect(findDuplicateCandidates(ds.bookmarks)).toHaveLength(0)
  })

  it.each([
    ['https 优先', 'http://www.a.example/x', URL_X, URL_X],
    ['已经是 https 就不换成 http', `${URL_X}?utm_source=a`, 'http://a.example/x', `${URL_X}?utm_source=a`],
    ['去掉跟踪参数', `${URL_X}?utm_source=a`, URL_X, URL_X],
    ['没有更好的就不动', `${URL_X}#top`, `${URL_X}/`, `${URL_X}#top`],
  ])('保留的网址：%s，撤销后还原', async (_n, main, dup, want) => {
    ds.addBookmark(bm('main', main, { useCount: 9 })); ds.addBookmark(bm('dup', dup))
    await run('直接合并')
    expect(ds.bookmarkMap.main.url).toBe(want)
    await popUndoAction()!.revert()
    expect(ds.bookmarkMap.main.url).toBe(main)
  })

  it('AI 预览里写明网址会改用哪条的', () => {
    ds.addBookmark(bm('main', 'http://a.example/x', { useCount: 9 })); ds.addBookmark(bm('dup', URL_X))
    expect(createDedupDraftDiff({ duplicates: findDuplicateCandidates(ds.bookmarks) }).items[0].detail).toContain('网址改用这条的')
  })

  it('涉及子书签的重复只列出来：账号冲突、不同页面、只有顶层的不算', () => {
    ds.addBookmark(bm('p', 'https://p.example')); ds.addBookmark(bm('main', URL_X))
    ds.addBookmark(bm('kid', `${URL_X}/`, { parentId: 'p' })); ds.addBookmark(bm('kid2', `${URL_X}/y`, { parentId: 'p' }))
    ds.addBookmark(bm('u1', 'https://c.example', { username: 'a', parentId: 'p' })); ds.addBookmark(bm('u2', 'https://c.example', { username: 'b' }))
    ds.addBookmark(bm('t1', 'https://d.example')); ds.addBookmark(bm('t2', 'https://d.example/'))
    expect(findNestedDuplicates(ds.bookmarks).map(l => l.map(b => b.id).sort())).toEqual([['kid', 'main']])
  })

  it('加密的密码原样搬到没有密码的那条', async () => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10 })); ds.addBookmark(bm('dup', URL_X, { username: 'me', password: enc('1') }))
    await run('直接合并')
    expect(ds.bookmarkMap.main.password).toEqual(enc('1'))
  })

  it('备注按整行判断是否已有，不会因为碰巧包含几个字就丢掉', async () => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10, notes: 'AIGC 工具\n第二行' }))
    ds.addBookmark(bm('d1', URL_X, { notes: 'AI', updatedAt: 9 })); ds.addBookmark(bm('d2', URL_X, { notes: '第二行' }))
    await run('直接合并')
    expect(ds.bookmarkMap.main.notes).toBe('AIGC 工具\n第二行\nAI')
  })

  const CARD = (id: string) => `<span class="group-inline-card" data-bm-id="${id}">x</span>`
  const addGroup = (bookmarkIds: string[], notes = '') => ds.addGroup({ id: 'g', name: 'g', categoryId: 'uncategorized', icon: '', order: 0, isExpanded: false, attributes: {}, bookmarkIds, notes, useCount: 0, updatedAt: 1 } as never)
  const cardsIn = () => [...ds.groupMap.g.notes!.matchAll(/data-bm-id="([^"]*)"/g)].map(m => m[1])

  it.each(kinds)('%s：笔记正文里的卡片改指主书签，正文不动；撤销后原样还原', async (kind) => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10 })); ds.addBookmark(bm('dup', URL_X))
    const notes = `<p>前 ${CARD('dup')} 后</p>`
    addGroup(['dup'], notes)
    await run(kind)
    expect(cardsIn()).toEqual(['main'])
    expect(ds.groupMap.g.notes).toMatch(/^<p>前 .* 后<\/p>$/)
    await popUndoAction()!.revert()
    expect(ds.groupMap.g).toMatchObject({ notes, bookmarkIds: ['dup'] })
  })

  it.each(kinds)('%s：两条都在同一篇笔记里 → 只留一张卡片；之后又写了字再撤销，字还在、卡片补回', async (kind) => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10 })); ds.addBookmark(bm('dup', URL_X))
    addGroup(['main', 'dup'], `<p>${CARD('main')}${CARD('dup')}</p>`)
    await run(kind)
    expect(cardsIn()).toEqual(['main'])
    ds.updateGroup('g', { notes: ds.groupMap.g.notes + '<p>新写的</p>' })
    await popUndoAction()!.revert()
    expect(cardsIn()).toEqual(['main', 'dup'])
    expect(ds.groupMap.g.notes).toContain('新写的')
    expect(ds.groupMap.g.bookmarkIds).toEqual(['main', 'dup'])
  })

  it('笔记编辑器开着：改的是编辑器里的内容，没存下的字不丢，也能撤销', async () => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10 })); ds.addBookmark(bm('dup', URL_X))
    addGroup(['dup'], `<p>${CARD('dup')}</p>`)
    const w = mount(GroupEditor, { props: { groupId: 'g' }, attachTo: document.body })
    const ed = EditorManager.get('g')!
    EditorManager.withSilent(() => ed.commands.insertContent('刚打的字'))
    await run('直接合并')
    expect(cardsIn()).toEqual(['main'])
    expect(ds.groupMap.g.notes).toContain('刚打的字')
    expect(ed.getHTML()).toBe(ds.groupMap.g.notes)
    await popUndoAction()!.revert()
    expect(ed.getHTML()).toContain('data-bm-id="dup"')
    expect(ed.getHTML()).toContain('刚打的字')
    expect(ed.getHTML()).not.toContain('data-bm-id="main"')
    expect(ds.groupMap.g.bookmarkIds).toEqual(['dup'])
    w.unmount()
  })

  it('组笔记还没解锁时不合并', async () => {
    ds.addBookmark(bm('main', URL_X)); ds.addBookmark(bm('dup', URL_X))
    addGroup(['main', 'dup'], CIPHER)
    await run('直接合并')
    expect(alive()).toHaveLength(2)
  })

  it.each([
    ['单页应用不同页面', 'https://a.example/#/a', 'https://a.example/#/b'],
    ['本机不同端口', 'http://localhost:3000/', 'http://localhost:5173/'],
    ['from 参数有含义', 'https://a.example/t?from=en', 'https://a.example/t?from=ja'],
  ])('不同页面不合并：%s', async (_n, a, b) => {
    ds.addBookmark(bm('p1', a)); ds.addBookmark(bm('p2', b))
    await run('直接合并')
    expect(alive()).toHaveLength(2)
  })

  it.each([
    ['账号改了', () => ds.updateBookmark('dup', { username: 'other' })],
    ['网址改了', () => ds.updateBookmark('dup', { url: 'https://b.example' })],
    ['保留的那条删了', () => ds.deleteBookmark('main')],
  ])('预览之后%s：应用时跳过并说明，不会只删不并', async (_n, change) => {
    ds.addBookmark(bm('main', URL_X, { username: 'me', useCount: 10 })); ds.addBookmark(bm('dup', URL_X))
    const draft = createDedupDraftDiff({ duplicates: findDuplicateCandidates(ds.bookmarks) })
    change()
    const r = await applyDraftDiff(draft, { ds, app })
    expect(r.appliedCount).toBe(0)
    expect(r.message).toContain('1 条没有合并')
    expect(ds.bookmarkMap.dup.deletedAt).toBeFalsy()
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

  it.each(kinds)('%s：合并后改过的备注、密码、标签、次数，撤销时不被旧值盖掉，没改过的还原', async (kind) => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10, notes: '甲' }))
    ds.addBookmark(bm('dup', URL_X, { notes: '乙', username: 'me', password: 'cHc=', pinnedAt: 5, useCount: 2, attributes: { ai: true } }))
    await run(kind)
    ds.updateBookmark('main', { notes: '合并后写的', password: 'bmV3', useCount: 13, attributes: { ai: true, mine: true } })
    await popUndoAction()!.revert()
    expect(ds.bookmarkMap.main).toMatchObject({ notes: '合并后写的', username: 'me', password: 'bmV3', useCount: 11, attributes: { mine: true } })
    expect(ds.bookmarkMap.main.attributes.ai).toBeUndefined()
    expect(ds.bookmarkMap.main.pinnedAt).toBeUndefined()
  })

  it.each(kinds)('%s：副本已从回收站彻底删除后再撤销，主书签补到的账号不能丢', async (kind) => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10 })); ds.addBookmark(bm('dup', URL_X, { username: 'me', password: 'cHc=' }))
    await run(kind)
    ds.permanentDeleteBookmark('dup', { skipPersist: true })
    await popUndoAction()!.revert()
    expect(ds.bookmarkMap.main).toMatchObject({ username: 'me', password: 'cHc=' })
  })

  it('三条并成一条再撤销，各自回到原样', async () => {
    ds.addBookmark(bm('main', URL_X, { useCount: 10, notes: '甲' }))
    ds.addBookmark(bm('d1', URL_X, { notes: '乙', useCount: 1 })); ds.addBookmark(bm('d2', URL_X, { notes: '丙', username: 'me' }))
    const pick = () => alive().map(b => [b.id, b.notes, b.username, b.useCount]).sort()
    const before = pick()
    await run('直接合并')
    expect(ds.bookmarkMap.main).toMatchObject({ username: 'me', useCount: 11 })
    await popUndoAction()!.revert()
    expect(pick()).toEqual(before)
  })
})
