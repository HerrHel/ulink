/**
 * ai-api 的 AI 访问权闸门（cloudbase/functions/ai-api/ai-access.js，2026-11-21）。
 *
 * 背景：收藏时的 AI 预填此前只有每分钟限流，不看套餐——免费用户可无限调用大模型。
 * 锁住：未登录不放行；免费按终身试用扣次；PRO 另计每日请求数；任何 RPC 故障 fail-closed；
 * 未产出 AI 结果时按扣次来源退还。
 */
import { describe, it, expect, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { checkNotBanned } = require('../../cloudbase/functions/ai-api/ban-check.js') as {
  checkNotBanned: (db: unknown, uid: string) => Promise<{ ok: boolean; status?: number; error?: string }>
}
const { openAccess, checkAiAccess, refundAiAccess, extractSkipsAi, requestProblem } = require('../../cloudbase/functions/ai-api/ai-access.js') as {
  openAccess: (o: { db: unknown; uid: string; action: string; skipsAi: boolean; spend: (uid: string) => Promise<{ ok: boolean; status?: number; error?: string }> }) =>
    Promise<{ ok: boolean; status?: number; error?: string; access?: { allowed: boolean; consumed: string | null; reason: string | null } }>
  extractSkipsAi: (action: string, body: Buffer | undefined) => boolean
  requestProblem: (action: string, method: string, body: Buffer | undefined, queryUrl: string | null) => { status: number; error: string } | null
  checkAiAccess: (db: unknown, uid: string | null) => Promise<{
    allowed: boolean; consumed: 'trial' | 'daily' | null; reason: string | null; quotaDay?: string; quotaMonth?: string
  }>
  refundAiAccess: (
    db: unknown, uid: string, consumed: 'trial' | 'daily' | null, keys?: { quotaDay?: string; quotaMonth?: string },
  ) => Promise<void>
}

type RpcResult = { data?: unknown; error?: unknown }
function fakeDb(handlers: Record<string, RpcResult | (() => never)>) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = []
  return {
    calls,
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args })
      const h = handlers[fn]
      if (typeof h === 'function') return h()
      return h ?? { data: null, error: { message: `unexpected rpc ${fn}` } }
    }),
  }
}

describe('checkAiAccess', () => {
  it('未登录：不放行且不发任何 RPC', async () => {
    const db = fakeDb({})
    expect(await checkAiAccess(db, null)).toEqual({ allowed: false, consumed: null, reason: 'login_required' })
    expect(db.calls).toHaveLength(0)
  })

  it('免费用户有试用余量：放行，扣次来源为 trial，不再计每日请求数', async () => {
    const db = fakeDb({ consume_ai_access: { data: { ok: true, tier: 'trial', used: 3, limit: 30 } } })
    expect(await checkAiAccess(db, 'u1')).toEqual({ allowed: true, consumed: 'trial', reason: null })
    expect(db.calls.map((c) => c.fn)).toEqual(['consume_ai_access'])
    expect(db.calls[0].args).toEqual({ p_uid: 'u1' })
  })

  it('免费用户试用用完：不放行', async () => {
    const db = fakeDb({ consume_ai_access: { data: { ok: false, tier: 'trial', reason: 'trial_exhausted' } } })
    expect(await checkAiAccess(db, 'u1')).toMatchObject({ allowed: false, consumed: null, reason: 'ai_trial_exhausted' })
  })

  it('封禁账号：不放行，原因单独给出，不再计每日次数', async () => {
    const db = fakeDb({ consume_ai_access: { data: { ok: false, tier: 'banned', reason: 'banned' } } })
    expect(await checkAiAccess(db, 'u1')).toEqual({ allowed: false, consumed: null, reason: 'account_banned' })
    expect(db.calls.map((c) => c.fn)).toEqual(['consume_ai_access'])
  })

  it('PRO：通过访问权后再计入每日请求数 ai.requests.daily', async () => {
    const db = fakeDb({
      consume_ai_access: { data: { ok: true, tier: 'pro' } },
      consume_daily_feature_quota: { data: { ok: true, limited: true, limit: 100 } },
    })
    expect(await checkAiAccess(db, 'u2')).toEqual({ allowed: true, consumed: 'daily', reason: null })
    expect(db.calls[1]).toEqual({ fn: 'consume_daily_feature_quota', args: { p_uid: 'u2', p_feature: 'ai.requests.daily', p_key_prefix: 'ai:req:' } })
  })

  it('PRO 当日次数用完：不放行（daily_exhausted）', async () => {
    const db = fakeDb({
      consume_ai_access: { data: { ok: true, tier: 'pro' } },
      consume_daily_feature_quota: { data: { ok: false, limited: true, limit: 100 } },
    })
    expect(await checkAiAccess(db, 'u2')).toMatchObject({ allowed: false, reason: 'daily_exhausted' })
  })

  it('PRO 本月次数用完：不放行（monthly_exhausted），不占任何额度', async () => {
    const db = fakeDb({
      consume_ai_access: { data: { ok: true, tier: 'pro' } },
      consume_daily_feature_quota: { data: { ok: false, limited: true, limit: 3000, scope: 'monthly' } },
    })
    expect(await checkAiAccess(db, 'u2')).toEqual({ allowed: false, consumed: null, reason: 'monthly_exhausted' })
  })

  it.each([
    ['访问权 RPC 报错', { consume_ai_access: { error: { message: 'db down' } } }],
    ['访问权 RPC 抛异常', { consume_ai_access: () => { throw new Error('boom') } }],
    ['PRO 每日额度 RPC 报错', { consume_ai_access: { data: { ok: true, tier: 'pro' } }, consume_daily_feature_quota: { error: { message: 'x' } } }],
  ])('%s → fail-closed（quota_unavailable），绝不放行', async (_name, handlers) => {
    const db = fakeDb(handlers as Record<string, RpcResult | (() => never)>)
    expect(await checkAiAccess(db, 'u1')).toMatchObject({ allowed: false, consumed: null, reason: 'quota_unavailable' })
  })
})

