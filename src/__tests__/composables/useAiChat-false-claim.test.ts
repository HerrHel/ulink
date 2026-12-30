/** AI 没调工具就说「已保存」：自动补调用一次，仍没执行就如实提示；提问期间推迟刷新 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../../lib/ai/llmClient.js', () => ({
  askLlmStream: vi.fn(),
  getLlmConfig: vi.fn(() => ({ enabled: true, model: 'test-model', apiKey: '', baseUrl: '' })),
  sanitizeToolResult: (s: string) => s,
}))

import { useAiChat } from '../../composables/domain/useAiChat.js'
import { askLlmStream } from '../../lib/ai/llmClient.js'
import { useDataStore } from '../../stores/data.js'
import { isReloadHeld } from '../../lib/chunkLoadRecovery.js'
import { classifyTurnRequest } from '../../../cloudbase/_shared/turn-billing'
import { t } from '../../i18n/index.js'

const stream = vi.mocked(askLlmStream)
const CLAIM = '5 个网站都已存入「工具」分类'
const NOTICE = t('ai.writeNotApplied')
const add = (id: string, url: string) => ({ id, name: 'manage_bookmarks', arguments: { action: 'add', url, title: id } })
const res = (reply: string, toolCalls?: unknown[]) => ({
  reply, reasoning: '', cleanText: reply, candidates: [], rawText: reply, model: 'test-model', toolCalls: toolCalls as never,
})

async function ask(text: string) {
  const ai = useAiChat()
  ai.aiQuery.value = text
  await ai.handleAiSubmit()
  return ai.chatTurns.value.slice(-1)[0]
}

describe('AI 假称已保存', () => {
  beforeEach(() => {
    localStorage.clear()
    stream.mockReset()
  })

  it('补调用后真的存进去：同一次提问、按续轮计次，最终回复不带提示', async () => {
    stream
      .mockResolvedValueOnce(res(CLAIM))
      .mockResolvedValueOnce(res('', [add('a', 'https://a-tool.com'), add('b', 'https://b-tool.com')]))
      .mockResolvedValueOnce(res('2 个网站都已存入'))
    const turn = await ask('把这些网站存进我的书签')

    expect(useDataStore().bookmarks.map((b) => b.url)).toEqual(expect.arrayContaining(['https://a-tool.com', 'https://b-tool.com']))
    expect(turn.content).toBe('2 个网站都已存入')
    expect(turn.toolCalls?.map((c) => c.id)).toEqual(['a', 'b'])

    const [first, retry] = stream.mock.calls.map((c) => c[1])
    expect(retry.turnId).toBe(first.turnId)
    expect(retry.enableTools).toBe(true)
    // 服务端按最后一条消息归类：必须是续轮，否则会多扣一次
    expect(classifyTurnRequest({ messages: retry.history }).kind).toBe('followup')
    expect(JSON.stringify(retry.history)).toContain('not_executed')
  })

  it('补了一次仍只说不做：如实提示，不再重试', async () => {
    stream.mockResolvedValue(res(CLAIM))
    const turn = await ask('把这些网站存进我的书签')
    expect(stream).toHaveBeenCalledTimes(2)
    expect(turn.content).toBe(`${CLAIM}\n\n${NOTICE}`)
    expect(turn.steps?.some((s) => s.text === t('ai.toolFollowUpStep'))).toBe(false)
  })

  it('补调用时断网：保留如实提示', async () => {
    stream.mockResolvedValueOnce(res(CLAIM)).mockRejectedValueOnce(new Error('network'))
    expect((await ask('把这些网站存进我的书签')).content).toContain(NOTICE)
  })

  it('补调用已执行、但总结没拿到：不留下「没有改动」的旧提示', async () => {
    stream
      .mockResolvedValueOnce(res(CLAIM))
      .mockResolvedValueOnce(res('', [add('c', 'https://c-tool.com')]))
      .mockRejectedValueOnce(new Error('network'))
    const turn = await ask('把这些网站存进我的书签')
    expect(turn.content).not.toContain(NOTICE)
    expect(turn.content).toBe(t('ai.emptyReplyAfterTools'))
  })

  it('续轮里才假称（先读网页再说已保存）：同样补一次，总续轮不超过 4 次', async () => {
    stream
      .mockResolvedValueOnce(res('', [{ id: 'r', name: 'toggle_theme', arguments: {} }]))
      .mockResolvedValueOnce(res(CLAIM))
      .mockResolvedValueOnce(res('', [add('d', 'https://d-tool.com')]))
      .mockResolvedValueOnce(res('已存入'))
    const turn = await ask('把这些网站存进我的书签')
    expect(turn.content).toBe('已存入')
    expect(stream.mock.calls.length).toBeLessThanOrEqual(5)
  })

  it('正常叙述不触发', async () => {
    stream.mockResolvedValueOnce(res('是的，5 个网站都已存入「工具」分类。'))
    const turn = await ask('刚才存进去了吗？')
    expect(stream).toHaveBeenCalledTimes(1)
    expect(turn.content).not.toContain(NOTICE)
  })

  it('生成期间推迟刷新，结束后放开', async () => {
    let held = false
    stream.mockImplementationOnce(async () => { held = isReloadHeld(); return res('你好') })
    await ask('你好呀')
    expect(held).toBe(true)
    expect(isReloadHeld()).toBe(false)
  })
})
