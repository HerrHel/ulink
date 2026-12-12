/**
 * GroupEditorLoadingPlaceholder.test.ts — TipTap 分包未就绪时，笔记卡显示只读正文占位
 *
 * 背景：弱网下访客从分享页「保存笔记」后进入聚焦态，GroupEditor 分包要十几秒才到，
 * 此前卡片一直空白，被误以为保存了空笔记。占位须把 group.notes 净化后立即渲染出来。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import { h, type Component, type FunctionalComponent } from 'vue'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import type { SiblingGroup } from '../../types.js'

// GroupCard 内的 GroupEditor 分包：加载器替换为永不解析的 Promise，模拟弱网下分包迟迟不到。
// 只换加载器、保留真实的 createAsyncGroupEditor（loading 占位 / delay 配置照常生效）；
// 纯模块用例经 vi.importActual 拿未替换的版本。
vi.mock('../../components/editor/groupEditorAsync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../components/editor/groupEditorAsync.js')>()
  return {
    ...actual,
    createAsyncGroupEditor: () => actual.createAsyncGroupEditor(() => new Promise<Component>(() => {})),
  }
})

if (!('ResizeObserver' in globalThis)) {
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

function makeGroup(overrides: Partial<SiblingGroup> = {}): SiblingGroup {
  return {
    id: 'grp_slow_1',
    name: '旅行备忘录',
    categoryId: 'c1',
    icon: '',
    order: 0,
    isExpanded: false,
    attributes: {},
    bookmarkIds: [],
    notes: '<p>出发前检查<strong>护照</strong>和充电宝</p><img src="x" onerror="alert(1)">',
    updatedAt: 1000,
    useCount: 0,
    ...overrides,
  }
}

// 整字段加密三段式：salt 44 位 . iv 16 位 . data ≥24 且 4 的倍数
const CIPHER = 'A'.repeat(43) + '=' + '.' + 'B'.repeat(16) + '.' + 'QkJC'.repeat(8)

const { createAsyncGroupEditor, GROUP_EDITOR_LOADING_DELAY } = await vi.importActual<typeof import('../../components/editor/groupEditorAsync.js')>('../../components/editor/groupEditorAsync.js')

/** 异步外壳不能直接当根组件（初始只渲染注释节点），套一层函数式宿主；groupId 走透传 attrs，与 GroupCard 用法一致 */
const mountInHost = (Editor: Component, groupId: string) => mount(() => h('div', [h(Editor, { groupId })]))

const waitPastDelay = () => new Promise(r => setTimeout(r, GROUP_EDITOR_LOADING_DELAY + 50))

describe('GroupEditor 异步分包加载占位', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('分包未解析时：占位经透传 groupId 渲染净化后的笔记正文', async () => {
    const ds = useDataStore()
    ds.siblingGroups = [makeGroup()]
    const Editor = createAsyncGroupEditor(() => new Promise<Component>(() => {}))
    const wrapper = mountInHost(Editor, 'grp_slow_1')
    // delay 之内不闪占位
    expect(wrapper.find('.group-body-pending').exists()).toBe(false)
    await waitPastDelay()

    const pending = wrapper.find('.group-body-pending .group-tiptap')
    expect(pending.exists()).toBe(true)
    expect(pending.text()).toContain('出发前检查护照和充电宝')
    expect(pending.find('strong').exists()).toBe(true)
    // 走 DOMPurify：事件属性被剥掉
    expect(pending.html()).not.toContain('onerror')
    wrapper.unmount()
  })

  it('分包解析后：占位被真实编辑器替换', async () => {
    const ds = useDataStore()
    ds.siblingGroups = [makeGroup()]
    let resolve!: (c: Component) => void
    const Real: FunctionalComponent<{ groupId?: string }> = (p) => h('div', { class: 'real-editor' }, p.groupId)
    Real.props = ['groupId']
    const Editor = createAsyncGroupEditor(() => new Promise<Component>(r => { resolve = r }))
    const wrapper = mountInHost(Editor, 'grp_slow_1')
    await waitPastDelay()
    expect(wrapper.find('.group-body-pending').exists()).toBe(true)

    resolve(Real)
    await flushPromises()
    expect(wrapper.find('.group-body-pending').exists()).toBe(false)
    expect(wrapper.find('.real-editor').text()).toBe('grp_slow_1')
    wrapper.unmount()
  })

  it('笔记为空或为锁定态密文：退回骨架屏，不渲染乱码', async () => {
    const ds = useDataStore()
    ds.siblingGroups = [makeGroup({ id: 'g_empty', notes: '' }), makeGroup({ id: 'g_cipher', notes: CIPHER })]
    const Editor = createAsyncGroupEditor(() => new Promise<Component>(() => {}))
    const empty = mountInHost(Editor, 'g_empty')
    const cipher = mountInHost(Editor, 'g_cipher')
    await waitPastDelay()
    for (const w of [empty, cipher]) {
      expect(w.find('.group-notes-skeleton').exists()).toBe(true)
      expect(w.text()).not.toContain('QkJC')
      w.unmount()
    }
  })

  it('GroupCard 聚焦态：GroupEditor 分包挂起时立即可见笔记正文', async () => {
    const { default: GroupCard } = await import('../../components/cards/GroupCard.vue')
    const ui = useUIStore()
    const ds = useDataStore()
    const group = makeGroup()
    ds.siblingGroups = [group]
    ui.focusedGroupId = group.id

    const wrapper = mount(GroupCard, { props: { group } })
    await waitPastDelay()

    expect(wrapper.find('.group-card-focus').exists()).toBe(true)
    expect(wrapper.find('.group-card-focus .group-body-pending').text()).toContain('出发前检查护照和充电宝')
    wrapper.unmount()
  })

  it('GroupCard 宫格态：第二处挂载点同样显示占位正文', async () => {
    const { default: GroupCard } = await import('../../components/cards/GroupCard.vue')
    const ui = useUIStore()
    const ds = useDataStore()
    const group = makeGroup()
    ds.siblingGroups = [group]
    ui.focusedGroupId = null
    ui.layoutMode = 'grid'

    const wrapper = mount(GroupCard, { props: { group } })
    await waitPastDelay()

    expect(wrapper.find('.group-card-focus').exists()).toBe(false)
    expect(wrapper.find('.group-body-pending').text()).toContain('出发前检查护照和充电宝')
    wrapper.unmount()
  })
})
