/**
 * 慢网页也要马上能保存：
 * - 侧边栏先推浏览器已知的网址与标题，再补现场提取的简介、划词；
 * - 快捷键 / 右键保存不等网页加载完，网页卡死时最多等 1 秒。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

type Fn = ReturnType<typeof vi.fn>
type Tab = { id: number; windowId: number; active: boolean; url?: string; title: string }
type Posted = { type: string; tab?: { url: string; title: string; description: string } | null }

const listeners: Record<string, (...a: unknown[]) => unknown> = {}
const on = (key: string) => ({ addListener: (fn: (...a: unknown[]) => unknown) => { listeners[key] = fn } })

function mockChrome(executeScript: Fn, query: Fn, sendMessage: Fn) {
  ;(globalThis as Record<string, unknown>).chrome = {
    sidePanel: { open: vi.fn(async () => {}), setPanelBehavior: vi.fn(async () => {}) },
    contextMenus: { removeAll: vi.fn((cb: () => void) => cb()), create: vi.fn(), onClicked: on('menu') },
    commands: { onCommand: on('command') },
    scripting: { executeScript, getRegisteredContentScripts: vi.fn(async () => []) },
    runtime: {
      id: 'ext', getURL: (p: string) => 'chrome-extension://ext/' + p, getManifest: () => ({ version: '9.9.9' }),
      sendMessage, onInstalled: on('installed'), onMessage: on('message'),
    },
    permissions: { contains: vi.fn(async () => false), onRemoved: on('permRemoved') },
    tabs: { query, get: vi.fn(async () => null), onUpdated: on('updated'), onActivated: on('activated'), onRemoved: on('removed') },
    windows: { getCurrent: vi.fn(async () => ({ id: 1 })), onRemoved: on('winRemoved') },
    storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) } },
    action: { onClicked: on('icon'), setBadgeText: vi.fn(async () => {}), setBadgeBackgroundColor: vi.fn(async () => {}), setTitle: vi.fn(async () => {}) },
    i18n: { getMessage: (k: string) => k },
  }
}

const tabA: Tab = { id: 7, windowId: 1, active: true, url: 'https://a.example/', title: '标签 A' }
const tabB: Tab = { id: 8, windowId: 1, active: true, url: 'https://b.example/', title: '标签 B' }

beforeEach(() => { vi.resetModules(); vi.useFakeTimers() })
afterEach(() => {
  vi.useRealTimers()
  document.body.innerHTML = ''
  delete (globalThis as Record<string, unknown>).chrome
})

describe('侧边栏当前页卡片', () => {
  let posted: Posted[]
  let current: Tab
  let sendReady: () => Promise<void>
  /** 每次 GET_CURRENT_TAB 的回包，由用例决定何时返回 */
  let replies: Array<(v: unknown) => void>

  beforeEach(async () => {
    posted = []; replies = []; current = tabA
    document.body.innerHTML = '<iframe id="app"></iframe><div id="loading"></div><div id="offline"></div><button id="retry"></button><a id="openSite"></a>'
    const sendMessage = vi.fn((m: { type: string }) => m.type === 'GET_CURRENT_TAB'
      ? new Promise((resolve) => { replies.push(resolve) })
      : Promise.resolve(null))
    mockChrome(vi.fn(), vi.fn(async () => [current]), sendMessage)
    // @ts-expect-error 扩展页面脚本无类型声明
    await import('../../../extension/sidepanel.js')
    const win = (document.getElementById('app') as HTMLIFrameElement).contentWindow!
    vi.spyOn(win, 'postMessage').mockImplementation(((m: Posted) => { posted.push(m) }) as never)
    sendReady = async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: win, origin: 'https://ulink.ren', data: { ns: 'ulink-ext', v: 1, type: 'ready' },
      }))
      await vi.advanceTimersByTimeAsync(0)
    }
    await sendReady()
  })
  const tabs = () => posted.filter((m) => m.type === 'tab').map((m) => m.tab && [m.tab.url, m.tab.title, m.tab.description])
  const lastTab = () => tabs().slice(-1)[0]

  it('网页还没响应时先推网址和标题，响应后补上简介', async () => {
    expect(tabs()).toEqual([['https://a.example/', '标签 A', '']])
    replies[0]({ ...tabA, title: 'OG 标题', description: '简介' })
    await vi.advanceTimersByTimeAsync(0)
    expect(tabs()[1]).toEqual(['https://a.example/', 'OG 标题', '简介'])
  })

  it('换到卡住的网页时马上换卡片，上一页迟到的结果不会盖回来', async () => {
    current = tabB
    listeners.activated({ windowId: 1 })
    await vi.advanceTimersByTimeAsync(150)
    expect(lastTab()).toEqual(['https://b.example/', '标签 B', ''])
    replies[0]({ ...tabA, title: 'OG 标题', description: '简介' })
    await vi.advanceTimersByTimeAsync(0)
    expect(lastTab()).toEqual(['https://b.example/', '标签 B', ''])
  })

  it('同一页重读不再推基本信息，已有的标题和简介不闪回', async () => {
    replies[0]({ ...tabA, title: 'OG 标题', description: '简介' })
    await vi.advanceTimersByTimeAsync(0)
    listeners.updated(7, { status: 'complete' }, tabA)
    await vi.advanceTimersByTimeAsync(150)
    expect(replies).toHaveLength(2)
    expect(tabs()).toHaveLength(2)
  })

  it('与链在侧边栏里刷新后，同一页也重新推基本信息', async () => {
    await sendReady()
    expect(tabs()).toEqual([['https://a.example/', '标签 A', ''], ['https://a.example/', '标签 A', '']])
  })

  it('侧边栏开着时再点图标：不是当前页就刷新，已是当前页就收起，别的窗口不管', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {})
    const click = async (windowId: number) => {
      listeners.message({ type: 'PANEL_ICON_CLICKED', windowId }, { id: 'ext' }, () => {})
      await vi.advanceTimersByTimeAsync(0)
    }
    current = tabB
    await click(2)
    expect(lastTab()).toEqual(['https://a.example/', '标签 A', ''])
    await click(1)
    expect(lastTab()).toEqual(['https://b.example/', '标签 B', ''])
    expect(close).not.toHaveBeenCalled()
    await click(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('换到内部页时马上收起卡片', async () => {
    current = { id: 9, windowId: 1, active: true, title: '设置' }
    listeners.activated({ windowId: 1 })
    await vi.advanceTimersByTimeAsync(150)
    expect(lastTab()).toBeNull()
  })
})

