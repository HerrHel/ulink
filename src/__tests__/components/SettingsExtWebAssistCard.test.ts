/**
 * SettingsExtWebAssistCard — 扩展 2.1.1「划词保存与已收藏提示」开关
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'

const h = vi.hoisted(() => ({ set: vi.fn(), unhide: vi.fn() }))
vi.mock('../../composables/useExtBrowserTools.js', () => ({ setWebAssist: h.set, unhideWebAssist: h.unhide }))

import SettingsExtWebAssistCard from '../../components/shell/settings/SettingsExtWebAssistCard.vue'
import { useExtPanelStore } from '../../stores/extPanel'

function mountCard(caps: Record<string, unknown> = {}, active = true) {
  const store = useExtPanelStore()
  store.active = active
  store.caps = { ...store.caps, webAssist: true, ...caps }
  return { w: mount(SettingsExtWebAssistCard), store }
}

beforeEach(() => { h.set.mockClear(); h.unhide.mockClear() })

describe('SettingsExtWebAssistCard', () => {
  it('不在侧边栏或旧版扩展不支持时不显示', () => {
    expect(mountCard({}, false).w.find('[data-testid="lv-ext-assist-card"]').exists()).toBe(false)
    expect(mountCard({ webAssist: false }).w.find('[data-testid="lv-ext-assist-card"]').exists()).toBe(false)
  })

  it('点「开启」在点击里同步发出请求', async () => {
    const { w } = mountCard()
    await w.find('[data-testid="lv-ext-assist-enable"]').trigger('click')
    expect(h.set).toHaveBeenCalledWith(true)
  })

  it('已开启：可关闭；有隐藏的网站时可全部恢复', async () => {
    const { w } = mountCard({ webAssistOn: true, webAssistHidden: 2 })
    await w.find('[data-testid="lv-ext-assist-disable"]').trigger('click')
    expect(h.set).toHaveBeenCalledWith(false)
    await w.find('[data-testid="lv-ext-assist-unhide"]').trigger('click')
    expect(h.unhide).toHaveBeenCalled()
  })
})
