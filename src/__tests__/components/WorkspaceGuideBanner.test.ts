import { describe, it, expect, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import WorkspaceGuideBanner from '../../components/shell/WorkspaceGuideBanner.vue'
import { setLocale } from '../../i18n/index.js'
import { EDGE_ADDON_URL } from '../../config/urls.js'

describe('WorkspaceGuideBanner', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    setLocale('zh-CN')
  })

  it('guestShareSync：渲染引导文案并触发 login / dismiss 事件', async () => {
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'guestShareSync' }, edgeUrl: EDGE_ADDON_URL } })

    expect(w.text()).toContain('已存到这台浏览器')
    await w.find('[data-testid="lv-retention-login"]').trigger('click')
    expect(w.emitted('login')).toHaveLength(1)

    await w.find('[data-testid="lv-retention-dismiss"]').trigger('click')
    expect(w.emitted('dismiss')).toHaveLength(1)
    w.unmount()
  })

  it('aiOrganizeImport：渲染导入条数并触发 ai-organize / dismiss 事件', async () => {
    const w = mount(WorkspaceGuideBanner, {
      props: { prompt: { kind: 'aiOrganizeImport', importCount: 73 }, edgeUrl: EDGE_ADDON_URL },
    })

    expect(w.text()).toContain('73')
    await w.find('[data-testid="lv-retention-ai"]').trigger('click')
    expect(w.emitted('ai-organize')).toHaveLength(1)

    await w.find('[data-testid="lv-retention-dismiss"]').trigger('click')
    expect(w.emitted('dismiss')).toHaveLength(1)
    w.unmount()
  })

  it('coldStartImport：提供 Edge 扩展外链，触发 import / dismiss 事件', async () => {
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'coldStartImport' }, edgeUrl: EDGE_ADDON_URL } })
    const edgeLink = w.find('[data-testid="lv-retention-edge"]')
    expect(edgeLink.attributes('href')).toBe(EDGE_ADDON_URL)
    expect(edgeLink.attributes('target')).toBe('_blank')

    await w.find('[data-testid="lv-retention-import"]').trigger('click')
    expect(w.emitted('import')).toHaveLength(1)

    await w.find('[data-testid="lv-retention-dismiss"]').trigger('click')
    expect(w.emitted('dismiss')).toHaveLength(1)
    w.unmount()
  })

  it('触屏设备只给导入、不推荐装扩展', () => {
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'coldStartImport' }, edgeUrl: EDGE_ADDON_URL, touch: true } })
    expect(w.find('[data-testid="lv-retention-edge"]').exists()).toBe(false)
    expect(w.find('[data-testid="lv-retention-import"]').classes()).toContain('btn-primary')
    expect(w.text()).not.toContain('扩展')
    w.unmount()
  })

  it('访客看到的 AI 整理文案提前说明需要登录', () => {
    const w = mount(WorkspaceGuideBanner, {
      props: { prompt: { kind: 'aiOrganizeImport', importCount: 12 }, edgeUrl: EDGE_ADDON_URL, guest: true },
    })
    expect(w.text()).toContain('登录后可免费试用')
    w.unmount()
  })

  it('英文模式文案与复数正常渲染', () => {
    setLocale('en-US')
    const w = mount(WorkspaceGuideBanner, {
      props: { prompt: { kind: 'aiOrganizeImport', importCount: 12 }, edgeUrl: EDGE_ADDON_URL },
    })
    expect(w.text()).toContain('Imported 12 bookmarks')
    expect(w.text()).toContain('Organize with AI')
    w.unmount()
  })
})
