/**
 * 2026-11-29 跨端「加密 × 同步 × 计费 × 分享」红队审计回归护栏。
 *
 * 云函数 / SQL 迁移没有可在 vitest 里直接跑的运行时，这里按仓库惯例锁源码契约：
 * - 计费：渠道已确认付款时，本地过期 / 已置 failed 的订单仍须履约（防「扣款不发货」）；
 *   status 查单在关单前先问渠道；
 * - 兑换：每用户限流通过后才消费全局桶（防单账号耗尽全局桶的定向 DoS）。
 * E2E 改主密码的锁与快照重算由 composables/useE2EChangePw.test.ts 行为测试覆盖。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const read = (p: string) => readFileSync(join(root, p), 'utf8')

describe('2026-11-29 红队回归护栏', () => {
  it('settle_paid_order：pending（含已过期）与 failed 均可结算，refunded/paid 仍拒绝', () => {
    const sql = read('cloudbase/migrations/20261129000001_settle_late_paid_order.sql')
    expect(sql).toContain("IF v_order.status NOT IN ('pending', 'failed') THEN")
    expect(sql).toContain("WHERE id = p_order_id AND status IN ('pending', 'failed')")
    // 不得再按 expires_at 拒绝发货
    expect(sql).not.toMatch(/expires_at\s*<\s*now\(\)\s*THEN\s*\n\s*RETURN/)
    expect(sql).not.toContain("'order_expired'")
    // 金额校验保持 NULL 即拒绝（20261114000003 的修复不能回退）
    expect(sql).toContain('IF p_paid_cents IS NULL OR p_paid_cents <> v_order.amount_cents THEN')
    // 已注销账号不发货
    expect(sql).toContain("'user_gone'")
  })

  it('pay status：过期订单关单前先查渠道，查单异常不关单；回调把 user_gone 视为不可履约', () => {
    const src = read('cloudbase/functions/pay/index.js')
    const expireIdx = src.indexOf("if (expired && row.status === 'pending')")
    const failIdx = src.indexOf("p_reason: 'expired'")
    expect(expireIdx).toBeGreaterThan(0)
    const branch = src.slice(expireIdx, failIdx)
    expect(branch).toContain('syncFromChannel()')
    expect(branch).toContain('keep pending')
    expect(src.match(/data\.reason === 'user_gone'/g)?.length).toBe(2)
  })

  it('redeem：全局限流桶只在每用户桶放行后才消费', () => {
    // 只锁先后顺序，不绑定具体调用写法（db.rpc 直调或 consumeRateLimit 辅助函数均可）
    const src = read('cloudbase/functions/redeem/index.js')
    const perUser = src.indexOf('`redeem:${uid}`')
    const global = src.indexOf("'redeem:global'")
    // 每用户桶与全局桶之间必须有一次 429 提前返回
    const between = src.slice(perUser, global)
    expect(perUser).toBeGreaterThan(0)
    expect(global).toBeGreaterThan(perUser)
    expect(between).toContain("{ error: 'rate_limited' }")
    expect(between).toMatch(/return\s*\n\s*\}/)
  })
})