describe('refundAiAccess', () => {
  it('trial → refund_ai_trial；daily → refund_daily_feature_quota；null → 不发请求', async () => {
    const db = fakeDb({ refund_ai_trial: { data: null }, refund_daily_feature_quota: { data: null } })
    await refundAiAccess(db, 'u1', 'trial')
    await refundAiAccess(db, 'u1', 'daily')
    await refundAiAccess(db, 'u1', null)
    expect(db.calls).toEqual([
      { fn: 'refund_ai_trial', args: { p_uid: 'u1' } },
      { fn: 'refund_daily_feature_quota', args: { p_uid: 'u1', p_feature: 'ai.requests.daily' } },
    ])
  })

  it('跨零点：退还带回扣减当天的 day / month（不按退还时刻重算）', async () => {
    const db = fakeDb({
      consume_ai_access: { data: { ok: true, tier: 'pro' } },
      consume_daily_feature_quota: { data: { ok: true, limited: true, limit: 300, day: '2026-12-31', month: '2026-12' } },
      refund_daily_feature_quota: { data: true },
    })
    const access = await checkAiAccess(db, 'u9')
    expect(access).toMatchObject({ allowed: true, consumed: 'daily', quotaDay: '2026-12-31', quotaMonth: '2026-12' })
    await refundAiAccess(db, 'u9', access.consumed, access)
    expect(db.calls[db.calls.length - 1]).toEqual({
      fn: 'refund_daily_feature_quota',
      args: { p_uid: 'u9', p_feature: 'ai.requests.daily', p_day: '2026-12-31', p_month: '2026-12' },
    })
  })

  it('退还失败不抛出（不影响已返回给用户的结果）', async () => {
    const db = { rpc: vi.fn(async () => { throw new Error('network') }) }
    await expect(refundAiAccess(db, 'u1', 'trial')).resolves.toBeUndefined()
  })
})

describe('extractSkipsAi（只读网页不扣 AI 次数）', () => {
  const body = (o: unknown) => Buffer.from(JSON.stringify(o))
  it('extract 且 noAi:true 才跳过', () => {
    expect(extractSkipsAi('extract', body({ url: 'https://a.example', noAi: true }))).toBe(true)
    expect(extractSkipsAi('extract', body({ url: 'https://a.example' }))).toBe(false)
    expect(extractSkipsAi('extract', body({ noAi: 'true' }))).toBe(false)
  })
  it('candidates 带 noAi 也不跳过（纯 AI 能力照常鉴权）；空体 / 非 JSON 不跳过', () => {
    expect(extractSkipsAi('candidates', body({ noAi: true }))).toBe(false)
    expect(extractSkipsAi('extract', undefined)).toBe(false)
    expect(extractSkipsAi('extract', Buffer.from('{oops'))).toBe(false)
  })
})

