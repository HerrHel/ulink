/**
 * SettingsExtCredentialsCard — 扩展 2.1「在网页上保存密码」设置卡片
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'

const h = vi.hoisted(() => ({ request: vi.fn(), disable: vi.fn(async () => {}), prereq: 'ok' as 'login' | 'e2e' | 'ok' }))
vi.mock('../../composables/useExtCredentials.js', () => ({
  requestSiteCredentialsConsent: h.request,
  disableSiteCredentials: h.disable,
  siteCredentialsPrereq: () => (h.prereq === 'ok' ? null : h.prereq),
}))

import SettingsExtCredentialsCard from '../../components/shell/settings/SettingsExtCredentialsCard.vue'
import { useExtPanelStore } from '../../stores/extPanel.js'
import { setLocale } from '../../i18n/index.js'

function mountCard(caps: Partial<{ siteCredentials: boolean; granted: boolean }> = {}, active = true) {
  const store = useExtPanelStore()
  store.active = active
  store.caps = { ...store.caps, siteCredentials: true, granted: false, version: '2.1.0', ...caps }
  return { w: mount(SettingsExtCredentialsCard), store }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.prereq = 'ok'
  setLocale('zh-CN')
})

describe('SettingsExtCredentialsCard', () => {
  it('不在侧边栏、或扩展不支持（2.0）时不显示', () => {
    expect(mountCard({}, false).w.find('[data-testid="lv-ext-cred-card"]').exists()).toBe(false)
    expect(mountCard({ siteCredentials: false }).w.find('[data-testid="lv-ext-cred-card"]').exists()).toBe(false)
  })

  it('点「开启」先展开条款，不直接申请权限', async () => {
    const { w } = mountCard()
    await w.find('[data-testid="lv-ext-cred-enable"]').trigger('click')
    const consent = w.find('[data-testid="lv-ext-consent"]')
    expect(consent.exists()).toBe(true)
    expect(consent.text()).toContain('只有你在提示框里点了「保存」')
    expect(consent.find('a').attributes('href')).toBe('/legal/privacy-policy.html')
    expect(h.request).not.toHaveBeenCalled()
  })

  it('「同意并开启」在点击处理里同步发出申请（浏览器只认点击当下的申请）', async () => {
    const { w } = mountCard()
    await w.find('[data-testid="lv-ext-cred-enable"]').trigger('click')
    w.find('[data-testid="lv-ext-consent-agree"]').element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    // 不等任何微任务：同步就已发出
    expect(h.request).toHaveBeenCalledTimes(1)
  })

  it('取消收起条款', async () => {
    const { w } = mountCard()
    await w.find('[data-testid="lv-ext-cred-enable"]').trigger('click')
    await w.find('[data-testid="lv-ext-consent-cancel"]').trigger('click')
    expect(w.find('[data-testid="lv-ext-consent"]').exists()).toBe(false)
  })

  it('未开 E2E：说明原因，开启按钮不可用', () => {
    h.prereq = 'e2e'
    const { w } = mountCard()
    expect(w.text()).toContain('需要先在上方开启端到端加密')
    expect(w.find('[data-testid="lv-ext-cred-enable"]').attributes('disabled')).toBeDefined()
  })

  it('已开启：显示「已开启」与关闭按钮；开启成功时条款自动收起', async () => {
    const { w, store } = mountCard()
    await w.find('[data-testid="lv-ext-cred-enable"]').trigger('click')
    store.caps = { ...store.caps, granted: true }
    await nextTick()
    expect(w.find('[data-testid="lv-ext-consent"]').exists()).toBe(false)
    expect(w.find('[data-testid="lv-ext-cred-status"]').text()).toBe('已开启')
    await w.find('[data-testid="lv-ext-cred-disable"]').trigger('click')
    expect(h.disable).toHaveBeenCalled()
  })

  it('等待浏览器授权时提示并禁用按钮', async () => {
    const { w, store } = mountCard()
    await w.find('[data-testid="lv-ext-cred-enable"]').trigger('click')
    store.consentPending = true
    await nextTick()
    expect(w.find('[data-testid="lv-ext-consent-waiting"]').exists()).toBe(true)
    expect(w.find('[data-testid="lv-ext-consent-agree"]').attributes('disabled')).toBeDefined()
  })
})
