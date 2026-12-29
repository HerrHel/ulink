/**
 * 视频解析失败路径：读不到要如实说、处理失败不发给 AI（不扣次）、关键帧要真的发出去。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { extractBookmarksFromVideo } from '../../lib/ai/videoHarvest.js'
import * as serverModule from '../../lib/ai/videoExtract.js'
import * as readerModule from '../../lib/ai/pageReader.js'
import * as audioModule from '../../lib/ai/audioCompress.js'
import * as uploadModule from '../../lib/ai/deepMediaUpload.js'
import { decomposeVideoForAi } from '../../lib/ai/videoDecompose.js'
import { prepareUnifiedMedia } from '../../lib/ai/unifiedMedia.js'
import { pickImageUrls } from '../../lib/ai/imageParts.js'
import { processFileForAi, type AttachedMediaFile } from '../../lib/ai/attachmentHelper.js'
import { createQuickBranches } from '../../composables/domain/aiChatSubmit/quickBranches.js'
import type { SubmitRun } from '../../composables/domain/aiChatSubmit/types.js'
import type { ChatTurn } from '../../lib/ai/chatSessions.js'

const { readPageText } = createRequire(import.meta.url)('../../../cloudbase/functions/extract-video/reader-fallback.js')
const { PageError } = createRequire(import.meta.url)('../../../cloudbase/functions/extract-video/page-fetch.js')

const upload = () =>
  vi.spyOn(uploadModule, 'uploadDeepMediaFile').mockImplementation(async (file) => ({
    url: `https://mock.example/deep-media/${file.name}`,
    path: file.name,
    kind: 'video',
    title: file.name,
  }))

afterEach(() => vi.restoreAllMocks())

describe('链接解析失败', () => {
  it('服务端与网页读取都失败时说解析失败，不拿链接自身或首页当结果', async () => {
    vi.spyOn(serverModule, 'fetchVideoExtractServer').mockResolvedValue(null)
    vi.spyOn(readerModule, 'fetchPageContent').mockResolvedValue({ success: false, url: '', error: 'x' })

    const res = await extractBookmarksFromVideo('https://www.bilibili.com/video/BV1xQ4y1g73K/')

    expect(res.failed).toBe(true)
    expect(res.bookmarks).toEqual([])
    expect(res.summary).toContain('解析失败')
  })

  it('用户文字里自带的其他链接照常列出，同时说明视频没读到', async () => {
    vi.spyOn(serverModule, 'fetchVideoExtractServer').mockResolvedValue(null)
    vi.spyOn(readerModule, 'fetchPageContent').mockResolvedValue({ success: false, url: '', error: 'x' })

    const res = await extractBookmarksFromVideo('https://b23.tv/abc 还有 https://excalidraw.com')

    expect(res.failed).toBe(true)
    expect(res.bookmarks.every((b) => !b.url.includes('b23.tv'))).toBe(true)
    expect(res.bookmarks.some((b) => b.url.includes('excalidraw.com'))).toBe(true)
  })
})

describe('云函数网页读取兜底', () => {
  it('超时 / 网络异常时返回原因并打日志', async () => {
    const log = vi.fn()
    const res = await readPageText('https://a.example/v', {
      fetchImpl: async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) },
      log,
    })
    expect(res).toEqual({ ok: false, error: '页面读取超时或网络异常' })
    expect(log.mock.calls[0][1]).toContain('ECONNRESET')
  })

  it('目标站拒绝与空正文都算失败', async () => {
    const log = vi.fn()
    const status = await readPageText('https://a.example/v', {
      fetchImpl: async () => { throw new PageError('页面读取失败 (HTTP 429)', 429) },
      log,
    })
    const empty = await readPageText('https://a.example/v', {
      fetchImpl: async (url: string) => ({ url, type: 'text/html', body: Buffer.from('  ') }),
      log,
    })
    expect(status.error).toContain('429')
    expect(empty.ok).toBe(false)
  })

  it('直接抓到视频网页时给出标题和描述', async () => {
    const html = '<html><head><title>五个网站</title><meta name="description" content="视频简介"></head><body>正文</body></html>'
    const res = await readPageText('https://a.example/v', {
      fetchImpl: async (url: string) => ({ url, type: 'text/html; charset=utf-8', body: Buffer.from(html) }),
    })
    expect(res.text).toMatch(/^Title: 五个网站$/m)
    expect(res.text).toMatch(/^Description: 视频简介$/m)
  })

  it.each(['page-fetch.js', 'page-text.js'])('%s 与 read-page 保持一致', (name) => {
    const read = (fn: string) => readFileSync(`cloudbase/functions/${fn}/${name}`, 'utf8')
    expect(read('extract-video')).toBe(read('read-page'))
  })
})

describe('上传处理失败不发给 AI', () => {
  it('任一附件处理失败就整体抛错，带文件名、原因和不扣次说明', async () => {
    const file = { id: 'missing', name: 'demo.mp4', type: 'video', mimeType: 'video/mp4' } as AttachedMediaFile
    await expect(prepareUnifiedMedia([file], '有哪些网站', 'u1')).rejects.toThrow(/demo\.mp4.*原始文件不可用.*不扣次数/)
  })

  it('图片没读出来也算失败', async () => {
    const file = { id: 'i', name: 'a.heic', type: 'image', mimeType: 'image/heic' } as AttachedMediaFile
    await expect(prepareUnifiedMedia([file], '看图', 'u1')).rejects.toThrow(/a\.heic/)
  })

  it('音轨上传失败时不发送', async () => {
    vi.spyOn(audioModule, 'extractAndCompressAudioFromVideo').mockResolvedValue({
      file: new File(['a'], 'a.mp3', { type: 'audio/mpeg' }),
      durationSec: 60,
    })
    vi.spyOn(uploadModule, 'uploadDeepMediaFile').mockRejectedValue(new Error('mime type not supported'))
    const attached = await processFileForAi(new File(['v'], 'long.mp4', { type: 'video/mp4' }))
    await expect(prepareUnifiedMedia([{ ...attached, durationSec: 60 }], '总结', 'u1')).rejects.toThrow(/mime type/)
  })

  it('画面和声音都没读出来时抛错', async () => {
    vi.spyOn(audioModule, 'extractAndCompressAudioFromVideo').mockResolvedValue(null)
    upload()
    // jsdom 画不了 canvas，抽帧结果天然为空
    await expect(decomposeVideoForAi(new File(['v'], 'x.mov'), 0, 'u1')).rejects.toThrow('没能从视频里读出')
  })
})

describe('短视频上传', () => {
  it('默认整段直传；降级时拆成音轨和画面', async () => {
    vi.spyOn(audioModule, 'extractAndCompressAudioFromVideo').mockResolvedValue({
      file: new File(['a'], 'a.mp3', { type: 'audio/mpeg' }),
      durationSec: 12,
    })
    upload()
    const attached = await processFileForAi(new File(['v'], 'short.mp4', { type: 'video/mp4' }))
    const files = [{ ...attached, durationSec: 12 }]
    const direct = await prepareUnifiedMedia(files, '有哪些网站', 'u1')
    expect(direct.mediaParts.map((p) => p.type)).toEqual(['video_url'])
    expect(direct.directVideo).toBe(true)
    const fallback = await prepareUnifiedMedia(files, '有哪些网站', 'u1', { forceDecompose: true })
    expect(fallback.mediaParts.map((p) => p.type)).toEqual(['input_audio'])
    expect(fallback.directVideo).toBe(false)
  })
})

describe('降级重做', () => {
  it('同一轮已上传的音频直接沿用；已停止则以中止结束，不当成处理失败', async () => {
    const up = upload()
    const audio = await processFileForAi(new File(['a'], 'b.mp3', { type: 'audio/mpeg' }))
    const uploadedAudio = new Map()
    const first = await prepareUnifiedMedia([audio], '听', 'u1', { uploadedAudio })
    const again = await prepareUnifiedMedia([audio], '听', 'u1', { uploadedAudio, forceDecompose: true })
    expect(up).toHaveBeenCalledOnce()
    expect(again.mediaParts).toEqual(first.mediaParts)

    await expect(prepareUnifiedMedia([audio], '听', 'u1', { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
    expect(up).toHaveBeenCalledOnce()
  })
})

describe('发给模型的图片', () => {
  it('内联图片最多 4 张，关键帧 https 地址保留，合计最多 24 张', () => {
    const inline = Array.from({ length: 6 }, (_, i) => `data:image/jpeg;base64,${i}`)
    const frames = Array.from({ length: 30 }, (_, i) => `https://mock.example/f${i}.webp`)
    const picked = pickImageUrls([...inline, ...frames, 'http://insecure.example/a.png', 'data:text/html,x'])
    expect(picked).toHaveLength(24)
    expect(picked.filter((u) => u.startsWith('data:'))).toHaveLength(4)
    expect(picked[4]).toBe('https://mock.example/f0.webp')
  })
})

describe('解析失败的回复', () => {
  it('只说失败：无卡片、无预判按钮，直接收尾', async () => {
    vi.spyOn(serverModule, 'fetchVideoExtractServer').mockResolvedValue(null)
    vi.spyOn(readerModule, 'fetchPageContent').mockResolvedValue({ success: false, url: '', error: 'x' })
    const branches = createQuickBranches({
      ds: { categories: [], customAttributes: [] },
      ui: {},
      app: {},
      t: (k: string) => k,
      persistIfCurrent: () => {},
    } as unknown as Parameters<typeof createQuickBranches>[0])
    const assistantTurn = { loading: true } as ChatTurn

    const outcome = await branches.runVideoBranch({
      raw: 'https://www.youtube.com/watch?v=fDdeeMCMJ1c',
      assistantTurn,
      controller: new AbortController(),
    } as unknown as SubmitRun)

    expect(outcome).toBe('stop')
    expect(assistantTurn.loading).toBe(false)
    expect(assistantTurn.candidates).toEqual([])
    expect(assistantTurn.content).toContain('解析失败')
    expect(assistantTurn.suggestedReplies).toBeUndefined()
  })
})
