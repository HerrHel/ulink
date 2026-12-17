/**
 * extension/background.js — 2.3.0 冷启动密码代填与 LOGIN_CAPTURED 来源 URL 守护测试
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

interface ChromeMock {
  sidePanel: {
    open: ReturnType<typeof vi.fn>
    setPanelBehavior: ReturnType<typeof vi.fn>
    setOptions: ReturnType<typeof vi.fn>
  }
  contextMenus: {
    removeAll: ReturnType<typeof vi.fn>
    create: ReturnType<typeof vi.fn>
    onClicked: { addListener: (fn: (info: unknown, tab: unknown) => void) => void }
  }
  commands: { onCommand: { addListener: ReturnType<typeof vi.fn> } }
  scripting: {
    executeScript: ReturnType<typeof vi.fn>
    getRegisteredContentScripts: ReturnType<typeof vi.fn>
    registerContentScripts: ReturnType<typeof vi.fn>
    unregisterContentScripts: ReturnType<typeof vi.fn>
  }
  runtime: {
    id: string
    getURL: (p: string) => string
    sendMessage: ReturnType<typeof vi.fn>
    onInstalled: { addListener: ReturnType<typeof vi.fn> }
    onMessage: { addListener: (fn: (msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => unknown) => void }
  }
  permissions: {
    contains: ReturnType<typeof vi.fn>
    onRemoved: { addListener: ReturnType<typeof vi.fn> }
  }
  tabs: {
    onUpdated: { addListener: ReturnType<typeof vi.fn> }
    onActivated: { addListener: ReturnType<typeof vi.fn> }
    onRemoved: { addListener: ReturnType<typeof vi.fn> }
    get: ReturnType<typeof vi.fn>
    query: ReturnType<typeof vi.fn>
  }
  windows: { onRemoved: { addListener: ReturnType<typeof vi.fn> } }
  storage: { local: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> } }
  action: {
    setBadgeText: ReturnType<typeof vi.fn>
    setBadgeBackgroundColor: ReturnType<typeof vi.fn>
    setTitle: ReturnType<typeof vi.fn>
  }
  i18n: { getMessage: (k: string) => string }
}

let menuHandler: ((info: unknown, tab: unknown) => void) | null = null
let messageHandler: ((msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => unknown) | null = null
let chromeMock: ChromeMock

async function loadBackground() {
  vi.resetModules()
  menuHandler = null
  messageHandler = null
  chromeMock = {
    sidePanel: {
      open: vi.fn(async () => {}),
      setPanelBehavior: vi.fn(async () => {}),
      setOptions: vi.fn(async () => {}),
    },
    contextMenus: {
      removeAll: vi.fn((cb?: () => void) => cb?.()),
      create: vi.fn(),
      onClicked: { addListener: (fn) => { menuHandler = fn } },
    },
    commands: { onCommand: { addListener: vi.fn() } },
    scripting: {
      executeScript: vi.fn(async () => [{ result: true, documentId: 'doc-cold-1' }]),
      getRegisteredContentScripts: vi.fn(async () => []),
      registerContentScripts: vi.fn(async () => {}),
      unregisterContentScripts: vi.fn(async () => {}),
    },
    runtime: {
      id: 'ext-id-edge',
      getURL: (p) => `chrome-extension://ext-id-edge/${p}`,
      sendMessage: vi.fn(async () => {}),
      onInstalled: { addListener: vi.fn() },
      onMessage: { addListener: (fn) => { messageHandler = fn } },
    },
    permissions: {
      contains: vi.fn(async () => false),
      onRemoved: { addListener: vi.fn() },
    },
    tabs: {
      onUpdated: { addListener: vi.fn() },
      onActivated: { addListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
      get: vi.fn(async () => null),
      query: vi.fn(async () => []),
    },
    windows: { onRemoved: { addListener: vi.fn() } },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => {}),
        remove: vi.fn(async () => {}),
      },
    },
    action: {
      setBadgeText: vi.fn(async () => {}),
      setBadgeBackgroundColor: vi.fn(async () => {}),
      setTitle: vi.fn(async () => {}),
    },
    i18n: { getMessage: (k) => k },
  }
  ;(globalThis as unknown as { chrome: ChromeMock }).chrome = chromeMock
  // @ts-expect-error 扩展后台脚本仅供浏览器 Service Worker 加载
  await import('../../../extension/background.js')
}

beforeEach(async () => {
  await loadBackground()
})

afterEach(() => {
  delete (globalThis as Record<string, unknown>).chrome
})

describe('extension/background.js — 2.3.0 运行时逻辑', () => {
  it('侧边栏冷启动时 PANEL_FILL_AVAILABLE 发信失败，仍保留 documentId 供 PANEL_TAKE_FILL 领取', async () => {
    chromeMock.runtime.sendMessage.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'))

    menuHandler!(
      { menuItemId: 'ulink-password-fill', editable: true, frameId: 0, pageUrl: 'https://login.example/signin' },
      { id: 7, windowId: 12, active: true, incognito: false, url: 'https://login.example/signin' },
    )

    await vi.waitFor(() => expect(chromeMock.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'PANEL_FILL_AVAILABLE',
      windowId: 12,
    }))

    let taken: { documentId?: string | null; prepared?: boolean; url?: string } | null = null
    messageHandler!(
      { type: 'PANEL_TAKE_FILL', windowId: 12 },
      { id: 'ext-id-edge', url: 'chrome-extension://ext-id-edge/sidepanel.html' },
      (res) => { taken = res as typeof taken },
    )

    expect(taken).not.toBeNull()
    expect(taken!.prepared).toBe(true)
    expect(taken!.documentId).toBe('doc-cold-1')
    expect(taken!.url).toBe('https://login.example/signin')

    // 一次性领取：第二次取返回 null
    let second: unknown = 'unset'
    messageHandler!(
      { type: 'PANEL_TAKE_FILL', windowId: 12 },
      { id: 'ext-id-edge', url: 'chrome-extension://ext-id-edge/sidepanel.html' },
      (res) => { second = res },
    )
    expect(second).toBeNull()
  })

  it('LOGIN_CAPTURED 以发信文档 sender.url 为准，即使提交后 sender.tab.url 已跳转也不会错配', async () => {
    let captureRes: { ok?: boolean } | null = null
    const asyncRet = messageHandler!(
      { type: 'LOGIN_CAPTURED', username: 'alice', password: 'pw' },
      { id: 'ext-id-edge', frameId: 0, url: 'https://sso.example/login', tab: { id: 9, url: 'https://redirected.other/' } },
      (res) => { captureRes = res as { ok?: boolean } },
    )
    expect(asyncRet).toBe(true)
    await vi.waitFor(() => expect(captureRes).toEqual({ ok: true }))

    let promptInfo: { host?: string; username?: string } | null = null
    messageHandler!(
      { type: 'PROMPT_INFO' },
      { id: 'ext-id-edge', url: 'chrome-extension://ext-id-edge/login-prompt.html', tab: { id: 9, url: 'https://sso.example/home' } },
      (res) => { promptInfo = res as typeof promptInfo },
    )
    expect(promptInfo).toEqual({ host: 'sso.example', username: 'alice' })
  })
})