describe('checkNotBanned（封禁 / 已注销账号）', () => {
  it('正常放行；封禁 403；查不了按不放行处理', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const db = fakeDb({ fn_assert_not_banned: { data: null, error: null } })
    expect(await checkNotBanned(db, 'u1')).toEqual({ ok: true })
    expect(db.calls).toEqual([{ fn: 'fn_assert_not_banned', args: { p_uid: 'u1' } }])
    expect(await checkNotBanned(fakeDb({ fn_assert_not_banned: { error: { message: 'account_banned' } } }), 'u1'))
      .toEqual({ ok: false, status: 403, error: 'account_banned' })
    expect(await checkNotBanned(fakeDb({ fn_assert_not_banned: { error: { message: 'timeout' } } }), 'u1')).toMatchObject({ ok: false, status: 503 })
    expect(await checkNotBanned(fakeDb({ fn_assert_not_banned: () => { throw new Error('network') } }), 'u1')).toMatchObject({ ok: false, status: 503 })
  })
})

describe('requestProblem（不合法的请求不占当天预算）', () => {
  const body = (o: unknown) => Buffer.from(JSON.stringify(o))
  it.each([
    ['candidates', 'GET', undefined, null, 405],
    ['extract', 'DELETE', undefined, 'https://a.example', 405],
    ['extract', 'POST', undefined, null, 400],
    ['extract', 'POST', Buffer.from('{oops'), null, 400],
    ['extract', 'POST', body(null), null, 400],
    ['extract', 'POST', body({ url: 1 }), null, 400],
    ['extract', 'POST', body({ url: 'ftp://a.example' }), null, 400],
    ['extract', 'POST', body({ url: 'https://' }), null, 400],
    ['extract', 'GET', undefined, null, 400],
    ['candidates', 'POST', body({ query: '没有类型' }), null, 400],
    ['candidates', 'POST', body({ type: 'x', query: 'a' }), null, 400],
    ['candidates', 'POST', body({ type: 'intent' }), null, 400],
    ['candidates', 'POST', body({ type: 'intent', query: ' `\u200b\u0000 ' }), null, 400],
  ])('%s %s 不合法', (action, method, raw, query, status) => {
    expect(requestProblem(action, method, raw, query)?.status).toBe(status)
  })
  it('合法请求放行', () => {
    expect(requestProblem('extract', 'POST', body({ url: ' https://a.example/x ' }), null)).toBeNull()
    expect(requestProblem('extract', 'GET', undefined, 'https://a.example')).toBeNull()
    expect(requestProblem('candidates', 'POST', body({ type: 'intent', query: '找网站' }), null)).toBeNull()
    expect(requestProblem('candidates', 'POST', body({ type: 'similar', targetUrl: 'https://a.example' }), null)).toBeNull()
  })
})

describe('openAccess（先查 AI 访问权，再扣当天预算）', () => {
  const spendOk = () => vi.fn(async () => ({ ok: true }))
  const exhausted = { consume_ai_access: { data: { ok: false } } }

  it('试用用完的账号请求 candidates：402，且不占当天预算', async () => {
    const spend = spendOk()
    expect(await openAccess({ db: fakeDb(exhausted), uid: 'u', action: 'candidates', skipsAi: false, spend }))
      .toEqual({ ok: false, status: 402, error: 'ai_trial_exhausted' })
    expect(spend).not.toHaveBeenCalled()
  })

  it('试用用完仍可读网页（extract）：照常扣预算并放行', async () => {
    const spend = spendOk()
    const r = await openAccess({ db: fakeDb(exhausted), uid: 'u', action: 'extract', skipsAi: false, spend })
    expect(r).toMatchObject({ ok: true, access: { allowed: false, reason: 'ai_trial_exhausted' } })
    expect(spend).toHaveBeenCalledTimes(1)
  })

  it('noAi：不碰 AI 次数，只扣预算', async () => {
    const db = fakeDb({})
    const spend = spendOk()
    expect((await openAccess({ db, uid: 'u', action: 'extract', skipsAi: true, spend })).ok).toBe(true)
    expect(db.calls).toHaveLength(0)
    expect(spend).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['预算用完', async () => ({ ok: false, status: 503, error: 'budget_exhausted' }), 'budget_exhausted'],
    ['扣预算出错', async () => { throw new Error('db down') }, 'quota_unavailable'],
  ])('%s：退回刚扣的试用次数', async (_n, spend, error) => {
    const db = fakeDb({ consume_ai_access: { data: { ok: true, tier: 'trial' } }, refund_ai_trial: { data: null } })
    expect(await openAccess({ db, uid: 'u', action: 'candidates', skipsAi: false, spend })).toEqual({ ok: false, status: 503, error })
    expect(db.calls.map((c) => c.fn)).toEqual(['consume_ai_access', 'refund_ai_trial'])
  })
})
