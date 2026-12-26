import { describe, expect, it } from 'vitest'
/** mimo-chat 输出计量（cloudbase/_shared/chat-meter.ts，零依赖纯逻辑直测） */
import { createChatMeter, settledTokens, shouldReleaseCharge } from '../../cloudbase/_shared/chat-meter.js'

const bytes = (s: string) => new TextEncoder().encode(s)
const usage = { prompt_tokens: 20, completion_tokens: 7 }

describe('createChatMeter', () => {
  it('流式：任意位置切片（含汉字中间）都能数对文字并取到用量', () => {
    const raw = bytes([
      { choices: [{ delta: { reasoning_content: '想一下' } }] },
      { choices: [{ delta: { content: '你好' } }] },
      { choices: [{ delta: { tool_calls: [{ function: { name: 'ab', arguments: '{}' } }] } }] },
      { choices: [], usage },
    ].map((x) => `data: ${JSON.stringify(x)}\n\n`).join('') + ': ping\n\ndata: [DONE]')
    for (const size of [1, 7, raw.length]) {
      const m = createChatMeter(true)
      for (let i = 0; i < raw.length; i += size) m.push(raw.slice(i, i + size))
      m.end()
      expect(m.textChars).toBe(9)
      expect(m.usage).toEqual({ prompt: 20, completion: 7 })
    }
  })

  it('非流式：结束时从整个响应体里取', () => {
    const m = createChatMeter(false)
    m.push(bytes(JSON.stringify({ choices: [{ message: { content: '你好' } }], usage })))
    m.end()
    expect([m.textChars, m.usage]).toEqual([2, { prompt: 20, completion: 7 }])
  })

  it('非 JSON 响应不抛错', () => {
    const m = createChatMeter(false)
    m.push(bytes('<html>'))
    m.end()
    expect([m.textChars, m.usage]).toEqual([0, null])
  })
})

describe('settledTokens / shouldReleaseCharge', () => {
  it('有用量用真实值；带媒体时输入仍按封顶估算；没有用量按文字折半', () => {
    const m = { push() {}, end() {}, textChars: 100, usage: { prompt: 5000, completion: 30 } }
    expect(settledTokens(m, 400, false)).toBe(5030)
    expect(settledTokens(m, 400, true)).toBe(230)
    expect(settledTokens({ ...m, usage: null }, 400, false)).toBe(250)
    expect(settledTokens(null, 400, false)).toBe(200)
  })

  it('自己断开看有没有收到内容，其余看服务端结果', () => {
    expect(shouldReleaseCharge(true, 0, 200)).toBe(true)
    expect(shouldReleaseCharge(true, 1, 502)).toBe(false)
    expect(shouldReleaseCharge(false, 50, 502)).toBe(true)
    expect(shouldReleaseCharge(false, 0, 200)).toBe(false)
  })
})
