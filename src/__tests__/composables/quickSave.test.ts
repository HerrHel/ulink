import { beforeEach, describe, expect, it, vi } from 'vitest'

const assist = vi.hoisted(() => ({ getSmartPrefill: vi.fn(), fetchUrlMetadataAsync: vi.fn() }))
vi.mock('../../lib/ai/bookmarkAssist.js', () => assist)
vi.mock('../../stores/app.js', () => ({ saveAppData: vi.fn(), debouncedSaveAppData: vi.fn() }))
vi.mock('../../lib/dataReady.js', async (orig) => ({ ...(await orig<object>()), isDataHydrated: vi.fn(() => true) }))
vi.mock('../../lib/ai/aiEnabled.js', async (orig) => ({ ...(await orig<object>()), isAiEnabled: () => true }))

import * as bookmarkModule from '../../composables/domain/useBookmark.js'
import { quickSaveUrl } from '../../composables/domain/quickSave.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useAuthStore } from '../../stores/auth.js'
import { useToastStore } from '../../stores/toast.js'
import { isDataHydrated } from '../../lib/dataReady.js'
import { saveAppData } from '../../stores/app.js'
import { CAT_UNCATEGORIZED } from '../../config/constants.js'

const login = () => { useAuthStore().user = { id: 'u1', email: 'a@example.test' } as never }
const saved = (id: string) => useDataStore().bookmarkMap[id]

