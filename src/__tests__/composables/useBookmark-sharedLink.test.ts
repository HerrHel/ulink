import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const meta = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('../../lib/ai/smartIntake.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  fetchUrlMetadataAsync: meta.fetch,
}))

import { autoFetchFromUrl, bmForm, closeBmModal, openBmModal, saveBm } from '../../composables/domain/useBookmark.js'
import { useDataStore } from '../../stores/data.js'
import { useAuthStore } from '../../stores/auth.js'
import { getSmartPrefill } from '../../lib/ai/smartPrefill.js'

const login = () => { useAuthStore().user = { id: 'u1', email: 'a@test.dev' } as never }

async function paste(text: string) {
  bmForm.url = text
  autoFetchFromUrl()
  await vi.waitFor(() => { if (meta.fetch.mock.calls.length === 0 || bmForm.isAiFetching) throw new Error('预填未完成') }, { timeout: 5000 })
}

describe('粘贴网址 / 分享文字时的标题', () => {
  beforeEach(async () => {
    meta.fetch.mockReset().mockResolvedValue({ success: false })
    await openBmModal()
    login()
  })
  afterEach(() => closeBmModal())

  it('访客：不发读网页请求，马上提示自己写标题', async () => {
    useAuthStore().user = null
    bmForm.url = 'https://www.zhihu.com/question/1'
    autoFetchFromUrl()
    await vi.waitFor(() => expect(bmForm.titleUnknown).toBe(true), { timeout: 5000 })
    expect(bmForm.title).toBe('')
    expect(bmForm.isAiFetching).toBe(false)
    expect(meta.fetch).not.toHaveBeenCalled()
  })

  it('访客：猜不出备注时用扩展读到的网页简介，换了网址就不再用', async () => {
    useAuthStore().user = null
    bmForm.url = 'https://www.sxhm.com/guide.html'
    bmForm._pageNotes = { url: bmForm.url, text: '开放时间与参观路线' }
    autoFetchFromUrl()
    await vi.waitFor(() => expect(bmForm.notes).toBe('开放时间与参观路线'), { timeout: 5000 })
    bmForm.url = 'https://www.example.com/other'
    autoFetchFromUrl()
    await vi.waitFor(() => expect(bmForm.notes).toBe(''), { timeout: 5000 })
  })

  it('分享文字：网址框只留网址，标题用文字里的，网页标题不覆盖它', async () => {
    meta.fetch.mockResolvedValue({ success: true, title: '哔哩哔哩首页', notes: '', ai: 'none' })
    await paste('【做饭三分钟-哔哩哔哩】 https://b23.tv/AbC123')
    expect(bmForm.url).toBe('https://b23.tv/AbC123')
    expect(bmForm.title).toBe('做饭三分钟')
    expect(bmForm.titleUnknown).toBe(false)
  })

  it('读不到标题的内容页：标题留空并请用户自己写，不填平台通用名', async () => {
    await paste('https://www.bilibili.com/video/BV1a')
    expect(bmForm.title).toBe('')
    expect(bmForm.titleUnknown).toBe(true)
  })

  it('能读到网页标题时照常填入', async () => {
    meta.fetch.mockResolvedValue({ success: true, title: '真实视频标题', notes: '', ai: 'none' })
    await paste('https://www.bilibili.com/video/BV1a')
    expect(bmForm.title).toBe('真实视频标题')
  })

  it('换成另一个网址后，分享文字的标题不残留', async () => {
    await paste('【做饭三分钟】 https://b23.tv/AbC123')
    meta.fetch.mockClear()
    await paste('https://github.com')
    expect(bmForm.title).toMatch(/^github$/i)
  })

  it('粘贴后马上保存：存下的是干净网址和标题', async () => {
    bmForm.url = '【做饭三分钟】 https://b23.tv/AbC123'
    autoFetchFromUrl()
    await saveBm()
    const bm = useDataStore().bookmarks.find((b) => b.url === 'https://b23.tv/AbC123')
    expect(bm?.title).toBe('做饭三分钟')
  })

  it('平台首页不算内容页', () => {
    expect(getSmartPrefill('https://www.bilibili.com/').genericTitle).toBe(false)
    expect(getSmartPrefill('https://www.zhihu.com/question/1').genericTitle).toBe(true)
  })
})
