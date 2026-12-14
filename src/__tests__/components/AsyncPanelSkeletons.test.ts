/**
 * AsyncPanelSkeletons.test.ts — AI 工作台 / 右侧对话面板分包加载期间的骨架屏
 *
 * 弱网下点「AI 助手」或开页后立即展开对话面板，分包没到之前此前只有空白；
 * 骨架屏须与真组件同位置、同开合口径，且不能冒充真面板（#detailPanel）。
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import { defineAsyncComponent, h, type Component } from 'vue'
import AiWorkspaceSkeleton from '../../components/chat/AiWorkspaceSkeleton.vue'
import DetailPanelSkeleton from '../../components/shell/DetailPanelSkeleton.vue'
import { useUIStore } from '../../stores/ui.js'
import { t } from '../../i18n/index.js'

describe('AiWorkspaceSkeleton', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('渲染胶囊输入框外形与「加载中」提示，并标记 aria-busy', () => {
    const w = mount(AiWorkspaceSkeleton)
    expect(w.find('.ai-ws-skeleton').attributes('aria-busy')).toBe('true')
    expect(w.find('.ai-ws-skeleton-capsule').exists()).toBe(true)
    expect(w.text()).toContain(t('common.loading'))
    // 不冒充真工作台：拖拽 / 投放逻辑按 #aiWorkspace / .ai-workspace 识别
    expect(w.find('#aiWorkspace').exists()).toBe(false)
    expect(w.find('.ai-workspace').exists()).toBe(false)
  })

  it('作为 loadingComponent：分包未解析时显示骨架屏', async () => {
    const Lazy = defineAsyncComponent({
      loader: () => new Promise<Component>(() => {}),
      loadingComponent: AiWorkspaceSkeleton,
      delay: 0,
    })
    const w = mount(() => h('div', [h(Lazy)]))
    await new Promise(r => setTimeout(r, 0))
    expect(w.find('.ai-ws-skeleton').exists()).toBe(true)
    w.unmount()
  })
})

describe('DetailPanelSkeleton', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.removeItem('ulink_ai_floating_hud')
  })

  it('开合与真面板同口径：panels.detail 且不在 AI 视图时才 open', async () => {
    const ui = useUIStore()
    ui.panels.detail = true
    ui.activeView = 'bookmarks'
    const w = mount(DetailPanelSkeleton)
    expect(w.classes()).toContain('detail-panel')
    expect(w.classes()).toContain('open')

    ui.activeView = 'ai'
    await w.vm.$nextTick()
    expect(w.classes()).not.toContain('open')

    ui.activeView = 'bookmarks'
    ui.panels.detail = false
    await w.vm.$nextTick()
    expect(w.classes()).not.toContain('open')
    w.unmount()
  })

  it('不带 id="detailPanel"，避免 useResize / 拖拽把占位当成真面板', () => {
    const w = mount(DetailPanelSkeleton)
    expect(w.attributes('id')).toBeUndefined()
    expect(w.text()).toContain(t('common.loading'))
    w.unmount()
  })

  it('浮动窗口偏好：占位同样悬浮', () => {
    localStorage.setItem('ulink_ai_floating_hud', 'true')
    const w = mount(DetailPanelSkeleton)
    expect(w.classes()).toContain('dp-skeleton-floating')
    w.unmount()

    localStorage.setItem('ulink_ai_floating_hud', 'false')
    const w2 = mount(DetailPanelSkeleton)
    expect(w2.classes()).not.toContain('dp-skeleton-floating')
    w2.unmount()
  })
})
