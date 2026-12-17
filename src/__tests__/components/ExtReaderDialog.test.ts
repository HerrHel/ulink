/**
 * ExtReaderDialog — 扩展 2.3 侧栏阅读视图弹窗测试
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

const jinaMock = vi.hoisted(() => ({
  fetch: vi.fn(),
}))

vi.mock('../../lib/ai/jinaReader.js', () => ({
  fetchPageContentViaJina: (...args: unknown[]) => jinaMock.fetch(...args),
}))

import ExtReaderDialog from '../../components/shell/ExtReaderDialog.vue'
import { useExtPanelStore } from '../../stores/extPanel.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useAuthStore } from '../../stores/auth.js'
import { setLocale } from '../../i18n/index.js'
import type { Bookmark } from '../../types.js'

function makeBm(over: Partial<Bookmark> = {}): Bookmark {
  return {
    id: 'bm-1',
    title: '示例文章',
    url: 'https://example.com/post',
    icon: '',
    username: '',
    password: '',
    notes: '<p>本地笔记<strong>重点</strong></p>',
    categoryId: 'c1',
    parentId: null,
    order: 0,
    useCount: 0,
    attributes: {},
    isExpanded: false,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    ...over,
  } as Bookmark
}

beforeEach(() => {
  vi.resetAllMocks()
  setLocale('zh-CN')
  useAuthStore().user = { id: 'u1' } as never
  useUIStore().curSpace = 'main'
  useUIStore().shareMode = null
  const ds = useDataStore()
  ds.bookmarks = [makeBm()]
  const ext = useExtPanelStore()
  ext.active = true
  ext.readerBookmarkId = 'bm-1'
})

describe('ExtReaderDialog 侧栏阅读视图', () => {
  it('展示书签标题、纯文本笔记与安全原网页链接', () => {
    const showModal = vi.fn()
    HTMLDialogElement.prototype.showModal = showModal
    const w = mount(ExtReaderDialog)
    expect(showModal).toHaveBeenCalledTimes(1)
    expect(w.find('#ext-reader-title').text()).toBe('示例文章')
    expect(w.text()).toContain('本地笔记 重点')
    const link = w.find('a.btn')
    expect(link.attributes('href')).toBe('https://example.com/post')
    expect(link.attributes('rel')).toBe('noopener noreferrer')
    w.unmount()
  })

  it('带账号凭据或非 http(s) 的网址被屏蔽：隐藏外链并禁用获取正文按钮', () => {
    useDataStore().bookmarks = [makeBm({ url: 'https://user:pass@example.com/secret' })]
    const w = mount(ExtReaderDialog)
    expect(w.find('a.btn').exists()).toBe(false)
    expect((w.find('button.btn-outline').element as HTMLButtonElement).disabled).toBe(true)
    w.unmount()
  })

  it('点击获取正文调用 fetchPageContentViaJina，成功后展示简介与正文并隐藏按钮', async () => {
    jinaMock.fetch.mockResolvedValueOnce({
      success: true,
      url: 'https://example.com/post',
      description: '一句话摘要',
      markdown: '# 正文标题\n\n内容段落',
    })
    const w = mount(ExtReaderDialog)
    await w.find('button.btn-outline').trigger('click')
    await flushPromises()
    expect(jinaMock.fetch).toHaveBeenCalledWith(
      'https://example.com/post',
      expect.objectContaining({ signal: expect.any(AbortSignal), maxChars: 24000 }),
    )
    expect(w.text()).toContain('一句话摘要')
    expect(w.find('pre').text()).toContain('# 正文标题')
    expect(w.find('button.btn-outline').exists()).toBe(false)
    w.unmount()
  })

  it('Jina 返回失败或抛异常时展示可读错误并允许重试', async () => {
    jinaMock.fetch.mockResolvedValueOnce({
      success: false,
      url: 'https://example.com/post',
      error: '抓取服务超时',
    })
    const w = mount(ExtReaderDialog)
    await w.find('button.btn-outline').trigger('click')
    await flushPromises()
    expect(w.find('[role="status"]').text()).toBe('抓取服务超时')
    expect((w.find('button.btn-outline').element as HTMLButtonElement).disabled).toBe(false)

    jinaMock.fetch.mockRejectedValueOnce(new Error('network boom'))
    await w.find('button.btn-outline').trigger('click')
    await flushPromises()
    expect(w.find('[role="status"]').text()).toBe('无法获取正文，请在新标签打开。')
    w.unmount()
  })

  it('请求进行中卸载、切换空间或点击取消均会终止请求并清空状态', async () => {
    let capturedSignal: AbortSignal | undefined
    jinaMock.fetch.mockImplementationOnce((_url: string, opts: { signal: AbortSignal }) => {
      capturedSignal = opts.signal
      return new Promise(() => {})
    })
    const w = mount(ExtReaderDialog)
    await w.find('button.btn-outline').trigger('click')
    expect(capturedSignal?.aborted).toBe(false)

    useUIStore().curSpace = 'vault'
    await flushPromises()
    expect(capturedSignal?.aborted).toBe(true)
    expect(useExtPanelStore().readerBookmarkId).toBeNull()
    w.unmount()

    useUIStore().curSpace = 'main'
    useExtPanelStore().readerBookmarkId = 'bm-1'
    const w2 = mount(ExtReaderDialog)
    await w2.find('button.btn-ghost').trigger('click')
    expect(useExtPanelStore().readerBookmarkId).toBeNull()
    w2.unmount()
  })
})