describe('quickSaveUrl', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(isDataHydrated).mockReturnValue(true)
    assist.getSmartPrefill.mockReturnValue({ title: '', notes: '', suggestedAttrIds: [], confidence: 'fallback' })
    assist.fetchUrlMetadataAsync.mockResolvedValue({ success: false })
    useUIStore().smartFillEnabled = true
  })

  it('认得的网站用现成名字，存为未分类的顶级书签并落盘；访客不请求网页', async () => {
    assist.getSmartPrefill.mockReturnValue({ title: '哔哩哔哩', notes: 'x', suggestedAttrIds: [], confidence: 'high' })
    const r = await quickSaveUrl('bilibili.com')
    expect(r.status).toBe('saved')
    expect(saved((r as { id: string }).id)).toMatchObject({
      title: '哔哩哔哩', url: 'https://bilibili.com', categoryId: CAT_UNCATEGORIZED, parentId: null,
    })
    expect(saveAppData).toHaveBeenCalled()
    expect(assist.fetchUrlMetadataAsync).not.toHaveBeenCalled()
  })

  it('没写进本机返回 unsaved，不当成已存好；书签仍在列表里', async () => {
    vi.mocked(saveAppData).mockResolvedValueOnce(false)
    const r = await quickSaveUrl('https://fail.example.com')
    expect(r.status).toBe('unsaved')
    expect(saved((r as { id: string }).id).url).toBe('https://fail.example.com')
    expect(useToastStore().undoToast?.actionLabel).toBe('重试')
  })

  it('认不出标题、只认得平台、预填分包加载失败时都用域名', async () => {
    const title = async (u: string) => saved((await quickSaveUrl(u) as { id: string }).id).title
    expect(await title('https://www.foo.example.com/a')).toBe('foo.example.com')
    assist.getSmartPrefill.mockReturnValue({ title: 'Bilibili 视频', genericTitle: true })
    expect(await title('https://www.bilibili.com/video/BV1')).toBe('bilibili.com')
    assist.getSmartPrefill.mockImplementation(() => { throw new Error('x') })
    expect(await title('https://bar.example.com')).toBe('bar.example.com')
  })

  it('分享文字取出网址和标题，登录后也不再去读网页标题', async () => {
    login()
    const r = await quickSaveUrl('【三分钟学会做饭-哔哩哔哩】 https://b23.tv/AbC123')
    expect(saved((r as { id: string }).id)).toMatchObject({ title: '三分钟学会做饭', url: 'https://b23.tv/AbC123' })
    expect(assist.fetchUrlMetadataAsync).not.toHaveBeenCalled()
  })

  it('登录用户存下后不扣 AI 次数地补上网页标题；用户已改名则不覆盖', async () => {
    login()
    assist.fetchUrlMetadataAsync.mockResolvedValue({ success: true, title: '网页标题' })
    const a = await quickSaveUrl('one.example.com') as { id: string }
    await vi.waitFor(() => expect(saved(a.id).title).toBe('网页标题'))
    expect(assist.fetchUrlMetadataAsync.mock.calls[0][3]).toEqual({ noAi: true })

    let done = (_: unknown) => {}
    assist.fetchUrlMetadataAsync.mockReturnValue(new Promise((r) => { done = r }))
    const b = await quickSaveUrl('two.example.com') as { id: string }
    useDataStore().updateBookmark(b.id, { title: '我起的名' })
    done({ success: true, title: '网页标题' })
    await new Promise((r) => setTimeout(r, 0))
    expect(saved(b.id).title).toBe('我起的名')
  })

  it('弱网：站点知识表迟迟没到，先用域名存下，到了再补名字；期间改过名则不动', async () => {
    let arrive = (_: unknown) => {}
    const spy = vi.spyOn(bookmarkModule, 'loadBookmarkAssist')
    vi.useFakeTimers()
    try {
      for (const renamed of [false, true]) {
        const gate = new Promise((r) => { arrive = r })
        spy.mockReturnValue(gate as never)
        const p = quickSaveUrl(renamed ? 'slow2.example.com' : 'slow1.example.com')
        await vi.advanceTimersByTimeAsync(1300)
        const { id } = await p as { id: string }
        expect(saved(id).title).toMatch(/^slow\d\.example\.com$/)
        if (renamed) useDataStore().updateBookmark(id, { title: '我起的名' })
        arrive({ ...assist, getSmartPrefill: () => ({ title: '站点名' }) })
        await vi.advanceTimersByTimeAsync(0)
        expect(saved(id).title).toBe(renamed ? '我起的名' : '站点名')
      }
    } finally {
      vi.useRealTimers()
      spy.mockRestore()
    }
  })

  it('内网地址不发去读网页；关掉智能填充时不预填也不读', async () => {
    login()
    expect((await quickSaveUrl('http://192.168.1.1/')).status).toBe('saved')
    useUIStore().smartFillEnabled = false
    expect((await quickSaveUrl('three.example.com')).status).toBe('saved')
    expect(assist.fetchUrlMetadataAsync).not.toHaveBeenCalled()
  })

  it('不是网址、危险协议、已存过、数据没读完都不写入', async () => {
    for (const bad of ['你好', '4399', 'hello world.com', 'javascript:alert(1)', 'https://']) {
      expect(await quickSaveUrl(bad), bad).toEqual({ status: 'invalid' })
    }
    await quickSaveUrl('dup.example.com')
    const n = useDataStore().bookmarks.length
    expect(await quickSaveUrl('https://dup.example.com')).toEqual({ status: 'duplicate', id: expect.any(String), title: 'dup.example.com', where: '未分类 · 刚刚' })
    vi.mocked(isDataHydrated).mockReturnValue(false)
    expect(await quickSaveUrl('late.example.com')).toEqual({ status: 'failed' })
    expect(useDataStore().bookmarks).toHaveLength(n)
  })

  it('正在看某个分类时存进该分类；可撤销', async () => {
    const ds = useDataStore()
    ds.categories = [{ id: 'c1', name: '工具', icon: '', color: '', order: 0 }] as never
    useUIStore().curCat = 'c1'
    const spy = vi.spyOn(useToastStore(), 'showWithUndo')
    const r = await quickSaveUrl('undo.example.com') as { id: string }
    expect(saved(r.id).categoryId).toBe('c1')
    ;(spy.mock.calls[0][1] as () => void)()
    expect(ds.bookmarkMap[r.id]?.deletedAt ?? 'gone').toBeTruthy()
  })
})
