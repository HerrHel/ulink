/**
 * useExtPanel — 扩展侧边栏模式的消息收发与保存编排
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { nextTick } from 'vue'

vi.mock('../../composables/domain/useBookmark.js', () => {
  const bmForm = { id: '', isOpen: false, url: '', title: '', notes: '', _autoTitle: '', _userEditedNotes: false, _revealNotes: 0 }
  return {
    bmForm,
    openBmModal: vi.fn(async () => {}),
    autoFetchFromUrl: vi.fn(),
    findDuplicateBookmarks: vi.fn(() => ({ exact: null, suffix: null })),
  }
})

vi.mock('../../composables/useExtCredentials.js', () => ({
  handleConsentResult: vi.fn(async () => {}),
  openCredentialSave: vi.fn(async () => {}),
}))

const fillMock = vi.hoisted(() => ({
  requestPasswordFill: vi.fn(async () => {}),
  notifyPasswordFillResult: vi.fn(),
}))
const captionsMock = vi.hoisted(() => ({
  receiveCaptions: vi.fn(),
}))
vi.mock('../../composables/useExtPasswordFill.js', () => fillMock)
vi.mock('../../composables/useExtCaptions.js', () => captionsMock)

import { useExtPanel, openPanelSave, __resetExtPanelForTest } from '../../composables/useExtPanel'
vi.mock('../../composables/useExtBrowserTools.js', () => ({
  handleBrowserBookmarks: vi.fn(),
  handleAssistResult: vi.fn(),
  startSiteIndexSync: vi.fn(),
}))
import * as cred from '../../composables/useExtCredentials.js'
import * as tools from '../../composables/useExtBrowserTools.js'
import { useExtPanelStore } from '../../stores/extPanel'
import { EXT_MSG_NS, EXT_MSG_VERSION } from '../../lib/extPanel'
import { __testMarkDataReady, __testResetDataReady } from '../../lib/dataReady'
import * as bm from '../../composables/domain/useBookmark.js'

const EXT = 'chrome-extension://abcdefghijklmnop'
const flush = async () => { await nextTick(); await new Promise((r) => setTimeout(r, 0)) }

function send(data: unknown, origin = EXT, source: MessageEventSource | null = window) {
  window.dispatchEvent(new MessageEvent('message', { data, origin, source }))
}
const tabMsg = (tab: Record<string, unknown>) => ({ ns: EXT_MSG_NS, v: EXT_MSG_VERSION, type: 'tab', tab })

let postSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  __resetExtPanelForTest()
  __testMarkDataReady()
  sessionStorage.clear()
  Object.assign(bm.bmForm, { id: '', isOpen: false, url: '', title: '', notes: '', _autoTitle: '', _userEditedNotes: false, _revealNotes: 0 })
  vi.mocked(bm.openBmModal).mockReset().mockResolvedValue(undefined)
  vi.mocked(bm.findDuplicateBookmarks).mockReturnValue({ exact: null, suffix: null })
  postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => {})
})

afterEach(() => {
  postSpy.mockRestore()
  __testResetDataReady()
})

describe('useExtPanel 模式判定', () => {
  it('未被嵌入时不启用，也不监听消息', () => {
    expect(useExtPanel({ framed: false })).toBe(false)
    expect(useExtPanelStore().active).toBe(false)
    send(tabMsg({ url: 'https://a.com' }))
    expect(useExtPanelStore().tab).toBeNull()
  })

  it('嵌入 + mode=panel 时启用并写会话标记', () => {
    window.history.replaceState(null, '', '/app?mode=panel')
    expect(useExtPanel({ framed: true, ancestorOrigins: [EXT] })).toBe(true)
    expect(useExtPanelStore().active).toBe(true)
    expect(sessionStorage.getItem('lv_ext_panel_mode')).toBe('1')
    window.history.replaceState(null, '', '/')
  })
})

describe('useExtPanel 消息处理', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/app?mode=panel')
    useExtPanel({ framed: true, ancestorOrigins: [EXT] })
    window.history.replaceState(null, '', '/')
  })

  it('握手 ready 只发给已确认的扩展 origin', () => {
    expect(postSpy).toHaveBeenCalledWith({ ns: EXT_MSG_NS, v: EXT_MSG_VERSION, type: 'ready' }, EXT)
  })

  it('接收当前页并回报是否已收藏', async () => {
    vi.mocked(bm.findDuplicateBookmarks).mockReturnValue({ exact: { id: 'b1' } as never, suffix: null })
    send(tabMsg({ url: 'https://a.com', title: 'A' }))
    await flush()
    const store = useExtPanelStore()
    expect(store.tab?.url).toBe('https://a.com/')
    expect(store.matchedId).toBe('b1')
    expect(postSpy).toHaveBeenCalledWith(
      { ns: EXT_MSG_NS, v: EXT_MSG_VERSION, type: 'matched', url: 'https://a.com/', saved: true }, EXT,
    )
  })

  it('拒收非扩展 origin、非父窗口、其他扩展的消息', async () => {
    send(tabMsg({ url: 'https://a.com' }), 'https://evil.example')
    send(tabMsg({ url: 'https://a.com' }), EXT, null)
    send(tabMsg({ url: 'https://a.com' }), 'chrome-extension://zzzzzzzzzzzzzzzz')
    await flush()
    expect(useExtPanelStore().tab).toBeNull()
  })

  it('save 消息：新页面打开新增弹窗并预填，划选文字作为用户备注保留', async () => {
    send(tabMsg({ url: 'https://a.com/x', title: '页面标题', selection: '我划的重点' }))
    await flush()
    send({ ns: EXT_MSG_NS, v: EXT_MSG_VERSION, type: 'save' })
    await flush()
    expect(bm.openBmModal).toHaveBeenCalledWith()
    expect(bm.bmForm.url).toBe('https://a.com/x')
    expect(bm.bmForm.title).toBe('页面标题')
    expect(bm.bmForm._autoTitle).toBe('页面标题')
    // 本地路径猜测不得覆盖真实标题，但 AI 仍可替换（title === _autoTitle）
    expect((bm.bmForm as unknown as { _userEditedTitle: boolean })._userEditedTitle).toBe(true)
    expect(bm.bmForm.notes).toBe('我划的重点')
    expect(bm.bmForm._userEditedNotes).toBe(true)
    expect(bm.autoFetchFromUrl).toHaveBeenCalled()
    expect(bm.bmForm._revealNotes).toBe(1)
  })

  const save = async (selection: string) => {
    send(tabMsg({ url: 'https://a.com/x', title: '页面标题', selection }))
    await flush()
    send({ ns: EXT_MSG_NS, v: EXT_MSG_VERSION, type: 'save' })
    await flush()
  }

  it('同一页已收藏：再划一段接在原备注后面，不覆盖也不重复', async () => {
    vi.mocked(bm.findDuplicateBookmarks).mockReturnValue({ exact: { id: 'b1' } as never, suffix: null })
    vi.mocked(bm.openBmModal).mockImplementation(async (id) => {
      Object.assign(bm.bmForm, { id, isOpen: true, url: 'https://a.com/x', notes: '第一段', _revealNotes: 0 })
    })
    await save('第二段')
    expect(bm.openBmModal).toHaveBeenCalledWith('b1')
    expect(bm.bmForm.notes).toBe('第一段\n\n第二段')
    expect(bm.bmForm._revealNotes).toBe(1)

    Object.assign(bm.bmForm, { isOpen: false })
    vi.mocked(bm.openBmModal).mockClear()
    await save('第一段')
    expect(bm.openBmModal).toHaveBeenCalledWith('b1')
    expect(bm.bmForm.notes).toBe('第一段')

    // 只是已有句子里的几个字，不算重复
    Object.assign(bm.bmForm, { isOpen: false })
    await save('一段')
    expect(bm.bmForm.notes).toBe('第一段\n\n一段')
  })

  it('已收藏、没划文字：只打开编辑，备注不变', async () => {
    vi.mocked(bm.findDuplicateBookmarks).mockReturnValue({ exact: { id: 'b1' } as never, suffix: null })
    vi.mocked(bm.openBmModal).mockImplementation(async (id) => {
      Object.assign(bm.bmForm, { id, isOpen: true, url: 'https://a.com/x', notes: '第一段', _revealNotes: 0 })
    })
    await save('')
    expect(bm.bmForm.notes).toBe('第一段')
    expect(bm.bmForm._revealNotes).toBe(0)
  })

  it('这一页的弹窗还没保存就再划一段：接在里面，不重置已填内容', async () => {
    Object.assign(bm.bmForm, { isOpen: true, url: 'https://a.com/x', title: '我改过的名字', notes: '第一段' })
    await save('第二段')
    expect(bm.openBmModal).not.toHaveBeenCalled()
    expect(bm.bmForm.title).toBe('我改过的名字')
    expect(bm.bmForm.notes).toBe('第一段\n\n第二段')
  })

  it('弹窗开着但是另一个网页：照常为新网页打开', async () => {
    Object.assign(bm.bmForm, { isOpen: true, url: 'https://b.com/', notes: '别页' })
    await save('新的一段')
    expect(bm.openBmModal).toHaveBeenCalledWith()
    expect(bm.bmForm.notes).toBe('新的一段')
  })

  it('点侧边栏里的「编辑」不会把上次划的文字再加一遍', async () => {
    send(tabMsg({ url: 'https://a.com/x', title: '页面标题', selection: '划过的' }))
    await flush()
    vi.mocked(bm.findDuplicateBookmarks).mockReturnValue({ exact: { id: 'b1' } as never, suffix: null })
    vi.mocked(bm.openBmModal).mockImplementation(async (id) => {
      Object.assign(bm.bmForm, { id, isOpen: true, url: 'https://a.com/x', notes: '原备注' })
    })
    await openPanelSave()
    expect(bm.bmForm.notes).toBe('原备注')
  })
})

describe('useExtPanel 2.1 消息分发', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/app?mode=panel')
    useExtPanel({ framed: true, ancestorOrigins: [EXT] })
    window.history.replaceState(null, '', '/')
    vi.mocked(cred.handleConsentResult).mockClear()
    vi.mocked(cred.openCredentialSave).mockClear()
  })
  const m = (body: Record<string, unknown>) => ({ ns: EXT_MSG_NS, v: EXT_MSG_VERSION, ...body })

  it('caps 写入扩展能力', () => {
    send(m({ type: 'caps', caps: { siteCredentials: true, granted: true, version: '2.1.0' } }))
    // 2.1.0 扩展不带 2.1.1 的能力字段：一律视为不支持
    expect(useExtPanelStore().caps).toEqual({
      siteCredentials: true, granted: true, version: '2.1.0',
      browserBookmarks: false, webAssist: false, webAssistOn: false, webAssistHidden: 0,
    })
    expect(tools.startSiteIndexSync).not.toHaveBeenCalled()
  })

  it('2.1.1：划词保存已开启时开始同步网站索引；导入结果与开关结果交给按需加载的模块', async () => {
    send(m({ type: 'caps', caps: { siteCredentials: true, granted: false, version: '2.1.1', browserBookmarks: true, webAssist: true, webAssistOn: true, webAssistHidden: 1 } }))
    await vi.waitFor(() => expect(tools.startSiteIndexSync).toHaveBeenCalled())
    send(m({ type: 'browser-bookmarks', ok: false, reason: 'denied' }))
    await vi.waitFor(() => expect(tools.handleBrowserBookmarks).toHaveBeenCalledWith({ type: 'browser-bookmarks', ok: false, reason: 'denied' }))
    send(m({ type: 'assist', on: true, source: 'dialog' }))
    await vi.waitFor(() => expect(tools.handleAssistResult).toHaveBeenCalledWith({ type: 'assist', on: true, source: 'dialog' }))
  })

  it('consent 交给授权结果处理（按需加载）', async () => {
    send(m({ type: 'consent', granted: true, version: '2.1.0', source: 'dialog' }))
    await vi.waitFor(() => expect(cred.handleConsentResult).toHaveBeenCalledWith({ type: 'consent', granted: true, version: '2.1.0', source: 'dialog' }))
  })

  it('credential 交给保存流程；来自其他 origin 的一律不收', async () => {
    const c = { url: 'https://github.com/login', username: 'me', password: 'pw' }
    send(m({ type: 'credential', credential: c }), 'https://evil.example')
    expect(cred.openCredentialSave).not.toHaveBeenCalled()
    send(m({ type: 'credential', credential: c }))
    await vi.waitFor(() => expect(cred.openCredentialSave).toHaveBeenCalledWith(c))
    expect(cred.openCredentialSave).toHaveBeenCalledTimes(1)
  })
})

describe('openPanelSave', () => {
  it('已收藏的页面直接打开编辑', async () => {
    useExtPanelStore().tab = { url: 'https://a.com/', title: 'A', description: '', selection: '', icon: '' }
    vi.mocked(bm.findDuplicateBookmarks).mockReturnValue({ exact: { id: 'b9' } as never, suffix: null })
    await openPanelSave()
    expect(bm.openBmModal).toHaveBeenCalledWith('b9')
    expect(bm.autoFetchFromUrl).not.toHaveBeenCalled()
  })

  it('没有当前页时什么都不做', async () => {
    await openPanelSave()
    expect(bm.openBmModal).not.toHaveBeenCalled()
  })
})

describe('标题清洗与回报去重', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/app?mode=panel')
    useExtPanel({ framed: true, ancestorOrigins: [EXT] })
    window.history.replaceState(null, '', '/')
  })

  it('去掉站点品牌尾巴', async () => {
    send(tabMsg({ url: 'https://zhuanlan.zhihu.com/p/1', title: '如何读论文 - 知乎' }))
    await flush()
    await openPanelSave()
    expect(bm.bmForm.title).toBe('如何读论文')
  })

  it('同一网址、同一收藏状态只回报一次', async () => {
    send(tabMsg({ url: 'https://a.com', title: 'A' }))
    await flush()
    send(tabMsg({ url: 'https://a.com', title: 'A 改了标题' }))
    await flush()
    const matched = postSpy.mock.calls.filter((c: unknown[]) => (c[0] as { type?: string }).type === 'matched')
    expect(matched).toHaveLength(1)
  })
})

describe('useExtPanel 2.3 代填与字幕消息分发', () => {
  const EDGE_PROD = 'chrome-extension://epjlkfndeonlpjocdafoiaomdigopeeh'

  beforeEach(() => {
    fillMock.requestPasswordFill.mockClear()
    fillMock.notifyPasswordFillResult.mockClear()
    captionsMock.receiveCaptions.mockClear()
  })

  it('captions-result 转发到 useExtCaptions.receiveCaptions', async () => {
    window.history.replaceState(null, '', '/app?mode=panel')
    useExtPanel({ framed: true, ancestorOrigins: [EXT] })
    window.history.replaceState(null, '', '/')

    const id = '11111111-2222-3333-4444-555555555555'
    send({ ns: EXT_MSG_NS, v: EXT_MSG_VERSION, type: 'captions-result', id, captions: { text: '字幕', title: 'T', description: 'D' } })
    await vi.waitFor(() => expect(captionsMock.receiveCaptions).toHaveBeenCalledWith({
      type: 'captions-result',
      id,
      captions: { text: '字幕', title: 'T', description: 'D' },
    }))
  })

  it('fill-request 与 fill-result 仅放行 Edge 发行版 ID（非信任扩展被拒）', async () => {
    window.history.replaceState(null, '', '/app?mode=panel')
    useExtPanel({ framed: true, ancestorOrigins: [EXT] })
    window.history.replaceState(null, '', '/')

    const id = '11111111-2222-4333-8444-555555555555'
    send({ ns: EXT_MSG_NS, v: EXT_MSG_VERSION, type: 'fill-request', id, origin: 'https://example.com', expiresAt: Date.now() + 5000 })
    send({ ns: EXT_MSG_NS, v: EXT_MSG_VERSION, type: 'fill-result', ok: true })
    await flush()
    expect(fillMock.requestPasswordFill).not.toHaveBeenCalled()
    expect(fillMock.notifyPasswordFillResult).not.toHaveBeenCalled()

    __resetExtPanelForTest()
    window.history.replaceState(null, '', '/app?mode=panel')
    useExtPanel({ framed: true, ancestorOrigins: [EDGE_PROD] })
    window.history.replaceState(null, '', '/')

    const req = { ns: EXT_MSG_NS, v: EXT_MSG_VERSION, type: 'fill-request', id, origin: 'https://example.com', expiresAt: Date.now() + 5000 }
    send(req, EDGE_PROD)
    await vi.waitFor(() => expect(fillMock.requestPasswordFill).toHaveBeenCalledWith({
      type: 'fill-request', id, origin: 'https://example.com', expiresAt: req.expiresAt,
    }))
    send({ ns: EXT_MSG_NS, v: EXT_MSG_VERSION, type: 'fill-result', ok: true }, EDGE_PROD)
    await vi.waitFor(() => expect(fillMock.notifyPasswordFillResult).toHaveBeenCalledWith(true))
  })
})
