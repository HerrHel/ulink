/**
 * 侧边栏读视频页兜底：服务端读不到时用扩展推来的当前标签页标题与简介。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openTabVideo, videoKey } from '../../lib/ai/openTabVideo.js'
import { extractBookmarksFromVideo } from '../../lib/ai/videoHarvest.js'
import * as serverModule from '../../lib/ai/videoExtract.js'
import * as readerModule from '../../lib/ai/pageReader.js'
import { useExtPanelStore } from '../../stores/extPanel.js'

const LINK = 'https://www.bilibili.com/video/BV1xQ4y1g73K/'

function openPage(url: string, title = '五个网站_哔哩哔哩', description = '视频简介, 相关视频：别人的视频') {
  const store = useExtPanelStore()
  store.active = true
  store.tab = { url, title, description, selection: '', icon: '' }
}

afterEach(() => vi.restoreAllMocks())

describe('videoKey', () => {
  it('同一视频忽略来源参数，分 P 与不同视频区分开', () => {
    expect(videoKey(LINK + '?spm_id_from=333&vd_source=abc')).toBe(videoKey(LINK))
    expect(videoKey(LINK + '?p=2')).not.toBe(videoKey(LINK))
    expect(videoKey('https://youtu.be/fDdeeMCMJ1c')).toBe(videoKey('https://www.youtube.com/watch?v=fDdeeMCMJ1c&t=30s'))
    expect(videoKey('https://www.youtube.com/watch?v=other')).not.toBe(videoKey('https://youtu.be/fDdeeMCMJ1c'))
  })
})

describe('openTabVideo', () => {
  it('当前页就是这个视频时给出标题和简介，去掉推荐视频列表', () => {
    openPage(LINK + '?vd_source=abc')
    expect(openTabVideo(LINK)).toMatchObject({ title: '五个网站_哔哩哔哩', description: '视频简介' })
  })

  it('不在侧边栏、或开着别的页面时不用', () => {
    openPage('https://www.bilibili.com/video/BV1GJ411x7h7/')
    expect(openTabVideo(LINK)).toBeNull()
    openPage(LINK)
    useExtPanelStore().active = false
    expect(openTabVideo(LINK)).toBeNull()
  })
})

describe('解析视频链接', () => {
  it('服务端读不到时用打开的页面，并说明来源，不再让服务器读网页', async () => {
    openPage(LINK)
    vi.spyOn(serverModule, 'fetchVideoExtractServer').mockResolvedValue(null)
    vi.spyOn(serverModule, 'generateVideoSummary').mockResolvedValue('速览')
    const reader = vi.spyOn(readerModule, 'fetchPageContent')

    const res = await extractBookmarksFromVideo(LINK)

    expect(res.failed).toBeUndefined()
    expect(res.videoTitle).toBe('五个网站_哔哩哔哩')
    expect(res.summary).toContain('当前打开的视频页面《五个网站_哔哩哔哩》')
    expect(reader).not.toHaveBeenCalled()
  })

  it('侧边栏里开着别的页面且读不到时，提示怎么让扩展读到', async () => {
    openPage('https://example.com/')
    vi.spyOn(serverModule, 'fetchVideoExtractServer').mockResolvedValue(null)
    vi.spyOn(readerModule, 'fetchPageContent').mockResolvedValue({ success: false, url: '', error: 'x' })

    const res = await extractBookmarksFromVideo(LINK)

    expect(res.failed).toBe(true)
    expect(res.summary).toContain('Ctrl+Shift+S')
  })
})
