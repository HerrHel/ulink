/** 搜索范围、最近收藏、保存去向与重复查看 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { useUIStore } from '../../stores/ui.js'
import { useDataStore } from '../../stores/data.js'
import { useAuthStore } from '../../stores/auth.js'
import { useToastStore } from '../../stores/toast.js'
import { preloadSearchLibs, clearSearchCache } from '../../lib/search.js'
import { savedMessage, savedWhere, undoSave } from '../../lib/saveNotice.js'
import { agoText } from '../../lib/agoText.js'
import AppHeader from '../../components/shell/AppHeader.vue'
import SearchScope from '../../components/shell/SearchScope.vue'
import CardGrid from '../../components/cards/CardGrid.vue'
import ToastContainer from '../../components/overlays/ToastContainer.vue'

const opened = vi.hoisted(() => [] as string[])
vi.mock('../../composables/domain/useBookmark.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  openBookmark: (b: { id: string }) => { opened.push(b.id) },
}))

const NOW = Date.now()
const DAY = 86_400_000
const bm = (id: string, title: string, categoryId: string, extra = {}) => ({
  id, title, url: `https://${id}.com`, notes: '', username: '', attributes: {}, categoryId, order: 0, useCount: 0,
  createdAt: NOW, updatedAt: NOW, parentId: null, ...extra,
})
const cat = (id: string, name: string) => ({ id, name, icon: '', color: '', order: 1 })

vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })

let wrappers: VueWrapper[] = []
const show = (c: unknown) => { const w = mount(c as never, { attachTo: document.body }) as VueWrapper; wrappers.push(w); return w }

beforeEach(async () => {
  opened.length = 0
  await preloadSearchLibs()
  clearSearchCache()
  const ds = useDataStore()
  const categories = [cat('tools', '工具'), cat('mail', '邮箱')]
  ds.$patch({ categories, _catMap: Object.fromEntries(categories.map(c => [c.id, c])) } as never)
  setBms([
    bm('apple', '苹果', 'tools', { attributes: { free: true } }),
    bm('applepie', '苹果派', 'mail', { createdAt: NOW - 2 * DAY }),
    bm('kid', '樱桃', 'tools', { parentId: 'apple', createdAt: NOW - 3 * DAY }),
  ])
  ds.siblingGroups = [] as never
})
afterEach(() => { wrappers.forEach(w => w.unmount()); wrappers = []; vi.restoreAllMocks() })

function setBms(list: ReturnType<typeof bm>[]) {
  useDataStore().$patch({ bookmarks: list, _bmMap: Object.fromEntries(list.map(b => [b.id, b])) } as never)
}
const ids = () => useDataStore().filteredBookmarks.map(b => b.id).sort()

describe('搜索范围', () => {
  it('停在某个分类时也搜全部；可切到只看该分类，清空后复位', async () => {
    const ui = useUIStore()
    const header = show(AppHeader)
    const scope = show(SearchScope)
    ui.curCat = 'mail'
    expect(ids()).toEqual(['applepie'])
    expect(scope.find('[data-testid="lv-search-scope"]').exists()).toBe(false)

    ui.searchQuery = '苹果'
    await nextTick()
    expect(ids()).toEqual(['apple', 'applepie'])
    expect(header.find('.panel-breadcrumb').text()).not.toBe('邮箱')
    expect(scope.find('[data-testid="lv-scope-all"]').text()).toContain('2')
    expect(scope.find('[data-testid="lv-scope-cat"]').text()).toMatch(/邮箱.*1/)

    await scope.find('[data-testid="lv-scope-cat"]').trigger('click')
    expect(ids()).toEqual(['applepie'])
    expect(header.find('.panel-breadcrumb').text()).toBe('邮箱')

    ui.searchQuery = ''
    expect(ui.searchInCat).toBe(false)
  })

  it('搜索中点分类（含当前分类）就只看它，点全部恢复', () => {
    const ui = useUIStore()
    show(AppHeader)
    ui.curCat = 'mail'
    ui.searchQuery = '苹果'
    ui.switchToBookmarksView('mail')
    expect(ids()).toEqual(['applepie'])
    ui.switchToBookmarksView('tools')
    expect(ids()).toEqual(['apple'])
    ui.switchToBookmarksView('all')
    expect(ids()).toEqual(['apple', 'applepie'])
  })

  it('子书签命中只算上级那一张卡', () => {
    const ui = useUIStore()
    ui.curCat = 'mail'
    ui.searchQuery = '樱桃'
    expect(useDataStore().searchScopeCounts).toEqual({ all: 1, cat: 0, untagged: 1 })
  })

  it('空结果：被分类挡住给查看全部，被标签挡住给清除标签，都没有才找 AI', async () => {
    const ui = useUIStore()
    const grid = show(CardGrid)
    ui.curCat = 'mail'
    ui.searchQuery = '樱桃'
    ui.searchInCat = true
    await nextTick()
    expect(grid.find('[data-testid="lv-empty-ai"]').exists()).toBe(false)
    await grid.find('[data-testid="lv-empty-all"]').trigger('click')
    expect(grid.find('[data-testid="lv-empty-filtered"]').exists()).toBe(false)

    ui.activeAttrs = ['nope']
    await nextTick()
    await grid.find('[data-testid="lv-empty-tags"]').trigger('click')
    expect(ui.activeAttrs).toEqual([])
    expect(grid.find('[data-testid="lv-empty-filtered"]').exists()).toBe(false)

    ui.searchQuery = 'zzqqxx'
    await nextTick()
    expect(grid.find('[data-testid="lv-empty-ai"]').exists()).toBe(true)
  })
})

describe('标签筛选与浏览位置', () => {
  it('选了标签时下拉与列表一致，不列被排除的', async () => {
    const ui = useUIStore()
    const w = show(AppHeader)
    ui.activeAttrs = ['free']
    ui.searchQuery = '苹果'
    await nextTick()
    expect(w.findAll('.ss-name').map(x => x.text())).toEqual(['苹果'])
    ui.activeAttrs = []
    ui.excludedAttrs = ['free']
    await nextTick()
    expect(w.findAll('.ss-name').map(x => x.text())).toEqual(['苹果派'])
  })

  it('符合标签的排在很后面也列得出来', async () => {
    setBms([...Array.from({ length: 80 }, (_, i) => bm(`x${i}`, '苹果', 'tools')), bm('last', '很长的标题里才提到苹果这个词', 'tools', { attributes: { free: true } })])
    clearSearchCache()
    const ui = useUIStore()
    const w = show(AppHeader)
    ui.activeAttrs = ['free']
    ui.searchQuery = '苹果'
    await nextTick()
    expect(w.findAll('.ss-name')).toHaveLength(1)
  })

  it('清空搜索回到原位置；途中换了分类就不跳；手机等离开输入框再回', async () => {
    const box = document.body.appendChild(document.createElement('div'))
    box.id = 'panelContent'
    const ui = useUIStore()
    ui.isMobile = false
    const w = show(AppHeader)
    const search = async (top: number, during?: () => void) => {
      box.scrollTop = top
      ui.searchQuery = '苹果'
      await nextTick()
      expect(box.scrollTop).toBe(0)
      during?.()
      ui.searchQuery = ''
      await nextTick(); await nextTick()
    }
    await search(300)
    expect(box.scrollTop).toBe(300)
    await search(300, () => { ui.curCat = 'mail' })
    expect(box.scrollTop).toBe(0)

    ui.isMobile = true
    const input = w.find('.search-input').element as HTMLInputElement
    input.focus()
    await search(200)
    expect(box.scrollTop).toBe(0)
    input.blur()
    await nextTick(); await nextTick()
    expect(box.scrollTop).toBe(200)
    box.remove()
  })
})

describe('最近收藏', () => {
  const press = (el: Element, key: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))

  it('点开空搜索框按收藏时间列 5 条，不受修改时间影响，示例与已删除的不列', async () => {
    setBms([
      bm('old', '很早存的', 'tools', { createdAt: NOW - 90 * DAY, updatedAt: NOW + 1 }),
      ...[1, 2, 3, 4, 5].map(n => bm(`n${n}`, `新${n}`, 'tools', { createdAt: NOW - n * DAY })),
      bm('b1', 'GitHub', 'tools'),
      bm('gone', '已删除', 'tools', { deletedAt: NOW }),
      bm('untimed', '没有时间', 'tools', { createdAt: 0 }),
    ])
    const w = show(AppHeader)
    const input = w.find('.search-input').element as HTMLInputElement
    const list = w.find('#searchSuggestList').element as HTMLElement
    expect(list.style.display).toBe('none')
    input.focus()
    await nextTick()
    expect(list.style.display).toBe('')
    expect(w.findAll('.ss-name').map(x => x.text())).toEqual(['新1', '新2', '新3', '新4', '新5'])

    press(input, 'Enter') // 没选中就回车：什么都不打开
    expect(opened).toEqual([])
    press(input, 'ArrowDown')
    press(input, 'Enter')
    expect(opened).toEqual(['n1'])
    await nextTick()
    expect(list.style.display).toBe('none')
  })

  it('选中搜索结果后下拉收起，不接着弹最近收藏', async () => {
    const w = show(AppHeader)
    const input = w.find('.search-input').element as HTMLInputElement
    input.focus()
    useUIStore().searchQuery = '苹果派'
    await nextTick()
    press(input, 'Enter')
    await nextTick()
    expect(opened).toEqual(['applepie'])
    expect((w.find('#searchSuggestList').element as HTMLElement).style.display).toBe('none')
  })

  it('一条自己的收藏都没有时不弹空下拉', async () => {
    setBms([bm('b1', 'GitHub', 'tools')])
    const w = show(AppHeader)
    ;(w.find('.search-input').element as HTMLInputElement).focus()
    await nextTick()
    expect((w.find('#searchSuggestList').element as HTMLElement).style.display).toBe('none')
  })
})

describe('保存去向', () => {
  it('访客、已登录、断网、私密空间说法不同；分类没了算未分类', () => {
    const auth = useAuthStore()
    auth.loading = false
    expect(savedMessage('tools')).toBe('已存到本机「工具」')
    auth.$patch({ user: { id: 'u1' } } as never)
    vi.spyOn(auth, 'isLoggedIn', 'get').mockReturnValue(true)
    expect(savedMessage('tools')).toBe('已保存到「工具」')
    expect(savedMessage('ghost')).toBe('已保存到「未分类」')
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    expect(savedMessage('tools')).toBe('已存到本机「工具」，联网后自动同步')
    useUIStore().curSpace = 'vault'
    expect(savedMessage('tools')).toBe('已保存到「工具」')
  })

  it('已有书签写明分类和多久前存的', () => {
    expect(savedWhere({ categoryId: 'tools', createdAt: NOW - 100 * DAY })).toBe('工具 · 3个月前')
    expect(savedWhere({ categoryId: 'tools', createdAt: 0 })).toBe('工具')
  })

  it('撤回：没改过直接删；程序补标题不算改；用户改过先问', async () => {
    const ds = useDataStore()
    const ask = vi.spyOn(useToastStore(), 'showConfirm').mockResolvedValue(false)
    const undo = undoSave('apple')
    undo.autoEdit(() => ds.updateBookmark('apple', { title: '苹果官网' }))
    ds.updateBookmark('apple', { notes: '自己补的' })
    undo.autoEdit(() => ds.updateBookmark('apple', { title: '又补一次' }))
    await undo.run()
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ds.bookmarkMap.apple.deletedAt).toBeFalsy()

    const clean = undoSave('applepie')
    clean.autoEdit(() => ds.updateBookmark('applepie', { title: '派' }))
    await clean.run()
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ds.bookmarkMap.applepie.deletedAt).toBeTruthy()
  })

  it('时间：昨天按日历日算', () => {
    const now = new Date(2026, 11, 10, 9, 0).getTime()
    expect(agoText(now - 5 * 60_000, now)).toBe('5分钟前')
    expect(agoText(now - 3 * 3_600_000, now)).toBe('3小时前')
    expect(agoText(new Date(2026, 11, 9, 20, 0).getTime(), now)).toBe('昨天')
    expect(agoText(new Date(2026, 11, 9, 23, 50).getTime(), new Date(2026, 11, 10, 0, 5).getTime())).toBe('15分钟前')
    expect(agoText(now + 5000, now)).toBe('刚刚')
  })

  it('提示带附加动作时不再显示「确定」，点了先收起再执行', async () => {
    const w = show(ToastContainer)
    const edit = vi.fn()
    useToastStore().showWithUndo('已保存', () => {}, 6000, undefined, { label: '修改', run: edit })
    await nextTick()
    expect(w.findAll('.undo-toast-btn').map(b => b.text())).toEqual(['修改', '撤回'])
    await w.find('[data-testid="lv-toast-extra"]').trigger('click')
    expect(edit).toHaveBeenCalledTimes(1)
    expect(useToastStore().undoToast?.cls).toBe('undo-toast-out')
  })
})
