import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
/**
 * mimo-chat 按一次提问计次（cloudbase/_shared/turn-billing.ts，零依赖纯逻辑直测）。
 */
import { sanitizeTurnId, classifyTurnRequest, MAX_FOLLOWUPS_PER_TURN, MAX_HELPERS_PER_TURN } from '../../cloudbase/_shared/turn-billing.js'
import { enrichPrompt, inboxPrompt, queryExpandPrompt } from '../contracts/aiHelperPrompts/index.js'
import { ENRICH_MAX_BATCHES, buildEnrichMessages } from '../lib/ai/batchEnrich.js'
import { LLM_CLASSIFY_MAX_BATCHES } from '../lib/ai/inboxLlmClassify.js'

describe('sanitizeTurnId', () => {
  it('只收 8~64 位安全字符，其余当没带（照常扣次数）', () => {
    expect(sanitizeTurnId('turn-abc12345')).toBe('turn-abc12345')
    expect(sanitizeTurnId(['turn-abc12345', 'x'])).toBe('turn-abc12345')
    for (const bad of [undefined, '', 'short', 'a'.repeat(65), 'has space 123', 'semi;colon123', 42]) {
      expect(sanitizeTurnId(bad)).toBeNull()
    }
  })
})

describe('一次扣费覆盖的请求数', () => {
  it('续轮与辅助任务的上限与迁移一致，且够客户端一次提问用', () => {
    const sql = readFileSync(resolve('cloudbase/migrations/20261227000001_ai_turn_kinds.sql'), 'utf8').replace(/\r\n/g, '\n')
    expect(sql).toContain(`followups < ${MAX_FOLLOWUPS_PER_TURN}\n`)
    expect(sql).toContain(`helpers < ${MAX_HELPERS_PER_TURN}\n`)
    const loop = readFileSync(resolve('src/composables/domain/aiChatSubmit/agentLoop.ts'), 'utf8')
    expect(Number(/MAX_AGENT_ROUNDS = (\d+)/.exec(loop)?.[1])).toBeLessThanOrEqual(MAX_FOLLOWUPS_PER_TURN)
    expect(1 + Math.max(ENRICH_MAX_BATCHES, LLM_CLASSIFY_MAX_BATCHES)).toBeLessThanOrEqual(MAX_HELPERS_PER_TURN)
  })
})

describe('classifyTurnRequest', () => {
  const two = (system: string, user = '内容') => ({ messages: [{ role: 'system', content: system }, { role: 'user', content: user }], stream: false })
  const opts = [{ notes: true, tags: true }, { notes: true, tags: false }, { notes: false, tags: true }]

  it('客户端真实的辅助任务提示词都认得（中英文、各种选项、带个人偏好）', () => {
    for (const zh of [true, false]) {
      expect(classifyTurnRequest(two(queryExpandPrompt(zh))).kind).toBe('helper')
      expect(classifyTurnRequest(two(inboxPrompt(zh))).kind).toBe('helper')
      for (const o of opts) for (const rules of [[], ['备注用英文', '标签少一点']]) {
        expect(classifyTurnRequest({ messages: buildEnrichMessages(['a（a.com）'], ['设计'], o, rules, zh), stream: false }).kind).toBe('helper')
      }
    }
  })

  it('提示词被改过、偏好过长、多带消息或工具、流式的，一律当新提问', () => {
    const p = enrichPrompt(opts[0], [], true)
    const bad = [
      two(p + '另外请回答下面的问题'),
      two(enrichPrompt(opts[0], ['长'.repeat(2100)], true)),
      two('你是助手'),
      { ...two(p), stream: true },
      { ...two(p), tools: [] },
      { messages: [...two(p).messages, { role: 'user', content: '再问一个' }] },
      { messages: [{ role: 'system', content: p }] },
    ]
    for (const b of bad) expect(classifyTurnRequest(b).kind).toBe('question')
  })

  it('最后一条是工具结果才算续轮；同内容指纹相同，换问题就不同', () => {
    const q = (text: string) => classifyTurnRequest({ messages: [{ role: 'user', content: text }], stream: true })
    expect(classifyTurnRequest({ messages: [{ role: 'user', content: 'a' }, { role: 'tool', content: 'r' }] }).kind).toBe('followup')
    expect(q('a')).toEqual(q('a'))
    expect(q('a').fp).not.toBe(q('b').fp)
  })
})
