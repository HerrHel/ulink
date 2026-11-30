/**
 * abuse-guard（cloudbase/_shared/abuse-guard.ts）单测 —— 匿名 PoW 通行证（P1）
 *
 * 锁住的性质：
 *   ① 正常流程：挑战 → 解题 → 兑换 → 通行证可验、按 q 计额；
 *   ② 同一份解答不能兑换两次（jti 防重放）；
 *   ③ scope 隔离：A scope 的题换不到 B scope 的通行证，A 的通行证在 B 验不过；
 *   ④ 篡改 / 过期 / 弱密钥 / 未知 scope 全部拒绝；
 *   ⑤ 密钥轮换：旧密钥签的通行证在过渡期仍可验；
 *   ⑥ 动态难度按签发速率逐级升高；计数异常 fail-closed。
 */
import { describe, it, expect } from 'vitest'
import {
  ABUSE_POLICY,
  DIFFICULTY_CEILING,
  DIFFICULTY_TIERS,
  consumePass,
  isPassScope,
  issuePassChallenge,
  mintPass,
  pickDifficulty,
  readPassSecrets,
  redeemPass,
  verifyPass,
  type PassSecrets,
} from '../../../cloudbase/_shared/abuse-guard'
import { solvePow } from '../../lib/pow.js'
import type { ConsumeFn } from '../../../cloudbase/_shared/tier-gate'

const S1 = 'a'.repeat(40)
const S2 = 'b'.repeat(40)
const secrets = readPassSecrets({ ABUSE_PASS_SECRET: S1 }) as PassSecrets

function memoryConsume() {
  const counts = new Map<string, number>()
  const fn: ConsumeFn = async (key, limit) => {
    const n = (counts.get(key) || 0) + 1
    counts.set(key, n)
    return n <= limit
  }
  return { fn, counts }
}

/** 低难度挑战 + 解题，返回可兑换的解答 */
async function solved(scope: string, sec: PassSecrets = secrets) {
  const ch = issuePassChallenge(sec, scope, 8)
  const nonce = await solvePow(ch.challenge, ch.difficulty, 1 << 16)
  expect(nonce).not.toBeNull()
  return { ...ch, nonce: nonce as string }
}

describe('readPassSecrets', () => {
  it('少于 32 字符视为未配置（fail-closed）', () => {
    expect(readPassSecrets({})).toBeNull()
    expect(readPassSecrets({ ABUSE_PASS_SECRET: 'short' })).toBeNull()
  })
  it('旧密钥只进验签列表', () => {
    const s = readPassSecrets({ ABUSE_PASS_SECRET: S1, ABUSE_PASS_SECRET_PREV: S2 })
    expect(s).toEqual({ current: S1, verify: [S1, S2] })
    expect(readPassSecrets({ ABUSE_PASS_SECRET: S1, ABUSE_PASS_SECRET_PREV: 'x' })?.verify).toEqual([S1])
  })
})

