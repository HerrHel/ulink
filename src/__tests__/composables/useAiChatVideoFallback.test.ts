/**
 * useAiChatVideoFallback.test.ts — 整段直传视频被模型接口拒收时改为端侧拆解重发。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const mockState = vi.hoisted(() => {
  const state = {
    aiAttachedCards: [] as Array<{ type: 'bm' | 'group'; id: string }>,
    aiAttachedFiles: [] as unknown[],
    clearAiAttachedFiles: vi.fn(),
    clearAiAttachedCards: vi.fn(() => {
      state.aiAttachedCards.length = 0
    }),
    curCat: 'all',
    focusedGroupId: null as string | null,
    batchMode: false,
    batchSelected: [] as string[],
    bookmarks: [] as unknown[],
    siblingGroups: [] as unknown[],
    categories: [{ id: 'c1', name: '开发工具', icon: '', color: '', order: 0 }],
    customAttributes: [{ id: 'a1', name: '开源', type: 'boolean' }],
    groupMap: {} as Record<string, any>,
    bookmarkMap: {} as Record<string, any>,
  }
  return state
})

vi.mock('../../stores/ui.js', () => ({ useUIStore: () => mockState }))
vi.mock('../../stores/data.js', () => ({ useDataStore: () => mockState }))
vi.mock('../../stores/app.js', () => ({ saveAppData: vi.fn() }))

vi.mock('../../lib/toast.js', () => ({
  toast: vi.fn(),
  toastWithUndo: vi.fn(),
  showConfirm: vi.fn(async () => true),
}))

vi.mock('../../lib/ai/cloudAiClient.js', () => ({
  searchWebsitesByIntent: vi.fn(async () => []),
  findSimilarWebsites: vi.fn(async () => []),
  extractBookmarksFromVideo: vi.fn(async () => ({ bookmarks: [], videoTitle: '' })),
}))

vi.mock('../../lib/ai/llmClient.js', () => ({
  askLlmStream: vi.fn(async () => ({
    reply: '回答',
    reasoning: '',
    cleanText: '回答',
    candidates: [],
    rawText: '回答',
    model: 'test-model',
    toolCalls: undefined,
  })),
  getLlmConfig: vi.fn(() => ({ enabled: true, model: 'test-model', apiKey: '', baseUrl: '' })),
  sanitizeToolResult: (s: string) => s,
}))

vi.mock('../../lib/ai/siteCommander.js', () => ({
  dispatchSiteCommand: vi.fn(async () => ({ handled: false, reply: '' })),
  mergeDuplicateBookmarks: vi.fn(),
  applyInboxZeroClustering: vi.fn(),
  createTopicWorkspace: vi.fn(),
  healDeadlink: vi.fn(),
}))

vi.mock('../../lib/ai/unifiedMedia.js', () => ({
  prepareUnifiedMedia: vi.fn(async (_f: unknown, _t: string, _u: string, o?: { forceDecompose?: boolean }) =>
    o?.forceDecompose
      ? { images: [], mediaParts: [{ type: 'input_audio' }], extraPrompt: '拆解说明', directVideo: false }
      : { images: [], mediaParts: [{ type: 'video_url' }], extraPrompt: '', directVideo: true }),
}))

import { useAiChat } from '../../composables/domain/useAiChat.js'
import { askLlmStream } from '../../lib/ai/llmClient.js'
import { prepareUnifiedMedia } from '../../lib/ai/unifiedMedia.js'
import { K_AI_SESSIONS, K_AI_CUR_SESSION } from '../../lib/ai/chatSessions.js'

const streamMock = vi.mocked(askLlmStream)
const rejected = (upstream: number) =>
  Object.assign(new Error('失败'), { status: 502, code: `AI 服务请求失败 (${upstream})` })

async function submitVideo() {
  mockState.aiAttachedFiles = [{ id: 'f1', name: 'a.mp4', type: 'video', size: 1, mimeType: 'video/mp4' }]
  const ai = useAiChat()
  ai.aiQuery.value = '有哪些网站'
  await ai.handleAiSubmit()
  return ai
}

describe('useAiChat — 整段直传视频被拒后降级', () => {
  beforeEach(() => {
    streamMock.mockClear()
    vi.mocked(prepareUnifiedMedia).mockClear()
    localStorage.removeItem(K_AI_SESSIONS)
    localStorage.removeItem(K_AI_CUR_SESSION)
  })

  it('上游 400：拆解后用同一 turnId 重发，回答照常显示', async () => {
    streamMock.mockRejectedValueOnce(rejected(400))
    const ai = await submitVideo()
    expect(streamMock).toHaveBeenCalledTimes(2)
    const [first, second] = streamMock.mock.calls
    expect(second[0]).toContain('拆解说明')
    expect(second[1].mediaParts).toEqual([{ type: 'input_audio' }])
    expect(second[1].turnId).toBe(first[1].turnId)
    expect(ai.chatTurns.value[ai.chatTurns.value.length - 1]?.content).toBe('回答')
    expect(ai.chatTurns.value.find((c) => c.role === 'user')?.promptContent).toContain('拆解说明')
  })

  it('拆解期间停止并开始新一轮：收到中止信号，不改新一轮的提示，也不重发', async () => {
    streamMock.mockRejectedValueOnce(rejected(400))
    let finish!: () => void
    vi.mocked(prepareUnifiedMedia)
      .mockResolvedValueOnce({ images: [], mediaParts: [], extraPrompt: '', directVideo: true })
      .mockImplementationOnce(() => new Promise((r) => { finish = () => r({ images: [], mediaParts: [], extraPrompt: '' }) }))
    mockState.aiAttachedFiles = [{ id: 'f1', name: 'a.mp4', type: 'video', size: 1, mimeType: 'video/mp4' }]
    const ai = useAiChat()
    ai.aiQuery.value = '有哪些网站'
    const old = ai.handleAiSubmit()
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    const opts = vi.mocked(prepareUnifiedMedia).mock.calls[1][3]!
    expect(opts.uploadedAudio).toBe(vi.mocked(prepareUnifiedMedia).mock.calls[0][3]!.uploadedAudio)

    ai.handleStopGenerating()
    expect(opts.signal!.aborted).toBe(true)
    ai.loadingTextKey.value = 'ai.extracting'
    finish()
    await old
    expect(ai.loadingTextKey.value).toBe('ai.extracting')
    expect(streamMock).toHaveBeenCalledTimes(1)
  })

  describe('已拆成音轨和画面的长视频', () => {
    const long = () => vi.mocked(prepareUnifiedMedia).mockResolvedValueOnce({
      images: ['https://x.tcb.qcloud.la/f1.webp'], mediaParts: [{ type: 'input_audio', input_audio: { url: 'https://x.tcb.qcloud.la/a.mp3', format: 'mp3' } }],
      extraPrompt: '拆解说明', directVideo: false,
    })

    it.each([400, 500])('上游 %i：同一 turnId、同样内容自动重发一次，不重新拆解', async (status) => {
      long()
      streamMock.mockRejectedValueOnce(rejected(status))
      const ai = await submitVideo()
      expect(streamMock).toHaveBeenCalledTimes(2)
      const [first, second] = streamMock.mock.calls
      expect(second[1].turnId).toBe(first[1].turnId)
      expect(second[0]).toBe(first[0])
      expect(second[1].images).toEqual(first[1].images)
      expect(second[1].mediaParts).toEqual(first[1].mediaParts)
      expect(prepareUnifiedMedia).toHaveBeenCalledTimes(1)
      const last = ai.chatTurns.value[ai.chatTurns.value.length - 1]
      expect(last?.content).toBe('回答')
      expect(last?._progressText).toBeUndefined()
    })

    it('重发仍失败就如实报错，不再继续', async () => {
      long()
      streamMock.mockRejectedValueOnce(rejected(500)).mockRejectedValueOnce(rejected(500))
      await submitVideo()
      expect(streamMock).toHaveBeenCalledTimes(2)
    })

    it.each([
      [502, 'AI 服务请求失败 (429)'],
      [429, 'quota_exceeded'],
      [504, 'AI 服务响应超时，请稍后重试'],
    ])('重发无用的错误（%i %s）不重发', async (status, code) => {
      long()
      streamMock.mockRejectedValueOnce(Object.assign(new Error('失败'), { status, code }))
      await submitVideo()
      expect(streamMock).toHaveBeenCalledTimes(1)
    })

    it('等待重发时点停止，不再发出', async () => {
      long()
      streamMock.mockRejectedValueOnce(rejected(500))
      mockState.aiAttachedFiles = [{ id: 'f1', name: 'a.mp4', type: 'video', size: 1, mimeType: 'video/mp4' }]
      const ai = useAiChat()
      ai.aiQuery.value = '有哪些网站'
      const done = ai.handleAiSubmit()
      await vi.waitFor(() => expect(ai.chatTurns.value[ai.chatTurns.value.length - 1]?._progressText).toBeTruthy())
      ai.handleStopGenerating()
      await done
      expect(streamMock).toHaveBeenCalledTimes(1)
    })
  })

  it('其他错误不重发', async () => {
    streamMock.mockRejectedValueOnce(rejected(500))
    await submitVideo()
    expect(streamMock).toHaveBeenCalledTimes(1)
    expect(prepareUnifiedMedia).toHaveBeenCalledTimes(1)
  })
})
