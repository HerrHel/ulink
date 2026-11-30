/**
 * abuseGate（src/lib/abuseGate.ts）单测 —— 前端通行证获取与 428 重试
 *
 * invokeCbFunction 桩接到**真实的服务端 abuse-guard**（低难度），所以这里同时验证了
 * 前端解题器与服务端校验的端到端契约。jsdom 无 Worker，走主线程回落路径。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  issuePassChallenge,
  readPassSecrets,
  redeemPass,
  verifyPass,
  type PassSecrets,
} from '../../../cloudbase/_shared/abuse-guard'
import type { ConsumeFn } from '../../../cloudbase/_shared/tier-gate'

const invokeMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/cloudbase.js', async (importOriginal) => {
  const mod = await importOriginal<Record<string, unknown>>()
  return { ...mod, invokeCbFunction: invokeMock }
})

import {
  PASS_HEADER,
  acquirePass,
  clearAbusePasses,
  isPassRejection,
  maxItersFor,
  peekPass,
  withAbusePass,
  __resetAbuseGateForTest,
} from '../../lib/abuseGate.js'

const secrets = readPassSecrets({ ABUSE_PASS_SECRET: 'k'.repeat(40) }) as PassSecrets

function memoryConsume(): ConsumeFn {
  const counts = new Map<string, number>()
  return async (key, limit) => {
    const n = (counts.get(key) || 0) + 1
    counts.set(key, n)
    return n <= limit
  }
}

/** 模拟 account 云函数：真实签发 / 兑换，难度固定 8 以保证测试快 */
function fakeAccount() {
  const consume = memoryConsume()
  const calls: string[] = []
  invokeMock.mockImplementation(async (name: string, body: Record<string, unknown>) => {
    if (name !== 'account') return { error: { message: 'unexpected' } }
    calls.push(String(body.action))
    if (body.action === 'pass_challenge') {
      return { error: null, data: { ok: true, pow: issuePassChallenge(secrets, String(body.scope), 8) } }
    }
    const r = await redeemPass(secrets, body.scope, body.solution, consume)
    return r.ok
      ? { error: null, data: { ok: true, pass: r.pass, exp: r.exp, q: r.q } }
      : { error: { message: `http_${r.status}`, code: String(r.status) }, data: { error: r.error } }
  })
  return calls
}

beforeEach(() => {
  invokeMock.mockReset()
  __resetAbuseGateForTest()
})

describe('acquirePass', () => {
  it('挑战 → 解题 → 兑换，拿到服务端可验的通行证并缓存', async () => {
    const calls = fakeAccount()
    const pass = await acquirePass('check-link')
    expect(pass).toBeTruthy()
    expect(verifyPass(secrets, pass, 'check-link').ok).toBe(true)
    expect(calls).toEqual(['pass_challenge', 'pass_redeem'])

    // 第二次直接命中缓存
    expect(await acquirePass('check-link')).toBe(pass)
    expect(calls).toHaveLength(2)
  })

  it('同一 scope 并发请求只解一次题', async () => {
    const calls = fakeAccount()
    const [a, b, c] = await Promise.all([acquirePass('check-link'), acquirePass('check-link'), acquirePass('check-link')])
    expect(a).toBe(b)
    expect(b).toBe(c)
    expect(calls).toEqual(['pass_challenge', 'pass_redeem'])
  })

  it('服务端未配置（503）→ 返回 null，不抛', async () => {
    invokeMock.mockResolvedValue({ error: { message: 'http_503', code: '503' }, data: { error: 'pass_unavailable' } })
    expect(await acquirePass('check-link')).toBeNull()
  })

  it('clearAbusePasses 后重新获取', async () => {
    const calls = fakeAccount()
    await acquirePass('check-link')
    clearAbusePasses()
    expect(peekPass('check-link')).toBeNull()
    await acquirePass('check-link')
    expect(calls).toHaveLength(4)
  })
})

describe('withAbusePass', () => {
  it('首次被 428 拒绝 → 换通行证后带头重试一次', async () => {
    fakeAccount()
    const call = vi.fn(async (headers: Record<string, string>) =>
      headers[PASS_HEADER]
        ? { error: null, data: { ok: true } }
        : { error: { message: 'http_428', code: '428' }, data: { error: 'pass_required' } },
    )
    const r = await withAbusePass('check-link', call)
    expect(r).toEqual({ error: null, data: { ok: true } })
    expect(call).toHaveBeenCalledTimes(2)
    expect(call.mock.calls[0][0]).toEqual({})
    expect(verifyPass(secrets, call.mock.calls[1][0][PASS_HEADER], 'check-link').ok).toBe(true)
  })

  it('已有通行证时首次就带上；额度用完（pass_exhausted）换新再试', async () => {
    fakeAccount()
    const first = await acquirePass('check-link')
    const call = vi.fn(async (headers: Record<string, string>) =>
      headers[PASS_HEADER] === first
        ? { error: { message: 'http_429', code: '429' }, data: { error: 'pass_exhausted' } }
        : { error: null, data: { ok: true } },
    )
    const r = await withAbusePass('check-link', call)
    expect(r.error).toBeNull()
    expect(call.mock.calls[0][0]).toEqual({ [PASS_HEADER]: first })
    expect(call.mock.calls[1][0][PASS_HEADER]).not.toBe(first)
  })

  it('非通行证类错误不重试', async () => {
    const call = vi.fn(async () => ({ error: { message: 'http_500', code: '500' }, data: { error: 'internal' } }))
    await withAbusePass('check-link', call)
    expect(call).toHaveBeenCalledTimes(1)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('拿不到通行证时原样返回第一次结果', async () => {
    invokeMock.mockResolvedValue({ error: { message: 'http_503', code: '503' }, data: {} })
    const rejected = { error: { message: 'http_428', code: '428' }, data: { error: 'pow_required' } }
    const call = vi.fn(async () => rejected)
    expect(await withAbusePass('check-link', call)).toBe(rejected)
    expect(call).toHaveBeenCalledTimes(1)
  })
})

describe('辅助函数', () => {
  it('isPassRejection', () => {
    expect(isPassRejection({ error: { message: '', code: '428' } })).toBe(true)
    expect(isPassRejection({ error: { message: '', code: '429' }, data: { error: 'pass_exhausted' } })).toBe(true)
    expect(isPassRejection({ error: { message: '', code: '429' }, data: { error: 'rate_limited' } })).toBe(false)
    expect(isPassRejection({ error: null, data: { error: 'pass_required' } })).toBe(false)
  })
  it('maxItersFor：期望次数的 16 倍，有上限', () => {
    expect(maxItersFor(8)).toBe(2 ** 12)
    expect(maxItersFor(21)).toBe(2 ** 25)
    expect(maxItersFor(30)).toBe(2 ** 27)
  })
})