describe('兑换与使用', () => {
  it('正常流程：兑换得到通行证，可验、额度 = policy.q', async () => {
    const { fn } = memoryConsume()
    const r = await redeemPass(secrets, 'check-link', await solved('check-link'), fn)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.q).toBe(ABUSE_POLICY['check-link'].q)

    const v = verifyPass(secrets, r.pass, 'check-link')
    expect(v.ok).toBe(true)
    if (!v.ok) return
    for (let i = 0; i < r.q; i++) expect(await consumePass(fn, v.claims)).toBe(true)
    expect(await consumePass(fn, v.claims)).toBe(false)
  })

  it('同一份解答第二次兑换 → 409 pow_replayed', async () => {
    const { fn } = memoryConsume()
    const sol = await solved('check-link')
    expect((await redeemPass(secrets, 'check-link', sol, fn)).ok).toBe(true)
    expect(await redeemPass(secrets, 'check-link', sol, fn)).toEqual({ ok: false, status: 409, error: 'pow_replayed' })
  })

  it('未知 scope / 无效解答', async () => {
    const { fn } = memoryConsume()
    expect(await redeemPass(secrets, 'nope', {}, fn)).toEqual({ ok: false, status: 400, error: 'invalid_scope' })
    const sol = await solved('check-link')
    expect(await redeemPass(secrets, 'check-link', { ...sol, nonce: 'abc' }, fn))
      .toEqual({ ok: false, status: 400, error: 'pow_invalid' })
  })

  it('scope 隔离：A 的题换不到 B 的通行证；A 的通行证在 B 验不过', async () => {
    const { fn } = memoryConsume()
    const solA = await solved('check-link')
    expect(await redeemPass(secrets, 'extract-video', solA, fn))
      .toEqual({ ok: false, status: 400, error: 'pow_invalid' })
    const r = await redeemPass(secrets, 'check-link', solA, fn)
    if (!r.ok) throw new Error('redeem failed')
    expect(verifyPass(secrets, r.pass, 'extract-video')).toEqual({ ok: false, reason: 'scope_mismatch' })
  })

  it('计数 RPC 出错 → 503 fail-closed', async () => {
    const boom: ConsumeFn = async () => { throw new Error('rpc') }
    expect(await redeemPass(secrets, 'check-link', await solved('check-link'), boom))
      .toEqual({ ok: false, status: 503, error: 'quota_unavailable' })
  })
})

describe('verifyPass', () => {
  it('篡改 payload / 签名 → bad_signature 或 malformed', () => {
    const { pass } = mintPass(secrets, 'check-link')
    const [v, body, sig] = pass.split('.')
    const forgedBody = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), q: 99999 }),
    ).toString('base64url')
    expect(verifyPass(secrets, `${v}.${forgedBody}.${sig}`, 'check-link')).toEqual({ ok: false, reason: 'bad_signature' })
    expect(verifyPass(secrets, `${v}.${body}.${'0'.repeat(64)}`, 'check-link')).toEqual({ ok: false, reason: 'bad_signature' })
    expect(verifyPass(secrets, 'garbage', 'check-link')).toEqual({ ok: false, reason: 'malformed' })
    expect(verifyPass(secrets, 'v1.' + 'a'.repeat(600) + '.' + '0'.repeat(64), 'check-link'))
      .toEqual({ ok: false, reason: 'malformed' })
  })

  it('过期 → expired', () => {
    const t0 = Date.now()
    const { pass } = mintPass(secrets, 'check-link', t0)
    const ttl = ABUSE_POLICY['check-link'].ttlSec * 1000
    expect(verifyPass(secrets, pass, 'check-link', t0 + ttl - 1000).ok).toBe(true)
    expect(verifyPass(secrets, pass, 'check-link', t0 + ttl)).toEqual({ ok: false, reason: 'expired' })
  })

  it('换了密钥：旧通行证仅在旧密钥仍在验签列表时有效', () => {
    const { pass } = mintPass(secrets, 'check-link')
    const rotated = readPassSecrets({ ABUSE_PASS_SECRET: S2, ABUSE_PASS_SECRET_PREV: S1 }) as PassSecrets
    expect(verifyPass(rotated, pass, 'check-link').ok).toBe(true)
    const dropped = readPassSecrets({ ABUSE_PASS_SECRET: S2 }) as PassSecrets
    expect(verifyPass(dropped, pass, 'check-link')).toEqual({ ok: false, reason: 'bad_signature' })
  })
})

describe('pickDifficulty', () => {
  it('按签发速率逐级升高，最后封顶', async () => {
    const tiers = DIFFICULTY_TIERS
    const small: ConsumeFn = (() => {
      const counts = new Map<string, number>()
      // 每级只放行 1 次，便于观察逐级升高
      return async (key) => {
        const n = (counts.get(key) || 0) + 1
        counts.set(key, n)
        return n <= 1
      }
    })()
    const seen: number[] = []
    for (let i = 0; i <= tiers.length; i++) seen.push(await pickDifficulty(small, 'check-link'))
    expect(seen).toEqual([...tiers.map((t) => t.difficulty), DIFFICULTY_CEILING])
  })

  it('计数异常时抛出（调用方 503）', async () => {
    const boom: ConsumeFn = async () => { throw new Error('rpc') }
    await expect(pickDifficulty(boom, 'check-link')).rejects.toThrow()
  })

  it('isPassScope 只认策略表里的 scope', () => {
    expect(isPassScope('check-link')).toBe(true)
    expect(isPassScope('__proto__')).toBe(false)
    expect(isPassScope(42)).toBe(false)
  })
})

