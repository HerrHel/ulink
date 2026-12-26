/**
 * useExtBrowserTools — 扩展 2.1.1 主站侧编排
 * 锁死：请求在调用时同步发出；导入前先确认、已有的跳过；私密空间不推网站索引；关闭立即生效。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => ({
  post: vi.fn(),
  toast: vi.fn(),
  choice: vi.fn(async (..._args: unknown[]): Promise<string | null> => 'flat'),
  importData: vi.fn(),
}))

vi.mock('../../composables/extPanelChannel.js', () => ({ postToExtension: h.post }))
vi.mock('../../lib/toast.js', () => ({ toast: h.toast }))
vi.mock('../../lib/dataReady.js', () => ({ whenDataReady: async () => {} }))
// 预览确认由 h.choice 模拟：返回分类方式，null = 取消
vi.mock('../../composables/domain/useDataIO.js', () => ({
  previewAndImport: async (req: { folders?: string[]; build: (m: string) => unknown }) => {
    const mode = await h.choice(req)
    if (mode) h.importData(req.build(mode))
  },
}))

import {
  __resetExtBrowserToolsForTest,
  handleAssistResult,
  handleBrowserBookmarks,
  requestBrowserBookmarks,
  setWebAssist,
  startSiteIndexSync,
  unhideWebAssist,
} from '../../composables/useExtBrowserTools'
import { useExtPanelStore } from '../../stores/extPanel'
import { useDataStore } from '../../stores/data'
import { useUIStore } from '../../stores/ui'
import { siteIndexHash } from '../../lib/extSiteIndex'
import type { Bookmark } from '../../types'

const item = (url: string, folder = '') => ({ title: url, url, folder, addedAt: 0 })

function seed(urls: string[]) {
  const ds = useDataStore()
  ds.bookmarks = urls.map((url, i) => ({ id: 'b' + i, title: url, url, categoryId: 'uncategorized', order: i } as unknown as Bookmark))
}

beforeEach(() => {
  __resetExtBrowserToolsForTest()
  h.post.mockClear()
  h.toast.mockClear()
  h.choice.mockClear()
  h.importData.mockClear()
  const store = useExtPanelStore()
  store.active = true
  store.caps = { ...store.caps, browserBookmarks: true, webAssist: true }
})

describe('从浏览器书签导入', () => {
  it('点击时同步发出请求并进入等待', () => {
    requestBrowserBookmarks()
    expect(h.post).toHaveBeenCalledWith({ type: 'bookmarks-request' })
    expect(useExtPanelStore().bookmarksPending).toBe(true)
  })

  it('用户没给权限：提示，不导入', async () => {
    await handleBrowserBookmarks({ type: 'browser-bookmarks', ok: false, reason: 'denied' })
    expect(useExtPanelStore().bookmarksPending).toBe(false)
    expect(h.toast).toHaveBeenCalledWith(expect.any(String), false)
    expect(h.importData).not.toHaveBeenCalled()
  })

  it('全都已有：不弹确认，直接提示', async () => {
    seed(['https://a.com/'])
    await handleBrowserBookmarks({ type: 'browser-bookmarks', ok: true, items: [item('https://a.com/')], total: 1 })
    expect(h.choice).not.toHaveBeenCalled()
    expect(h.importData).not.toHaveBeenCalled()
  })

  it('有文件夹时提供「按文件夹」选项；选了就按文件夹建分类导入', async () => {
    seed([])
    h.choice.mockResolvedValueOnce('folders')
    await handleBrowserBookmarks({ type: 'browser-bookmarks', ok: true, items: [item('https://a.com/', '工作'), item('https://b.com/')], total: 2 })
    expect((h.choice.mock.calls[0] as unknown as [{ folders: string[] }])[0].folders).toEqual(['工作'])
    const data = h.importData.mock.calls[0][0]
    expect(data.categories.map((c: { name: string }) => c.name)).toEqual(['工作'])
    expect(data.bookmarks).toHaveLength(2)
  })

  it('取消：不导入', async () => {
    seed([])
    h.choice.mockResolvedValueOnce(null)
    await handleBrowserBookmarks({ type: 'browser-bookmarks', ok: true, items: [item('https://a.com/')], total: 1 })
    expect(h.importData).not.toHaveBeenCalled()
  })
})

describe('划词保存与已收藏提示', () => {
  it('开启：同步发请求；关闭：立即更新状态', () => {
    setWebAssist(true)
    expect(h.post).toHaveBeenCalledWith({ type: 'assist-enable' })
    expect(useExtPanelStore().assistPending).toBe(true)
    setWebAssist(false)
    expect(h.post).toHaveBeenCalledWith({ type: 'assist-disable' })
    expect(useExtPanelStore().caps.webAssistOn).toBe(false)
  })

  it('浏览器拒绝：保持关闭并提示', () => {
    handleAssistResult({ type: 'assist', on: false, source: 'dialog' })
    expect(useExtPanelStore().caps.webAssistOn).toBe(false)
    expect(h.toast).toHaveBeenCalledWith(expect.any(String), false)
  })

  it('恢复隐藏的网站', () => {
    useExtPanelStore().caps = { ...useExtPanelStore().caps, webAssistHidden: 3 }
    unhideWebAssist()
    expect(h.post).toHaveBeenCalledWith({ type: 'assist-unhide' })
    expect(useExtPanelStore().caps.webAssistHidden).toBe(0)
  })

  it('开启后推送已收藏网站的哈希（不含网址）；私密空间不推', async () => {
    seed(['https://www.github.com/x', 'https://github.com/y', 'https://a.com/'])
    useExtPanelStore().caps = { ...useExtPanelStore().caps, webAssistOn: true }
    useUIStore().curSpace = 'vault'
    startSiteIndexSync()
    await new Promise((r) => setTimeout(r, 20))
    expect(h.post).not.toHaveBeenCalled()

    useUIStore().curSpace = 'main'
    __resetExtBrowserToolsForTest()
    startSiteIndexSync()
    await vi.waitFor(() => expect(h.post).toHaveBeenCalled())
    const msg = h.post.mock.calls[0][0]
    expect(msg.type).toBe('site-index')
    const expected = [await siteIndexHash('github.com'), await siteIndexHash('a.com')].sort()
    expect(msg.hashes).toEqual(expected)
    expect(JSON.stringify(msg)).not.toContain('github')
  })
})
