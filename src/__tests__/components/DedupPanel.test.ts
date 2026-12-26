/** 重复书签清理面板：预览、勾选、确认、撤回 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'

const confirmMock = vi.hoisted(() => vi.fn(async () => true))
vi.mock('../../lib/toast.js', () => ({ toast: vi.fn(), toastWithUndo: vi.fn(), showConfirm: confirmMock }))
vi.mock('../../stores/app.js', () => ({ saveAppData: vi.fn(), debouncedSaveAppData: vi.fn(), useAppStore: () => ({ save: vi.fn() }) }))

import DedupPanel from '../../components/modals/DedupPanel.vue'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { toast, toastWithUndo } from '../../lib/toast.js'
import { lastCleanup } from '../../lib/ai/dedupCleanup.js'

const U = 'https://a.example/x'
const bm = (id: string, url: string, extra: Record<string, unknown> = {}) => ({
  id, title: id, url, username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized', parentId: null,
  order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1, ...extra,
}) as never

let ds: ReturnType<typeof useDataStore>
let w: VueWrapper
const $ = (sel: string) => document.querySelector<HTMLElement>(sel)!
const $$ = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)]
const alive = () => ds.bookmarks.filter(b => !b.deletedAt).map(b => b.id).sort()
const open = async () => { w = mount(DedupPanel, { attachTo: document.body }); await flushPromises() }
const click = async (el: HTMLElement) => { el.click(); await flushPromises() }

beforeEach(() => {
  vi.clearAllMocks()
  confirmMock.mockResolvedValue(true)
  lastCleanup.value = null
  ds = useDataStore()
  ds.bookmarks = []; ds.siblingGroups = []; ds.categories = []; ds.customAttributes = []
  ds._syncMaps()
  ds.addBookmark(bm('main', U, { useCount: 9 }))
  ds.addBookmark(bm('dup', `${U}/`, { username: 'me', password: 'c2VjcmV0', notes: '备' }))
  ds.addBookmark(bm('p1', 'https://b.example')); ds.addBookmark(bm('p2', 'https://b.example/#top', { useCount: 1 }))
})
afterEach(() => w?.unmount())

describe('DedupPanel', () => {
  it('打开只是预览：列出每组、会补上什么，不显示密码，不改数据', async () => {
    ds.addBookmark(bm('other', U, { username: 'you', password: 'eA==' }))
    await open()
    expect($$('[data-testid=lv-dedup-group]')).toHaveLength(2)
    const text = $('.dedup-group').textContent!
    expect(text).toContain('账号 me')
    expect(text).toContain('保留的那条会补上：账号、密码、备注')
    expect(document.body.textContent).not.toMatch(/c2VjcmV0|secret|you/)
    expect(alive()).toHaveLength(5)
  })

  it('确认前不动；取消确认也不动', async () => {
    confirmMock.mockResolvedValue(false)
    await open()
    await click($('[data-testid=lv-dedup-run]'))
    expect(confirmMock).toHaveBeenCalledOnce()
    expect(alive()).toHaveLength(4)
  })

  it('只合并勾选的，保留用户改选的那条；提示里和面板里都能撤回，且只撤一次', async () => {
    await open()
    await click($$('.dedup-group')[1].querySelector<HTMLElement>('input')!)
    await click($('.dedup-group').querySelector<HTMLElement>('button')!)
    expect($('.dedup-row.is-keep').textContent).toContain('dup')
    await click($('[data-testid=lv-dedup-run]'))
    expect(alive()).toEqual(['dup', 'p1', 'p2'])
    expect(ds.bookmarkMap.dup).toMatchObject({ username: 'me', useCount: 9 })
    await click($('[data-testid=lv-dedup-undo]'))
    expect(alive()).toHaveLength(4)
    vi.mocked(toastWithUndo).mock.lastCall![1]()
    expect(ds.bookmarkMap.dup.useCount).toBe(0)
    expect($('[data-testid=lv-dedup-undo]')).toBeNull()
  })

  it('全部取消时不能执行；全选恢复', async () => {
    await open()
    const all = $('.trash-batch-all input')
    await click(all)
    expect($('[data-testid=lv-dedup-run]')).toHaveProperty('disabled', true)
    await click(all)
    expect($('[data-testid=lv-dedup-run]').textContent).toContain('2')
  })

  it('确认期间书签被改成另一个账号：跳过并说明', async () => {
    confirmMock.mockImplementation(async () => { ds.updateBookmark('main', { username: 'you' }); ds.deleteBookmark('p1'); return true })
    await open()
    await click($('[data-testid=lv-dedup-run]'))
    expect(alive()).toEqual(['dup', 'main', 'p2'])
    expect(vi.mocked(toast).mock.lastCall![0]).toContain('2 条刚被改动过')
  })

  it('切到别的空间后不提供撤回', async () => {
    await open()
    await click($('[data-testid=lv-dedup-run]'))
    useUIStore().curSpace = 'vault' as never
    await flushPromises()
    expect($('[data-testid=lv-dedup-undo]')).toBeNull()
  })

  it('没有重复时给出空状态；Esc 与返回键只关这一层', async () => {
    ds.deleteBookmark('dup'); ds.deleteBookmark('p1')
    await open()
    expect($('.trash-empty')).toBeTruthy()
    const outer = vi.fn()
    window.addEventListener('keydown', outer); window.addEventListener('popstate', outer)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
    window.dispatchEvent(new PopStateEvent('popstate'))
    window.removeEventListener('keydown', outer); window.removeEventListener('popstate', outer)
    expect(w.emitted('close')).toHaveLength(2)
    expect(outer).not.toHaveBeenCalled()
  })

  it('保留的是 http 时说明会换成 https；用户亲自改选的，网址按那条的来', async () => {
    ds.updateBookmark('main', { url: 'http://a.example/x' })
    ds.updateBookmark('p1', { url: 'http://b.example' })
    await open()
    expect($('.dedup-group').textContent).toContain('网址会改为：https://a.example/x/')
    await click($$('.dedup-group')[1].querySelector<HTMLElement>('button')!)
    expect($$('.dedup-group')[1].textContent).not.toContain('网址会改为')
    await click($('[data-testid=lv-dedup-run]'))
    expect(ds.bookmarkMap.main.url).toBe('https://a.example/x/')
    expect(ds.bookmarkMap.p1.url).toBe('http://b.example')
  })

  it('涉及子书签的重复单独列出上级是谁，合并时不动它', async () => {
    ds.addBookmark(bm('爸', 'https://p.example')); ds.addBookmark(bm('kid', U, { parentId: '爸' }))
    await open()
    expect($('[data-testid=lv-dedup-nested]').textContent).toContain('在「爸」下面')
    await click($('[data-testid=lv-dedup-run]'))
    expect(ds.bookmarkMap.kid.deletedAt).toBeFalsy()
  })
})
