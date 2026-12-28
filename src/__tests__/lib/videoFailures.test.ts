/**
 * 视频解析失败路径：读不到要如实说、处理失败不发给 AI（不扣次）、关键帧要真的发出去。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { extractBookmarksFromVideo } from '../../lib/ai/videoHarvest.js'
import * as serverModule from '../../lib/ai/videoExtract.js'
import * as jinaModule from '../../lib/ai/jinaReader.js'
import * as audioModule from '../../lib/ai/audioCompress.js'
import * as uploadModule from '../../lib/ai/deepMediaUpload.js'
import { decomposeVideoForAi } from '../../lib/ai/videoDecompose.js'
import { prepareUnifiedMedia } from '../../lib/ai/unifiedMedia.js'
import { pickImageUrls } from '../../lib/ai/imageParts.js'
import { processFileForAi, type AttachedMediaFile } from '../../lib/ai/attachmentHelper.js'
import { createQuickBranches } from '../../composables/domain/aiChatSubmit/quickBranches.js'
import type { SubmitRun } from '../../composables/domain/aiChatSubmit/types.js'
import type { ChatTurn } from '../../lib/ai/chatSessions.js'

const { readViaJina } = createRequire(import.meta.url)('../../../cloudbase/functions/extract-video/jina-fallback.js')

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
    vi.spyOn(jinaModule, 'fetchPageContentViaJina').mockResolvedValue({ success: false, url: '', error: 'x' })

    const res = await extractBookmarksFromVideo('https://www.bilibili.com/video/BV1xQ4y1g73K/')

    expect(res.failed).toBe(true)
    expect(res.bookmarks).toEqual([])
    expect(res.summary).toContain('解析失败')
  })

  it('用户文字里自带的其他链接照常列出，同时说明视频没读到', async () => {
    vi.spyOn(serverModule, 'fetchVideoExtractServer').mockResolvedValue(null)
    vi.spyOn(jinaModule, 'fetchPageContentViaJina').mockResolvedValue({ success: false, url: '', error: 'x' })

    const res = await extractBookmarksFromVideo('https://b23.tv/abc 还有 https://excalidraw.com')

    expect(res.failed).toBe(true)
    expect(res.bookmarks.every((b) => !b.url.includes('b23.tv'))).toBe(true)
    expect(res.bookmarks.some((b) => b.url.includes('excalidraw.com'))).toBe(true)
  })
})

describe('云函数网页读取兜底', () => {
  it('超时 / 网络异常时返回原因并打日志', async () => {
    const log = vi.fn()
    const res = await readViaJina('https://a.example/v', {
      fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }) },
      log,
    })
    expect(res).toEqual({ ok: false, error: '页面读取超时或网络异常' })
    expect(log.mock.calls[0][1]).toContain('ECONNRESET')
  })

  it('非 2xx 与空正文都算失败', async () => {
    const log = vi.fn()
    const status = await readViaJina('https://a.example/v', { fetchImpl: async () => new Response('', { status: 429 }), log })
    const empty = await readViaJina('https://a.example/v', { fetchImpl: async () => new Response('  '), log })
    expect(status.error).toContain('429')
    expect(empty.ok).toBe(false)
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
    vi.spyOn(jinaModule, 'fetchPageContentViaJina').mockResolvedValue({ success: false, url: '', error: 'x' })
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
