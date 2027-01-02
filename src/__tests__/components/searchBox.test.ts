import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { useUIStore } from '../../stores/ui.js'
import { useDataStore } from '../../stores/data.js'
import { preloadSearchLibs, clearSearchCache } from '../../lib/search.js'
import { _swallowImeEnter, _markComposed } from '../../composables/interaction/useKeyboard.js'
import { buildHighlightRegex, highlight } from '../../components/cards/highlight.js'
import { largeScaleSearch } from '../../lib/searchClient.js'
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

  it('点进搜索框：大库提前建索引，小库不动引擎', async () => {
    const sync = vi.spyOn(largeScaleSearch, 'sync').mockImplementation(() => {})
    const large = vi.spyOn(largeScaleSearch, 'shouldHandle').mockReturnValue(false)
    input.dispatchEvent(new FocusEvent('focus'))
    expect(sync).not.toHaveBeenCalled()
    large.mockReturnValue(true)
    const ds = useDataStore()
    ds._searchIndexDirty = true
    input.dispatchEvent(new FocusEvent('focus'))
    expect(sync).toHaveBeenCalledOnce()
    expect(sync.mock.calls[0][1]).toBe(ds._searchVersion)
    expect(ds._searchIndexDirty).toBe(false)
    vi.restoreAllMocks()
  })

  it('输入法选词的回车不打开网站', async () => {
    await settle('苹果')
    press(input, 'Enter', { isComposing: true })
    expect(opened).toEqual([])
  })

  it('大库结果还没算完就按回车：等新词的结果到了再打开，不打开上一个词的', async () => {
    const tick = ref(0)
    const hit = (id: string) => ({ kind: 'bm', id, title: id, url: `https://${id}.com`, score: 1 })
    vi.spyOn(largeScaleSearch, 'shouldHandle').mockReturnValue(true)
    vi.spyOn(largeScaleSearch, 'sync').mockImplementation(() => {})
    vi.spyOn(largeScaleSearch, 'isPending').mockImplementation(() => tick.value === 0)
    vi.spyOn(largeScaleSearch, 'query').mockImplementation(() =>
      ({ hits: [hit(tick.value ? 'banana' : 'apple')], stale: !tick.value }) as never)
    await w.find('.search-input').setValue('香蕉')
    press(input, 'Enter')
    expect(opened).toEqual([])
    tick.value++
    await nextTick()
    expect(opened).toEqual(['banana'])
    vi.restoreAllMocks()
  })

  it('Tab 离开搜索框后下拉收起', async () => {
    await settle('苹果')
    const list = w.find('#searchSuggestList').element as HTMLElement
    expect(list.style.display).toBe('')
    const other = document.body.appendChild(document.createElement('button'))
    other.focus()
    await nextTick()
    expect(list.style.display).toBe('none')
    other.remove()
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
  it('回车打开搜到的书签（含拼音首字母），没搜到或以「/」开头才交给 AI；高亮行就是执行行', async () => {
    await preloadSearchLibs()
    clearSearchCache()
    opened.length = 0
    const ds = useDataStore()
    ds.bookmarks = [bm('bili', '哔哩哔哩'), bm('sync', '同步盘')] as never
    ds.siblingGroups = [{ id: 'g1', name: '同步笔记', categoryId: '', order: 0, bookmarkIds: [], attributes: {}, notes: '' }] as never
    const ask = vi.spyOn(useUIStore(), 'openAiAssistant').mockImplementation(() => undefined as never)
    const w = mount(CommandPalette)
    const input = w.find('input.cmd-input')
    const enter = async (q: string, downs = 0) => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))
      await nextTick()
      await input.setValue(q)
      for (let i = 0; i < downs; i++) { press(input.element, 'ArrowDown'); await nextTick() }
      const active = w.find('.cmd-item.active').text()
      const labels = w.findAll('.cmd-item').map((i) => i.text())
      press(input.element, 'Enter')
      await nextTick()
      return { active, labels }
    }

    const hit = await enter('blbl')
    expect(hit.active).toContain('哔哩哔哩')
    expect(hit.labels[hit.labels.length - 1]).toContain('blbl')
    expect(opened).toEqual(['bili'])
    expect(ask).not.toHaveBeenCalled()

    // 书签 → 笔记 → 命令 → 问 AI；按到最后一行执行的也是最后一行
    const mixed = await enter('同步', 3)
    expect(mixed.labels.map((x) => ['同步盘', '同步笔记', '同步到云端', 'AI'].find((k) => x.includes(k)))).toEqual(['同步盘', '同步笔记', '同步到云端', 'AI'])
    expect(mixed.active).toBe(mixed.labels[3])
    expect(ask).toHaveBeenLastCalledWith('同步')

    await enter('zzqqxx')
    expect(ask).toHaveBeenLastCalledWith('zzqqxx')
    expect((await enter('/health')).active).toContain('/health')
    expect(opened).toEqual(['bili'])
    w.unmount()
  })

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
    // Windows 的 Chrome 选完词紧跟着补发的那一下
    _markComposed()
    press(box.querySelector('input')!, 'Enter')
    expect(hit).toHaveBeenCalledTimes(2)
    window.removeEventListener('keydown', _swallowImeEnter, true)
    box.remove()
  })

  it('多个关键词各自高亮', async () => {
    await preloadSearchLibs()
    expect(highlight('前端学习：掘金', buildHighlightRegex('jj qd')!, 'jj qd')).toBe('<mark class="card-hl">前端</mark>学习：<mark class="card-hl">掘金</mark>')
    // 纯字母标题不把零散字母标出来
    expect(highlight('Getting Started', buildHighlightRegex('git')!, 'git')).toBe('Getting Started')
    expect(highlight('前端学习：掘金', buildHighlightRegex('掘金 前端')!)).toBe('<mark class="card-hl">前端</mark>学习：<mark class="card-hl">掘金</mark>')
    expect(buildHighlightRegex('  ')).toBeNull()
  })
})
