import { describe, it, expect, beforeEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const pushNavStateMock = vi.fn()
vi.mock('../../composables/interaction/useKeyboardOps.js', () => ({
  pushNavState: (...args: unknown[]) => pushNavStateMock(...args),
}))

import AppNav from '../../components/shell/AppNav.vue'
import { useUIStore } from '../../stores/ui.js'

describe('AppNav 浅层反馈入口', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    pushNavStateMock.mockReset()
  })

  it('底部栏渲染反馈按钮且不带有 active 类，避免干扰选中态滑块', async () => {
    const w = mount(AppNav, { attachTo: document.body })
    await nextTick()
    const btn = w.find('[data-testid="rail-feedback-btn"]')
    expect(btn.exists()).toBe(true)
    expect(btn.classes()).not.toContain('active')
    w.unmount()
  })

  it('点击反馈按钮打开 overlays.feedback 并推入导航历史，移动端同时收起抽屉', async () => {
    const ui = useUIStore()
    ui.isMobile = true
    ui.panels.rail = true
    const w = mount(AppNav, { attachTo: document.body })
    await nextTick()

    await w.find('[data-testid="rail-feedback-btn"]').trigger('click')
    expect(ui.overlays.feedback).toBe(true)
    expect(ui.panels.rail).toBe(false)
    expect(pushNavStateMock).toHaveBeenCalledTimes(1)

    await w.find('[data-testid="rail-feedback-btn"]').trigger('click')
    expect(pushNavStateMock).toHaveBeenCalledTimes(1)
    w.unmount()
  })
})