describe('admitAnonPass（函数侧匿名准入）', () => {
  const base = { scope: 'check-link' }
  it('readAnonPassMode：默认 optional，只认 off / required', async () => {
    const { readAnonPassMode } = await import('../../../cloudbase/_shared/abuse-guard')
    expect(readAnonPassMode(undefined)).toBe('optional')
    expect(readAnonPassMode(' REQUIRED ')).toBe('required')
    expect(readAnonPassMode('off')).toBe('off')
    expect(readAnonPassMode('yes')).toBe('optional')
  })

  it('off：忽略通行证，走旧路径', async () => {
    const { admitAnonPass } = await import('../../../cloudbase/_shared/abuse-guard')
    const { fn } = memoryConsume()
    expect(await admitAnonPass('anything', { ...base, mode: 'off', secrets, consume: fn })).toEqual({ kind: 'legacy' })
  })

  it('optional：没带 → legacy；required：没带 → 428 pass_required', async () => {
    const { admitAnonPass } = await import('../../../cloudbase/_shared/abuse-guard')
    const { fn } = memoryConsume()
    expect(await admitAnonPass(undefined, { ...base, mode: 'optional', secrets, consume: fn })).toEqual({ kind: 'legacy' })
    expect(await admitAnonPass('', { ...base, mode: 'required', secrets, consume: fn }))
      .toEqual({ kind: 'reject', status: 428, error: 'pass_required' })
  })

  it('未配置密钥：optional 降级旧路径，required 503', async () => {
    const { admitAnonPass } = await import('../../../cloudbase/_shared/abuse-guard')
    const { fn } = memoryConsume()
    expect(await admitAnonPass('x', { ...base, mode: 'optional', secrets: null, consume: fn })).toEqual({ kind: 'legacy' })
    expect(await admitAnonPass('x', { ...base, mode: 'required', secrets: null, consume: fn }))
      .toEqual({ kind: 'reject', status: 503, error: 'pass_unavailable' })
  })

  it('带了无效通行证：即使 optional 也 428 pass_invalid（不静默降级）', async () => {
    const { admitAnonPass } = await import('../../../cloudbase/_shared/abuse-guard')
    const { fn } = memoryConsume()
    expect(await admitAnonPass('v1.bad.sig', { ...base, mode: 'optional', secrets, consume: fn }))
      .toEqual({ kind: 'reject', status: 428, error: 'pass_invalid' })
    const other = mintPass(secrets, 'extract-video').pass
    expect(await admitAnonPass(other, { ...base, mode: 'optional', secrets, consume: fn }))
      .toEqual({ kind: 'reject', status: 428, error: 'pass_invalid' })
  })

  it('有效通行证：扣满 q 次后 429 pass_exhausted；计数异常 503', async () => {
    const { admitAnonPass } = await import('../../../cloudbase/_shared/abuse-guard')
    const { fn } = memoryConsume()
    const { pass, claims } = mintPass(secrets, 'check-link')
    for (let i = 0; i < claims.q; i++) {
      const r = await admitAnonPass(pass, { ...base, mode: 'required', secrets, consume: fn })
      expect(r.kind).toBe('pass')
    }
    expect(await admitAnonPass(pass, { ...base, mode: 'required', secrets, consume: fn }))
      .toEqual({ kind: 'reject', status: 429, error: 'pass_exhausted' })
    const boom: ConsumeFn = async () => { throw new Error('rpc') }
    expect(await admitAnonPass(mintPass(secrets, 'check-link').pass, { ...base, mode: 'required', secrets, consume: boom }))
      .toEqual({ kind: 'reject', status: 503, error: 'quota_unavailable' })
  })
})