describe('点工具栏图标', () => {
  it('关掉浏览器代开（含老版本存下的设置），点击时同步打开侧边栏并通知它', async () => {
    const sent = vi.fn(async () => null)
    mockChrome(vi.fn(), vi.fn(async () => []), sent)
    // @ts-expect-error 扩展后台脚本无类型声明
    await import('../../../extension/background.js')
    const panel = (globalThis as unknown as { chrome: { sidePanel: { open: Fn; setPanelBehavior: Fn } } }).chrome.sidePanel
    // 不等 onInstalled：升级后后台一启动就要改掉
    expect(panel.setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: false })
    listeners.icon(tabA)
    expect(panel.open).toHaveBeenCalledWith({ windowId: 1 })
    expect(sent).toHaveBeenCalledWith({ type: 'PANEL_ICON_CLICKED', windowId: 1 })
  })
})

describe('快捷键 / 右键保存', () => {
  async function save(executeScript: Fn) {
    const sendMessage = vi.fn(async () => ({ ok: true }))
    mockChrome(executeScript, vi.fn(async () => []), sendMessage)
    // @ts-expect-error 扩展后台脚本无类型声明
    await import('../../../extension/background.js')
    listeners.menu({ menuItemId: 'save-selection-to-linkvault', selectionText: '选中的字' }, tabA)
    return sendMessage
  }

  it('立即注入，不等网页加载完', async () => {
    const exec = vi.fn(async () => [{ result: { title: 'OG 标题', description: '简介', selection: '' } }])
    const sent = await save(exec)
    await vi.advanceTimersByTimeAsync(0)
    expect(exec).toHaveBeenCalledWith(expect.objectContaining({ injectImmediately: true }))
    expect(sent).toHaveBeenCalledWith({ type: 'PANEL_SAVE', save: { tabId: 7, tab: expect.objectContaining({ title: 'OG 标题', selection: '选中的字' }) } })
  })

  it('网页卡死时 1 秒后用网址、标题和选中的文字保存', async () => {
    const sent = await save(vi.fn(() => new Promise(() => {})))
    await vi.advanceTimersByTimeAsync(999)
    expect(sent).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toHaveBeenCalledWith({ type: 'PANEL_SAVE', save: { tabId: 7, tab: expect.objectContaining({ url: 'https://a.example/', title: '标签 A', selection: '选中的字' }) } })
  })

  it('右键保存链接时不读当前网页，网页卡死也马上保存', async () => {
    const exec = vi.fn(() => new Promise(() => {}))
    const sent = await save(exec)
    exec.mockClear(); sent.mockClear()
    listeners.menu({ menuItemId: 'save-to-linkvault', linkUrl: 'https://link.example/x' }, tabA)
    await vi.advanceTimersByTimeAsync(0)
    expect(exec).not.toHaveBeenCalled()
    expect(sent).toHaveBeenCalledWith({ type: 'PANEL_SAVE', save: { tabId: 7, tab: expect.objectContaining({ url: 'https://link.example/x' }) } })
  })
})
