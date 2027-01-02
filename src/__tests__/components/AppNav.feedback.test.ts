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
import { useMessagesStore } from '../../stores/messages.js'
import { K_SESSION_HINT, useAuthStore } from '../../stores/auth.js'

describe('AppNav 账户卡：登录状态查清之前', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
  })

  it('访客显示「登录账号」，点击打开登录框', async () => {
    const w = mount(AppNav, { attachTo: document.body })
    const user = w.find('[data-testid="rail-user-card"]')
    expect(user.text()).toContain('登录账号')
    await user.trigger('click')
    expect(useAuthStore().authModalOpen).toBe(true)
    w.unmount()
  })

  it('登录过的用户显示「正在恢复登录…」，点击不弹登录框', async () => {
    localStorage.setItem(K_SESSION_HINT, '1')
    const w = mount(AppNav, { attachTo: document.body })
    const user = w.find('[data-testid="rail-user-card"]')
    expect(user.text()).toContain('正在恢复登录…')
    expect(user.text()).not.toContain('登录账号')
    await user.trigger('click')
    expect(useAuthStore().authModalOpen).toBe(false)
    w.unmount()
  })
})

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

  it('有没看过的回信时亮圆点，读屏也能听到', async () => {
    const w = mount(AppNav, { attachTo: document.body })
    expect(w.find('[data-testid="rail-unread-dot"]').exists()).toBe(false)
    useMessagesStore().replies = [{ id: 'a', message: 'm', sent_at: '', reply: 'r', replied_at: '', unread: true }]
    await nextTick()
    expect(w.find('[data-testid="rail-unread-dot"]').exists()).toBe(true)
    expect(w.find('[data-testid="rail-feedback-btn"]').attributes('aria-label')).toContain('未读')
    w.unmount()
  })

  it('点击入口打开「消息与反馈」并推入导航历史，移动端同时收起抽屉', async () => {
    const ui = useUIStore()
    ui.isMobile = true
    ui.panels.rail = true
    const w = mount(AppNav, { attachTo: document.body })
    await nextTick()

    await w.find('[data-testid="rail-feedback-btn"]').trigger('click')
    expect(ui.overlays.messages).toBe(true)
    expect(ui.panels.rail).toBe(false)
    expect(pushNavStateMock).toHaveBeenCalledTimes(1)

    await w.find('[data-testid="rail-feedback-btn"]').trigger('click')
    expect(pushNavStateMock).toHaveBeenCalledTimes(1)
    w.unmount()
  })
})
