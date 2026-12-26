import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
/**
 * mimo-chat 按一次提问计次（cloudbase/_shared/turn-billing.ts，零依赖纯逻辑直测）。
 */
import { sanitizeTurnId, MAX_REQUESTS_PER_TURN } from '../../cloudbase/_shared/turn-billing.js'
import { ENRICH_MAX_BATCHES } from '../lib/ai/batchEnrich.js'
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
  it('对话最多 6 个请求加上批量补齐的批数不超过库内上限，否则一句话会扣两次', () => {
    const sql = readFileSync(resolve('cloudbase/migrations/20261225000002_ai_turn_cap_12.sql'), 'utf8')
    expect(sql).toContain(`used < ${MAX_REQUESTS_PER_TURN} `)
    expect(6 + ENRICH_MAX_BATCHES).toBeLessThanOrEqual(MAX_REQUESTS_PER_TURN)
    expect(6 + LLM_CLASSIFY_MAX_BATCHES).toBeLessThanOrEqual(MAX_REQUESTS_PER_TURN)
  })
})
