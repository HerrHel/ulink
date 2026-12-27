import { describe, it, expect } from 'vitest'
import { fitPromptSections } from '../../lib/ai/promptBudget.js'
import { UNTRUSTED_DATA_CLOSE, UNTRUSTED_DATA_OPEN, wrapUntrustedData } from '../../lib/ai/mimoPrompt.js'
import { selectHistorySlice, type MiMoChatMessage } from '../../lib/ai/mimoStream.js'
import { buildReplayHistory } from '../../lib/ai/chatHistoryReplay.js'
import type { ChatTurn } from '../../lib/ai/chatSessions.js'

const NOTICE = '\n…（已截断）'

describe('fitPromptSections — 附加材料压进单条消息预算', () => {
  it('放得下时原样拼接', () => {
    expect(fitPromptSections(['a', '', 'b'], 10, NOTICE)).toBe('a\nb')
  })

  it('长附件截断后总长不超预算、隔离标记仍闭合、短的说明不被挤掉', () => {
    const file = wrapUntrustedData('attachment_text', '正文😀'.repeat(3000), 20000)
    const out = fitPromptSections([file, '【媒体处理说明】失败'], 1000, NOTICE)
    expect(out.length).toBeLessThanOrEqual(1000)
    expect(out.length).toBeGreaterThan(900)
    expect(out.split(UNTRUSTED_DATA_OPEN)).toHaveLength(2)
    expect(out.split(UNTRUSTED_DATA_CLOSE)).toHaveLength(2)
    expect(out.indexOf(UNTRUSTED_DATA_CLOSE)).toBeLessThan(out.indexOf('【媒体处理说明】'))
    expect(out.endsWith('【媒体处理说明】失败')).toBe(true)
    // 没有切开表情符号
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out)).toBe(false)
  })

  it('任何预算下都不超限，也不留未闭合的标记', () => {
    const file = wrapUntrustedData('attachment_text', 'x'.repeat(5000), 20000)
    for (let budget = 0; budget < 400; budget++) {
      const out = fitPromptSections([file, 'y'.repeat(300)], budget, NOTICE)
      expect(out.length).toBeLessThanOrEqual(Math.max(budget, 1))
      expect(out.split(UNTRUSTED_DATA_OPEN).length).toBe(out.split(UNTRUSTED_DATA_CLOSE).length)
    }
  })
})

describe('续轮与回放不丢用户问题', () => {
  const call = (id: string): MiMoChatMessage => ({ role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'x', arguments: '{}' } }] })
  const tool = (id: string): MiMoChatMessage => ({ role: 'tool', tool_call_id: id, content: 'r' })

  it('工具链走到第二轮、或一次返回多个工具结果时，仍带着本轮提问', () => {
    const q: MiMoChatMessage = { role: 'user', content: '本轮问题' }
    expect(selectHistorySlice([q, call('1'), tool('1'), call('2'), tool('2')])[0]).toEqual(q)
    expect(selectHistorySlice([{ role: 'user', content: '旧' }, { role: 'assistant', content: '旧答' }, q, call('1'), tool('1'), tool('2'), tool('3'), tool('4')])[0]).toEqual(q)
  })

  it('大图不占文字预算，也不会让本轮问题被裁掉', () => {
    const q: MiMoChatMessage = { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'a'.repeat(200000) } }] }
    const slice = selectHistorySlice([q, call('1'), tool('1')])
    expect(slice).toHaveLength(3)
    expect(slice[0]).toEqual(q)
  })

  it('回放带附件的上一轮提问时，末尾的问题完整保留', () => {
    const prompt = 'x'.repeat(3780) + '真正的问题'
    const turns = [{ id: 'u', role: 'user', content: '真正的问题', promptContent: prompt }] as ChatTurn[]
    expect(buildReplayHistory(turns, { excludeIds: new Set(), isZh: true })[0].content).toBe(prompt)
  })
})
