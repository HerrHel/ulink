import { describe, it, expect } from 'vitest'
/**
 * mimo-chat 按一次提问计次（cloudbase/_shared/turn-billing.ts，零依赖纯逻辑直测）。
 */
import { TurnBillingLedger, sanitizeTurnId, MAX_REQUESTS_PER_TURN, TURN_TTL_MS } from '../../cloudbase/_shared/turn-billing.js'

describe('sanitizeTurnId', () => {
  it('只收 8~64 位安全字符，其余当没带（照常扣次数）', () => {
    expect(sanitizeTurnId('turn-abc12345')).toBe('turn-abc12345')
    expect(sanitizeTurnId(['turn-abc12345', 'x'])).toBe('turn-abc12345')
    for (const bad of [undefined, '', 'short', 'a'.repeat(65), 'has space 123', 'semi;colon123', 42]) {
      expect(sanitizeTurnId(bad)).toBeNull()
    }
  })
})

describe('TurnBillingLedger', () => {
  it('首个请求扣费登记后，同一提问的后续请求被覆盖并沿用档位', () => {
    const l = new TurnBillingLedger()
    expect(l.claim('u1', 'turn-00000001')).toBeNull()
    l.register('u1', 'turn-00000001', true)
    expect(l.claim('u1', 'turn-00000001')).toEqual({ trial: true })
    // 换用户 / 换提问都不共享
    expect(l.claim('u2', 'turn-00000001')).toBeNull()
    expect(l.claim('u1', 'turn-00000002')).toBeNull()
  })

  it('一次扣费最多覆盖 MAX_REQUESTS_PER_TURN 个请求，超出后重新扣', () => {
    const l = new TurnBillingLedger()
    l.register('u1', 'turn-00000001', false)
    for (let i = 1; i < MAX_REQUESTS_PER_TURN; i++) expect(l.claim('u1', 'turn-00000001')).not.toBeNull()
    expect(l.claim('u1', 'turn-00000001')).toBeNull()
  })

  it('超过有效期重新扣；扣费请求失败撤销后下一次重新扣', () => {
    let t = 1000
    const l = new TurnBillingLedger(() => t)
    l.register('u1', 'turn-00000001', false)
    t += TURN_TTL_MS + 1
    expect(l.claim('u1', 'turn-00000001')).toBeNull()
    l.register('u1', 'turn-00000002', true)
    l.revoke('u1', 'turn-00000002')
    expect(l.claim('u1', 'turn-00000002')).toBeNull()
  })

  it('没带 uid 或 turnId 一律不覆盖（匿名 / 旧客户端照常扣）', () => {
    const l = new TurnBillingLedger()
    l.register(null, 'turn-00000001', true)
    l.register('u1', null, true)
    expect(l.size).toBe(0)
    expect(l.claim(null, 'turn-00000001')).toBeNull()
  })
})
