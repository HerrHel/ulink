import { nextTick } from 'vue'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { storageFailing } from '../../lib/storageFailing.js'
import WorkspaceGuideBanner from '../../components/shell/WorkspaceGuideBanner.vue'
import { setLocale } from '../../i18n/index.js'
import { EDGE_ADDON_URL } from '../../config/urls.js'
import { webSaveBookmarklet } from '../../lib/webSaveBookmarklet.js'
import { useDataStore } from '../../stores/data.js'

const quickSaveUrl = vi.hoisted(() => vi.fn())
vi.mock('../../composables/domain/quickSave.js', () => ({ quickSaveUrl }))

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36'
const mockUA = (ua: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)

describe('WorkspaceGuideBanner', () => {
  afterEach(() => { vi.restoreAllMocks() })

  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    quickSaveUrl.mockReset()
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

  it('coldStartImport：直接输入网址是主操作，导入与 Edge 扩展是文字入口', async () => {
    mockUA(`${CHROME} Edg/149.0.0.0`)
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'coldStartImport' }, edgeUrl: EDGE_ADDON_URL } })
    expect(w.find('[data-testid="lv-retention-url"]').exists()).toBe(true)
    expect(w.findAll('.btn-primary').map((b) => b.text())).toEqual(['存下'])
    const edgeLink = w.find('[data-testid="lv-retention-edge"]')
    expect(edgeLink.attributes('href')).toBe(EDGE_ADDON_URL)
    expect(edgeLink.attributes('target')).toBe('_blank')

    await w.find('[data-testid="lv-retention-import"]').trigger('click')
    expect(w.emitted('import')).toHaveLength(1)
    await w.find('[data-testid="lv-retention-dismiss"]').trigger('click')
    expect(w.emitted('dismiss')).toHaveLength(1)
    w.unmount()
  })

  it('存下后原地显示书签名并清空输入框，改名跟着变，删掉后不再显示', async () => {
    quickSaveUrl.mockImplementation(async () => {
      useDataStore().bookmarks = [{ id: 'n1', title: '哔哩哔哩', url: 'https://bilibili.com' }] as never
      return { status: 'saved', id: 'n1' }
    })
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'coldStartImport' }, edgeUrl: EDGE_ADDON_URL } })
    const input = w.find<HTMLInputElement>('[data-testid="lv-retention-url"]')
    await input.setValue(' bilibili.com ')
    await w.find('form').trigger('submit')
    await vi.waitFor(() => expect(input.element.value).toBe(''))
    expect(quickSaveUrl).toHaveBeenCalledExactlyOnceWith('bilibili.com', false)
    await w.setProps({ prompt: { kind: 'keepSaving', localCount: 1 } })
    expect(w.text()).toContain('已存好：哔哩哔哩')
    useDataStore().bookmarks = [] as never
    await w.vm.$nextTick()
    expect(w.text()).toContain('已存好 1 个')
    w.unmount()
  })

  it('已有同一页时给「仍然保存」，点了才再存；改了输入就收起', async () => {
    quickSaveUrl.mockResolvedValue({ status: 'duplicate', id: 'x1', title: 'B 站', where: '视频' })
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'coldStartImport' }, edgeUrl: EDGE_ADDON_URL } })
    const input = w.find<HTMLInputElement>('[data-testid="lv-retention-url"]')
    const force = () => w.find('[data-testid="lv-retention-force"]')
    expect(force().exists()).toBe(false)
    await input.setValue('bilibili.com')
    await w.find('form').trigger('submit')
    await vi.waitFor(() => expect(force().exists()).toBe(true))
    await input.setValue('bilibili.com/x')
    expect(force().exists()).toBe(false)
    await w.find('form').trigger('submit')
    await vi.waitFor(() => expect(force().exists()).toBe(true))
    quickSaveUrl.mockResolvedValue({ status: 'saved', id: 'n2' })
    await force().trigger('click')
    await vi.waitFor(() => expect(input.element.value).toBe(''))
    expect(quickSaveUrl).toHaveBeenLastCalledWith('bilibili.com/x', true)
    expect(force().exists()).toBe(false)
    w.unmount()
  })

  it('空内容、认不出、已存过、下载失败都就地说明并保留输入，重新输入后提示消失', async () => {
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'coldStartImport' }, edgeUrl: EDGE_ADDON_URL } })
    const input = w.find<HTMLInputElement>('[data-testid="lv-retention-url"]')
    const err = () => w.find('.ws-guide-error').text()
    await w.find('form').trigger('submit')
    expect(err()).toBe('先粘贴一个网址')
    expect(quickSaveUrl).not.toHaveBeenCalled()

    await input.setValue('github.com')
    expect(err()).toBe('')
    quickSaveUrl.mockResolvedValueOnce({ status: 'duplicate', id: 'x2', title: 'GitHub', where: '工具 · 3个月前' })
    await w.find('form').trigger('submit')
    await vi.waitFor(() => expect(err()).toContain('已经存过「GitHub」（工具 · 3个月前）'))
    quickSaveUrl.mockResolvedValueOnce({ status: 'invalid' })
    await w.find('form').trigger('submit')
    await vi.waitFor(() => expect(err()).toContain('没认出网址'))
    quickSaveUrl.mockRejectedValueOnce(new Error('chunk'))
    await w.find('form').trigger('submit')
    await vi.waitFor(() => expect(err()).toContain('没存上'))
    expect(input.element.value).toBe('github.com')
    w.unmount()
  })

  it('没写进本机时，哪种引导都不说已存好，只给重试；写成后恢复', async () => {
    for (const kind of ['keepSaving', 'webSave', 'guestLocalSync'] as const) {
      const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind, localCount: 1 }, edgeUrl: EDGE_ADDON_URL } })
      const before = w.text()
      storageFailing.value = true
      await nextTick()
      expect(w.find('.ws-guide-title').text()).toBe('有内容还没写进本机')
      expect(w.findAll('button, a').map((b) => b.text())).toEqual(['重试'])
      storageFailing.value = false
      await nextTick()
      expect(w.text()).toBe(before)
      w.unmount()
    }
    // 还没存过自己的：输入框留着
    storageFailing.value = true
    const cold = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'coldStartImport' }, edgeUrl: EDGE_ADDON_URL } })
    expect(cold.find('[data-testid="lv-retention-url"]').exists()).toBe(true)
    cold.unmount()
    storageFailing.value = false
  })

  it('保存途中重复提交只存一次', async () => {
    let done = (_: unknown) => {}
    quickSaveUrl.mockImplementation(() => new Promise((r) => { done = r }))
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'coldStartImport' }, edgeUrl: EDGE_ADDON_URL } })
    await w.find('[data-testid="lv-retention-url"]').setValue('a.com')
    await w.find('form').trigger('submit')
    await w.find('form').trigger('submit')
    await vi.waitFor(() => expect(quickSaveUrl).toHaveBeenCalledTimes(1))
    expect(w.find('[data-testid="lv-retention-add"]').text()).toBe('正在存…')
    done({ status: 'saved', id: 'x' })
    w.unmount()
  })

  it('webSave（Edge）：装扩展是唯一主操作，点过后换成试一次的说明', async () => {
    mockUA(`${CHROME} Edg/149.0.0.0`)
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'webSave' }, edgeUrl: EDGE_ADDON_URL } })
    expect(w.text()).toContain('以后在网页上直接存')
    expect(w.findAll('kbd').map((k) => k.text())).toEqual(['Ctrl', 'Shift', 'S'])
    expect(w.text()).not.toContain('{key}')
    expect(w.find('[data-testid="lv-web-save-drag"]').exists()).toBe(false)
    const cta = w.find('[data-testid="lv-web-save-edge"]')
    expect(cta.attributes('href')).toBe(EDGE_ADDON_URL)
    await cta.trigger('click')
    expect(w.text()).toContain('装好后，打开任意网页试一次')
    await w.setProps({ prompt: { kind: 'webSave', done: true } })
    expect(w.text()).toContain('存好了')
    expect(w.find('.ws-guide-actions a').exists()).toBe(false)
    w.unmount()
  })

  it('webSave（其他浏览器）：给可拖的按钮，点它不跳转、改为说明怎么拖', async () => {
    mockUA(CHROME)
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'webSave' }, edgeUrl: EDGE_ADDON_URL } })
    expect(w.text()).not.toContain('扩展')
    const drag = w.find('[data-testid="lv-web-save-drag"]')
    expect(drag.text()).toBe('存到与链')
    expect(drag.attributes('href')).toMatch(/^javascript:/)
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true })
    drag.element.dispatchEvent(ev)
    await w.vm.$nextTick()
    expect(ev.defaultPrevented).toBe(true)
    expect(w.findAll('kbd').map((k) => k.text())).toEqual(['Ctrl', 'Shift', 'B'])
    w.unmount()
  })

  it('书签栏按钮的代码打开主站保存入口，网址与标题正确转义', () => {
    const open = vi.fn()
    const code = webSaveBookmarklet('https://ulink.ren').replace(/^javascript:/, '')
    new Function('open', 'location', 'document', code)(open, { href: 'https://a.com/?q=1&b=中#x' }, { title: 'A & B' })
    const [url, target, features] = open.mock.calls[0]
    const u = new URL(url)
    expect(u.origin + u.pathname).toBe('https://ulink.ren/app')
    expect(u.searchParams.get('ext_save_url')).toBe('https://a.com/?q=1&b=中#x')
    expect(u.searchParams.get('ext_save_title')).toBe('A & B')
    expect([target, features]).toEqual(['_blank', 'noopener'])
  })

  it('非 Edge 浏览器不给扩展入口', () => {
    mockUA(CHROME)
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'coldStartImport' }, edgeUrl: EDGE_ADDON_URL } })
    expect(w.find('[data-testid="lv-retention-edge"]').exists()).toBe(false)
    expect(w.text()).not.toContain('扩展')
    w.unmount()
  })

  it('触屏设备：提示可粘贴 App 分享文字，不推荐装扩展', async () => {
    mockUA(`${CHROME} Edg/149.0.0.0`)
    const w = mount(WorkspaceGuideBanner, { props: { prompt: { kind: 'coldStartImport' }, edgeUrl: EDGE_ADDON_URL, touch: true } })
    expect(w.find('[data-testid="lv-retention-url"]').attributes('placeholder')).toContain('App 分享文字')
    expect(w.find('[data-testid="lv-retention-edge"]').exists()).toBe(false)
    expect(w.text()).not.toContain('扩展')
    expect(w.text()).not.toContain('电脑')
    await w.find('[data-testid="lv-retention-import"]').trigger('click')
    expect(w.emitted('import')).toHaveLength(1)
    w.unmount()
  })

  it('keepSaving：可接着存；电脑可导入，手机访客可登录', async () => {
    const prompt = { kind: 'keepSaving' as const, localCount: 1 }
    const pc = mount(WorkspaceGuideBanner, { props: { prompt, edgeUrl: EDGE_ADDON_URL, guest: true } })
    expect(pc.text()).toContain('已存好 1 个')
    expect(pc.find('[data-testid="lv-retention-url"]').exists()).toBe(true)
    await pc.find('[data-testid="lv-retention-import"]').trigger('click')
    expect(pc.emitted('import')).toHaveLength(1)
    pc.unmount()

    const phone = mount(WorkspaceGuideBanner, { props: { prompt, edgeUrl: EDGE_ADDON_URL, touch: true, guest: true } })
    expect(phone.find('[data-testid="lv-retention-import"]').exists()).toBe(false)
    await phone.find('[data-testid="lv-retention-login"]').trigger('click')
    expect(phone.emitted('login')).toHaveLength(1)
    await phone.setProps({ guest: false })
    expect(phone.find('[data-testid="lv-retention-login"]').exists()).toBe(false)
    expect(phone.find('[data-testid="lv-retention-import"]').exists()).toBe(false)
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
