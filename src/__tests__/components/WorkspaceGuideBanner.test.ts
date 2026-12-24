import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import WorkspaceGuideBanner from '../../components/shell/WorkspaceGuideBanner.vue'
import { setLocale } from '../../i18n/index.js'
import { EDGE_ADDON_URL } from '../../config/urls.js'

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36'
const mockUA = (ua: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)

describe('WorkspaceGuideBanner', () => {
  afterEach(() => { vi.restoreAllMocks() })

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

  it('guestLocalSync：写明本机书签数量并触发 login', async () => {
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'guestLocalSync', localCount: 6 }, edgeUrl: EDGE_ADDON_URL } })
    expect(w.text()).toContain('6 个书签只存在这个浏览器里')
    await w.find('[data-testid="lv-retention-login"]').trigger('click')
    expect(w.emitted('login')).toHaveLength(1)
    w.unmount()
  })

  it('aiOrganizeImport：渲染未分类条数并触发 ai-organize / dismiss 事件', async () => {
    const w = mount(WorkspaceGuideBanner, {
      props: { prompt: { kind: 'aiOrganizeImport', uncatCount: 73 }, edgeUrl: EDGE_ADDON_URL },
    })

    expect(w.text()).toContain('73')
    await w.find('[data-testid="lv-retention-ai"]').trigger('click')
    expect(w.emitted('ai-organize')).toHaveLength(1)

    await w.find('[data-testid="lv-retention-dismiss"]').trigger('click')
    expect(w.emitted('dismiss')).toHaveLength(1)
    w.unmount()
  })

  it('coldStartImport：导入是主按钮，电脑版 Edge 另给扩展文字链接', async () => {
    mockUA(`${CHROME} Edg/149.0.0.0`)
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'coldStartImport' }, edgeUrl: EDGE_ADDON_URL } })
    const edgeLink = w.find('[data-testid="lv-retention-edge"]')
    expect(edgeLink.attributes('href')).toBe(EDGE_ADDON_URL)
    expect(edgeLink.attributes('target')).toBe('_blank')
    expect(edgeLink.classes()).not.toContain('btn-primary')
    expect(w.find('[data-testid="lv-retention-import"]').classes()).toContain('btn-primary')

    await w.find('[data-testid="lv-retention-import"]').trigger('click')
    expect(w.emitted('import')).toHaveLength(1)

    await w.find('[data-testid="lv-retention-dismiss"]').trigger('click')
    expect(w.emitted('dismiss')).toHaveLength(1)
    w.unmount()
  })

  it('非 Edge 浏览器不给扩展入口', () => {
    mockUA(CHROME)
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'coldStartImport' }, edgeUrl: EDGE_ADDON_URL } })
    expect(w.find('[data-testid="lv-retention-edge"]').exists()).toBe(false)
    expect(w.text()).not.toContain('扩展')
    w.unmount()
  })

  it('触屏设备主推粘贴网址，导入降为文字入口，不推荐装扩展', async () => {
    mockUA(`${CHROME} Edg/149.0.0.0`)
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'coldStartImport' }, edgeUrl: EDGE_ADDON_URL, touch: true } })
    expect(w.find('[data-testid="lv-retention-edge"]').exists()).toBe(false)
    expect(w.find('[data-testid="lv-retention-import"]').classes()).not.toContain('btn-primary')
    expect(w.text()).not.toContain('扩展')
    expect(w.text()).not.toContain('电脑')
    await w.find('[data-testid="lv-retention-add"]').trigger('click')
    expect(w.emitted('add')).toHaveLength(1)
    await w.find('[data-testid="lv-retention-import"]').trigger('click')
    expect(w.emitted('import')).toHaveLength(1)
    w.unmount()
  })

  it('keepSaving：主按钮再存一个；电脑可导入，手机访客可登录', async () => {
    const prompt = { kind: 'keepSaving' as const, localCount: 1 }
    const pc = mount(WorkspaceGuideBanner, { props: { prompt, edgeUrl: EDGE_ADDON_URL, guest: true } })
    expect(pc.text()).toContain('已存好 1 个')
    await pc.find('[data-testid="lv-retention-add"]').trigger('click')
    await pc.find('[data-testid="lv-retention-import"]').trigger('click')
    expect(pc.emitted('add')).toHaveLength(1)
    expect(pc.emitted('import')).toHaveLength(1)
    pc.unmount()

    const phone = mount(WorkspaceGuideBanner, { props: { prompt, edgeUrl: EDGE_ADDON_URL, touch: true, guest: true } })
    expect(phone.find('[data-testid="lv-retention-import"]').exists()).toBe(false)
    await phone.find('[data-testid="lv-retention-login"]').trigger('click')
    expect(phone.emitted('login')).toHaveLength(1)
    await phone.setProps({ guest: false })
    expect(phone.find('[data-testid="lv-retention-login"]').exists()).toBe(false)
    phone.unmount()
  })

  it('访客看到的 AI 整理文案提前说明需要登录', () => {
    const w = mount(WorkspaceGuideBanner, {
      props: { prompt: { kind: 'aiOrganizeImport', uncatCount: 12 }, edgeUrl: EDGE_ADDON_URL, guest: true },
    })
    expect(w.text()).toContain('登录后可免费试用')
    w.unmount()
  })

  it('英文模式文案与复数正常渲染', () => {
    setLocale('en-US')
    const w = mount(WorkspaceGuideBanner, {
      props: { prompt: { kind: 'aiOrganizeImport', uncatCount: 12 }, edgeUrl: EDGE_ADDON_URL },
    })
    expect(w.text()).toContain('12 bookmarks are uncategorized')
    expect(w.text()).toContain('Organize with AI')
    w.unmount()
  })
})
