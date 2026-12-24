/** 登录弹窗分包未到时的占位：只在点了登录后显示、可关闭；失败时给出刷新入口 */
import { beforeEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import AuthModalPlaceholder from '../../components/modals/AuthModalPlaceholder.vue'
import { setLocale } from '../../i18n/index.js'
import { useAuthStore } from '../../stores/auth.js'

describe('AuthModalPlaceholder', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setLocale('zh-CN')
  })

  it('未点登录时不渲染；打开后显示加载提示，点关闭即收起', async () => {
    const auth = useAuthStore()
    const w = mount(AuthModalPlaceholder)
    expect(w.find('[role="dialog"]').exists()).toBe(false)

    auth.authModalOpen = true
    await w.vm.$nextTick()
    expect(w.get('[role="status"]').text()).toBe('正在打开登录…')
    expect(w.find('.btn-primary').exists()).toBe(false)

    await w.get('.modal-close').trigger('click')
    expect(auth.authModalOpen).toBe(false)
    expect(w.find('[role="dialog"]').exists()).toBe(false)
  })

  it('加载失败时说明原因并给出刷新按钮，不再转圈', () => {
    useAuthStore().authModalOpen = true
    const w = mount(AuthModalPlaceholder, { props: { error: new Error('x') } })
    expect(w.text()).toContain('加载失败')
    expect(w.get('.btn-primary').text()).toBe('刷新重试')
    expect(w.find('.auth-ph-spin').exists()).toBe(false)
  })
})
