/**
 * tier-gate（cloudbase/_shared/tier-gate.ts）单测 —— P-2：全局桶按身份分池且在验签之后
 *
 * 锁住的性质：
 *   ① 合法令牌走廉价离线验签，直接进登录池，不碰「未验证池」；
 *   ② 伪造/无效令牌先扣未验证池，再走在线兜底；仍失败 → invalid（交调用方 401 或按匿名）；
 *   ③ 匿名池刷满后，登录用户仍放行（分池隔离）；
 *   ④ 任何计数/校验异常 fail-closed 成 503，不放行。
 */
import { describe, it, expect, vi } from 'vitest'
import {
  resolveIdentity,
  consumeBuckets,
  globalKey,
  rpcConsume,
  tierOf,
  type ConsumeFn,
  type VerifyFn,
} from '../../../cloudbase/_shared/tier-gate'

/** 内存版 consume_rate_limit：每个键独立计数 */
function memoryConsume() {
  const counts = new Map<string, number>()
  const fn: ConsumeFn = async (key, limit) => {
    const n = (counts.get(key) || 0) + 1
    counts.set(key, n)
    return n <= limit
  }
  return { fn, counts }
}

const GOOD = 'Bearer good-token'
const BAD = 'Bearer forged-token'

/** 只有 good-token 能通过；离线/在线两种模式都可调 */
const verify: VerifyFn = vi.fn(async (h) =>
  h === GOOD ? { ok: true as const, uid: 'u1' } : { ok: false as const, reason: 'bad_signature' },
)

describe('resolveIdentity', () => {
  it('无 Bearer → anon，不调验签、不扣任何桶', async () => {
    const { fn, counts } = memoryConsume()
    const v = vi.fn(verify)
    const r = await resolveIdentity(undefined, { fn: 't', verify: v, consume: fn })
    expect(r).toEqual({ ok: true, identity: { kind: 'anon' } })
    expect(v).not.toHaveBeenCalled()
    expect(counts.size).toBe(0)
  })

  it('合法令牌：离线验签即通过，不进未验证池', async () => {
    const { fn, counts } = memoryConsume()
    const v = vi.fn(verify)
    const r = await resolveIdentity(GOOD, { fn: 't', verify: v, consume: fn })
    expect(r).toEqual({ ok: true, identity: { kind: 'authed', uid: 'u1' } })
    expect(v).toHaveBeenCalledTimes(1)
    expect(v.mock.calls[0][1]).toEqual({ allowUserinfoFallback: false })
    expect(counts.size).toBe(0)
  })

  it('伪造令牌：先扣未验证池，再在线兜底，仍失败 → invalid', async () => {
    const { fn, counts } = memoryConsume()
    const v = vi.fn(verify)
    const r = await resolveIdentity(BAD, { fn: 't', verify: v, consume: fn })
    expect(r).toEqual({ ok: true, identity: { kind: 'invalid', reason: 'bad_signature' } })
    expect(v).toHaveBeenCalledTimes(2)
    expect(counts.get('t:global:unverified')).toBe(1)
  })

  it('未验证池耗尽 → 429，不再触发在线兜底（防 userinfo 外呼放大）', async () => {
    const { fn } = memoryConsume()
    const v = vi.fn(verify)
    await resolveIdentity(BAD, { fn: 't', verify: v, consume: fn, unverifiedPerMin: 1 })
    v.mockClear()
    const r = await resolveIdentity(BAD, { fn: 't', verify: v, consume: fn, unverifiedPerMin: 1 })
    expect(r).toEqual({ ok: false, status: 429, error: 'rate_limited' })
    expect(v).toHaveBeenCalledTimes(1) // 只有离线那次
  })

  it('未验证池耗尽不影响合法令牌', async () => {
    const { fn } = memoryConsume()
    for (let i = 0; i < 5; i++) {
      await resolveIdentity(BAD, { fn: 't', verify, consume: fn, unverifiedPerMin: 1 })
    }
    const r = await resolveIdentity(GOOD, { fn: 't', verify, consume: fn, unverifiedPerMin: 1 })
    expect(r).toEqual({ ok: true, identity: { kind: 'authed', uid: 'u1' } })
  })

  it('verify 为 null（cb-auth 缺失）→ 按匿名处理', async () => {
    const { fn } = memoryConsume()
    const r = await resolveIdentity(GOOD, { fn: 't', verify: null, consume: fn })
    expect(r).toEqual({ ok: true, identity: { kind: 'anon' } })
  })

  it('验签抛错 / 计数抛错 → 503 fail-closed', async () => {
    const { fn } = memoryConsume()
    const boom: VerifyFn = async () => { throw new Error('x') }
    expect(await resolveIdentity(GOOD, { fn: 't', verify: boom, consume: fn }))
      .toEqual({ ok: false, status: 503, error: 'quota_unavailable' })
    const badConsume: ConsumeFn = async () => { throw new Error('rpc') }
    expect(await resolveIdentity(BAD, { fn: 't', verify, consume: badConsume }))
      .toEqual({ ok: false, status: 503, error: 'quota_unavailable' })
  })
})

describe('分池全局桶', () => {
  it('匿名池刷满后，登录用户仍放行', async () => {
    const { fn } = memoryConsume()
    const anonBuckets = [{ key: globalKey('check-link', 'anon'), limit: 3 }]
    for (let i = 0; i < 3; i++) expect((await consumeBuckets(fn, anonBuckets)).ok).toBe(true)
    expect(await consumeBuckets(fn, anonBuckets)).toEqual({ ok: false, status: 429, error: 'rate_limited' })

    const authed = await consumeBuckets(fn, [
      { key: globalKey('check-link', 'authed'), limit: 3 },
      { key: 'check-link:uid:u1', limit: 3 },
    ])
    expect(authed.ok).toBe(true)
  })

  it('按顺序扣，前一个超限即停（不白扣后面的个人桶）', async () => {
    const { fn, counts } = memoryConsume()
    const buckets = [{ key: 'g', limit: 0.5 }, { key: 'p', limit: 10 }] // 0.5 > 0 但首次即超限
    expect((await consumeBuckets(fn, buckets)).ok).toBe(false)
    expect(counts.has('p')).toBe(false)
  })

  it('limit <= 0 的桶视为关闭', async () => {
    const { fn, counts } = memoryConsume()
    expect((await consumeBuckets(fn, [{ key: 'off', limit: 0 }])).ok).toBe(true)
    expect(counts.size).toBe(0)
  })

  it('键格式与 tierOf', () => {
    expect(globalKey('ai-api', 'anon', 'extract')).toBe('ai-api:global:extract:anon')
    expect(globalKey('check-link', 'authed')).toBe('check-link:global:authed')
    expect(tierOf({ kind: 'authed', uid: 'x' })).toBe('authed')
    expect(tierOf({ kind: 'invalid', reason: 'r' })).toBe('anon')
  })
})

describe('rpcConsume', () => {
  it('只认显式 true；拒绝时的 {} 判为超限；RPC 报错抛出', async () => {
    const mk = (data: unknown, error: unknown = null) => ({ rpc: async () => ({ data, error }) })
    expect(await rpcConsume(mk(true))('k', 1, 60)).toBe(true)
    expect(await rpcConsume(mk({}))('k', 1, 60)).toBe(false)
    await expect(rpcConsume(mk(null, { message: 'x' }))('k', 1, 60)).rejects.toThrow()
  })
})
