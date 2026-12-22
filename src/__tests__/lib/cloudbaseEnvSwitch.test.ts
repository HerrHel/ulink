/**
 * cloudbaseEnvSwitch — 数据访问真源契约（CloudBase 唯一后端）
 *
 * 背景（审计 #25）：多数用例整体 vi.mock('lib/cloudbase.js') / vi.mock('lib/dbApi.js')，
 * 「dbFrom / dbRpc 真的落到 CloudBase rdb、云函数基址真的按 env 拼」没有任何不被 mock 掩盖的断言。
 * 本文件**不 mock** lib/cloudbase.js / lib/dbApi.js，只把云 SDK 底座（@cloudbase/js-sdk）换成 fake。
 *
 * 2026-11-29（Supabase 退役 P3-f，docs/SUPABASE_RETIREMENT.md）：VITE_BACKEND 开关与
 * isCloudBaseBackend() 已删除，原「两种形态断言方向相反」的开关契约随之改为只锁 CloudBase 路径。
 * 文件名沿用历史名，便于追溯。
 */
import { describe, it, expect, vi } from 'vitest'

// vi.mock 工厂被提升到 import 之前，不能引用外层变量；fake 经 vi.hoisted 暴露。
// builder 打上 marker，供 dbFrom/dbRpc 断言「拿到的是 rdb 那份」。
const fake = vi.hoisted(() => {
  const marker = Symbol('cb-rdb-builder')
  const calls: Array<{ method: string; args?: unknown }> = []
  const state = {
    marker,
    calls,
    result: { data: null, error: null } as unknown,
    init: vi.fn(() => ({ rdb: () => db })),
  }
  // 与真实 rdb 一样可链式、可 await
  const builder: Record<PropertyKey, unknown> = { marker }
  for (const m of ['select', 'eq', 'limit']) {
    builder[m] = (...args: unknown[]) => { calls.push({ method: m, args }); return builder }
  }
  builder.then = (ok: (v: unknown) => unknown) => Promise.resolve(state.result).then(ok)
  const db = {
    from(...args: unknown[]) { calls.push({ method: 'from', args }); return builder },
    rpc(...args: unknown[]) { calls.push({ method: 'rpc', args }); return builder },
  }
  return state
})

vi.mock('@cloudbase/js-sdk/app', () => ({ default: { init: fake.init } }))
vi.mock('@cloudbase/js-sdk/auth', () => ({ registerAuth: vi.fn() }))
vi.mock('@cloudbase/js-sdk/storage', () => ({ registerStorage: vi.fn() }))
vi.mock('@cloudbase/js-sdk/mysql', () => ({ registerMySQL: vi.fn() }))

// vi.mock 提升语义：下面两个被测模块的 import 会被 vitest 转换器排在 mock 之后执行
import { edgeFnUrl, getCbFnBase } from '../../lib/cloudbase.js'
import { dbFrom, dbRpc } from '../../lib/dbApi.js'

describe('数据访问真源契约（CloudBase）', () => {
  it('edgeFnUrl 按云函数基址拼 <base>/<name>', () => {
    // vitest 配置显式钉了基址，不受本地 .env 泄漏影响
    expect(getCbFnBase()).toBe('https://test.ulink.ren')
    expect(edgeFnUrl('pay')).toBe('https://test.ulink.ren/pay')
  })

  it('SDK 未加载时先记下链式调用，await 时加载并按原顺序落到 rdb', async () => {
    fake.result = { data: [{ id: 'b1' }], error: null }
    const q = dbFrom('bookmarks').select('*').eq('user_id', 'u1').limit(5)
    // 只构造查询不触发加载
    expect(fake.init).not.toHaveBeenCalled()
    const res = await q
    expect(res.data).toEqual([{ id: 'b1' }])
    expect(fake.calls).toEqual([
      { method: 'from', args: ['bookmarks'] },
      { method: 'select', args: ['*'] },
      { method: 'eq', args: ['user_id', 'u1'] },
      { method: 'limit', args: [5] },
    ])
    // init 收到测试配置注入的 envId / publishable key
    expect(fake.init).toHaveBeenCalledWith(
      expect.objectContaining({ env: 'test-env', accessKey: expect.any(String), auth: { detectSessionInUrl: true } }),
    )
  })

  it('SDK 已就绪后 dbFrom/dbRpc 直接返回 rdb builder，且只初始化一次', () => {
    const from = dbFrom('bookmarks') as unknown as Record<PropertyKey, unknown>
    const rpc = dbRpc('get_share_secret', { sid: 's1' }) as unknown as Record<PropertyKey, unknown>
    expect(from.marker).toBe(fake.marker)
    expect(rpc.marker).toBe(fake.marker)
    expect(fake.calls).toContainEqual({ method: 'rpc', args: ['get_share_secret', { sid: 's1' }] })
    // 每个用例前调用记录会被清空：上一条已初始化过，这里不应再初始化
    expect(fake.init).not.toHaveBeenCalled()
  })
})
