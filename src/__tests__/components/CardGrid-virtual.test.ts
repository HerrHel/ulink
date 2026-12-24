/** CardGrid 虚拟列表：条目很多时保持所选布局，只渲染一部分，并能定位到未渲染的条目 */
import { describe, it, expect, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { useUIStore } from '../../stores/ui.js'
import { useDataStore } from '../../stores/data.js'
import { cardReveal } from '../../composables/useListNav.js'
import CardGrid from '../../components/cards/CardGrid.vue'
import type { Bookmark } from '../../types.js'

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const makeBms = (n: number, patch: Record<number, Partial<Bookmark>> = {}) => Array.from({ length: n }, (_, i) => ({
  id: 'bm_' + i, title: '书签 ' + i, url: `https://example.com/${i}`, icon: '', username: '', password: '', notes: '',
  categoryId: 'c1', parentId: null, order: i, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1,
  ...patch[i],
})) as Bookmark[]

describe('CardGrid 虚拟列表', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="panelContent"></div>'
    const ui = useUIStore()
    ui.sortMode = 'order'
    ui.sortDir = 'asc'
    useDataStore().siblingGroups = []
  })
  const mountGrid = () => mount(CardGrid, { attachTo: '#panelContent' })

  it.each([['grid', 150], ['list', 150], ['mini-grid', 700]] as const)('%s 布局超过阈值后仍是原布局，且只渲染一部分', async (mode, n) => {
    useUIStore().layoutMode = mode
    useDataStore().bookmarks = makeBms(n)
    const w = mountGrid()
    await nextTick()
    const grid = w.find('[data-testid="lv-card-grid"]')
    expect(grid.classes()).toEqual(expect.arrayContaining([`${mode}-view`, 'virtual-scroll']))
    expect(w.findAll('.card').length).toBeLessThan(60)
    expect(w.findAll('.card-tile').length > 0).toBe(mode === 'mini-grid')
    w.unmount()
  })

  it('大宫格只收紧没有正文的书签，带备注 / 账号 / 标签的保持原高度', async () => {
    useUIStore().layoutMode = 'grid'
    useDataStore().bookmarks = makeBms(150, { 1: { notes: '备注' }, 2: { username: 'me' }, 3: { attributes: { t1: true } } })
    const w = mountGrid()
    await nextTick()
    const compact = (i: number) => w.find(`[data-id="bm_${i}"]`).classes('card-compact')
    expect([0, 1, 2, 3, 4].map(compact)).toEqual([true, false, false, false, true])
    w.unmount()
  })

  it('AI 引用定位能把未渲染的条目滚进来，卸载后注销', async () => {
    useUIStore().layoutMode = 'list'
    useDataStore().bookmarks = makeBms(300)
    const w = mountGrid()
    await nextTick()
    expect(w.find('[data-id="bm_250"]').exists()).toBe(false)
    cardReveal.fn!({ type: 'bm', id: 'bm_250' })
    await nextTick()
    expect(w.find('[data-id="bm_250"]').exists()).toBe(true)
    w.unmount()
    expect(cardReveal.fn).toBeNull()
  })

  it('方向键与 Home / End 能跨到未渲染的条目并聚焦', async () => {
    const ui = useUIStore()
    ui.layoutMode = 'list'
    ui.isMobile = false
    useDataStore().bookmarks = makeBms(300)
    HTMLElement.prototype.scrollIntoView = () => {}
    const w = mountGrid()
    await nextTick()
    const press = async (key: string) => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      await nextTick()
      await new Promise(r => setTimeout(r, 40))
      return (document.activeElement as HTMLElement).dataset.id
    }
    ;(w.find('[data-id="bm_0"]').element as HTMLElement).focus()
    expect(await press('ArrowDown')).toBe('bm_1')
    expect(await press('End')).toBe('bm_299')
    expect(await press('ArrowUp')).toBe('bm_298')
    expect(await press('Home')).toBe('bm_0')
    w.unmount()
  })
})
