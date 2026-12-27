import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { useUIStore } from '../../stores/ui.js'
import { useDataStore } from '../../stores/data.js'
import { preloadSearchLibs, clearSearchCache } from '../../lib/search.js'
import { _swallowImeEnter } from '../../composables/interaction/useKeyboard.js'
import { buildHighlightRegex, highlight } from '../../components/cards/highlight.js'
import AppHeader from '../../components/shell/AppHeader.vue'
import CommandPalette from '../../components/overlays/CommandPalette.vue'

const opened = vi.hoisted(() => [] as string[])
vi.mock('../../composables/domain/useBookmark.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  openBookmark: (b: { id: string }) => { opened.push(b.id) },
}))

const bm = (id: string, title: string) => ({ id, title, url: `https://${id}.com`, notes: '', username: '', attributes: {}, categoryId: '', order: 0 })
const press = (el: Element, key: string, init: KeyboardEventInit = {}) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))

describe('顶栏搜索框', () => {
  let w: VueWrapper
  let input: HTMLInputElement
  beforeEach(async () => {
    opened.length = 0
    await preloadSearchLibs()
    clearSearchCache()
    const ds = useDataStore()
    ds.bookmarks = [bm('apple', '苹果'), bm('banana', '香蕉')] as never
    w = mount(AppHeader, { attachTo: document.body })
    await nextTick()
    input = w.find('.search-input').element as HTMLInputElement
  })
  afterEach(() => { w.unmount() })

  async function settle(q: string) {
    await w.find('.search-input').setValue(q)
    useUIStore().searchQuery = q
    await nextTick()
  }

  it('打完字立刻回车，打开的是新词的结果而不是上一个词的', async () => {
    await settle('苹果')
    await w.find('.search-input').setValue('香蕉') // 防抖还没到
    press(input, 'Enter')
    expect(opened).toEqual(['banana'])
  })

  it('输入法选词的回车不打开网站', async () => {
    await settle('苹果')
    press(input, 'Enter', { isComposing: true })
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    press(input, 'Enter') // Windows Chrome 紧跟着补发的那一下
    expect(opened).toEqual([])
  })

  it('焦点不在搜索框时按回车不打开网站', async () => {
    await settle('苹果')
    press(document.body, 'Enter')
    expect(opened).toEqual([])
  })

  it('清除按钮清空并保持焦点；Esc 先收起下拉再清空', async () => {
    await settle('苹果')
    press(input, 'Escape')
    await nextTick()
    expect(useUIStore().searchQuery).toBe('苹果')
    press(input, 'Escape')
    await nextTick()
    expect(useUIStore().searchQuery).toBe('')
    await settle('香蕉')
    await w.find('[data-testid="lv-search-clear"]').trigger('click')
    expect(useUIStore().searchQuery).toBe('')
    expect(document.activeElement).toBe(input)
    expect(w.find('[data-testid="lv-search-clear"]').exists()).toBe(false)
  })
})

describe('命令面板', () => {
  it('刚新增的书签马上能搜到；输入法选词的回车不触发', async () => {
    await preloadSearchLibs()
    clearSearchCache()
    const ds = useDataStore()
    ds.bookmarks = [bm('apple', '苹果')] as never
    const w = mount(CommandPalette)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))
    await nextTick()
    const input = w.find('input.cmd-input')
    await input.setValue('苹果')
    expect(w.text()).toContain('苹果')
    await input.setValue('')
    ds.addBookmark(bm('cherry', '樱桃') as never)
    await input.setValue('樱桃')
    await nextTick()
    expect(w.findAll('.cmd-item').some((i) => i.text().includes('cherry.com'))).toBe(true)
    opened.length = 0
    press(input.element, 'Enter', { isComposing: true })
    expect(opened).toEqual([])
    w.unmount()
  })
})

describe('卡片列表', () => {
  it('命中子书签时显示它的上级卡片', async () => {
    await preloadSearchLibs()
    clearSearchCache()
    const ds = useDataStore()
    const list = [bm('apple', '苹果'), bm('banana', '香蕉'), { ...bm('kid', '樱桃'), parentId: 'apple' }]
    ds.$patch({ bookmarks: list, _bmMap: Object.fromEntries(list.map((b) => [b.id, b])) } as never)
    useUIStore().searchQuery = '樱桃'
    expect(ds.filteredBookmarks.map((b) => b.id).sort()).toEqual(['apple', 'kid'])
  })
})

describe('输入法与高亮', () => {
  it('输入框里选词的回车被拦下，普通回车和编辑器不受影响', () => {
    const hit = vi.fn()
    const box = document.createElement('div')
    box.innerHTML = '<input><p contenteditable="true"></p>'
    document.body.append(box)
    box.querySelectorAll('*').forEach((el) => el.addEventListener('keydown', hit))
    window.addEventListener('keydown', _swallowImeEnter, true)
    press(box.querySelector('input')!, 'Enter', { isComposing: true })
    expect(hit).toHaveBeenCalledTimes(0)
    press(box.querySelector('input')!, 'Enter')
    press(box.querySelector('p')!, 'Enter', { isComposing: true })
    expect(hit).toHaveBeenCalledTimes(2)
    window.removeEventListener('keydown', _swallowImeEnter, true)
    box.remove()
  })

  it('多个关键词各自高亮', () => {
    expect(highlight('前端学习：掘金', buildHighlightRegex('掘金 前端')!)).toBe('<mark class="card-hl">前端</mark>学习：<mark class="card-hl">掘金</mark>')
    expect(buildHighlightRegex('  ')).toBeNull()
  })
})
