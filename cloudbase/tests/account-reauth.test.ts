/**
 * 注销再验证（account 云函数）：没有本人邮箱验证码，任何请求都碰不到数据。
 */
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ORIGIN = 'https://ulink.test'
type J = Record<string, unknown>
let server: Server
let base = ''
let limited = ''
let deletable = true
const rpc = vi.fn(async (name: string, args: J): Promise<{ data: unknown; error: unknown }> => {
  if (name === 'consume_rate_limit') return { data: !limited || !String(args.p_key).startsWith(limited), error: null }
  if (name === 'closed_account_deletable') return { data: deletable, error: null }
  return { data: name === 'purge_user_data' ? { ok: true } : [], error: null }
})
const deleteAccount = vi.fn(async () => {})
const gateway = {
  sendCode: vi.fn(async () => 'vid'),
  verifyOwner: vi.fn(async (_e: string, _i: string, c: string) => (c === '111111' ? { uid: 'u1', deleteAccount } : c === '222222' ? { uid: 'other', deleteAccount } : null)),
}

beforeEach(async () => {
  vi.clearAllMocks()
  limited = ''
  deletable = true
  vi.stubEnv('CLOUDBASE_ENV_ID', 'env')
  vi.stubEnv('CLOUDBASE_APIKEY', 'k')
  vi.stubEnv('ALLOWED_ORIGINS', ORIGIN)
  vi.resetModules()
  // @ts-expect-error 云函数为 CJS，无类型声明
  const { createServer } = await import('../functions/account/index.js')
  server = createServer({
    verify: async (h: string) => (h === 'Bearer good' ? { ok: true, uid: 'u1' } : { ok: false }),
    gateway,
    app: () => ({ rdb: () => ({ rpc }) }),
  })
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  await new Promise((r) => { server.close(r) })
  vi.unstubAllEnvs()
})

async function call(body: J, token = 'good') {
  const r = await fetch(base, {
    method: 'POST', body: JSON.stringify(body),
    headers: { Origin: ORIGIN, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  })
  return { status: r.status, body: await r.json() as J }
}
const purged = () => rpc.mock.calls.some(([n]) => n === 'purge_user_data' || n === 'list_user_image_paths')
const proof = { email: 'a@b.test', verificationId: 'vid', code: '111111' }

describe('注销再验证', () => {
  it.each([{}, { ...proof, code: '' }, { ...proof, verificationId: undefined }, { ...proof, code: 123456 }])('只有登录令牌、缺验证码：拒绝 %#', async (p) => {
    expect(await call({ action: 'purge', ...p })).toEqual({ status: 403, body: { error: 'reauth_required' } })
    expect(purged()).toBe(false)
  })

  it('验证码不对，或是别的账号的验证码：拒绝', async () => {
    for (const code of ['999999', '222222']) {
      expect(await call({ action: 'purge', ...proof, code })).toEqual({ status: 403, body: { error: 'code_invalid' } })
    }
    expect(purged()).toBe(false)
    expect(deleteAccount).not.toHaveBeenCalled()
  })

  it('验证服务故障、限流：都不放行', async () => {
    gateway.verifyOwner.mockRejectedValueOnce(new Error('verify code: 500'))
    expect((await call({ action: 'purge', ...proof })).status).toBe(503)
    limited = 'acct-close:verify:u1'
    gateway.verifyOwner.mockClear()
    expect((await call({ action: 'purge', ...proof })).status).toBe(429)
    expect(gateway.verifyOwner).not.toHaveBeenCalled()
    rpc.mockResolvedValueOnce({ data: null, error: 'down' })
    expect((await call({ action: 'purge', ...proof })).status).toBe(503)
    expect(purged()).toBe(false)
  })

  it('本人验证码正确：清除令牌对应账号的数据', async () => {
    const r = await call({ action: 'purge', ...proof })
    expect(r).toMatchObject({ status: 200, body: { ok: true, dataDeleted: true } })
    expect(rpc).toHaveBeenCalledWith('purge_user_data', { p_uid: 'u1' })
  })

  it('清完数据才删登录账号；清数据失败就不删，让用户能重试', async () => {
    expect((await call({ action: 'purge', ...proof })).body.accountPendingDeletion).toBe(false)
    expect(deleteAccount).toHaveBeenCalledTimes(1)
    const order = rpc.mock.invocationCallOrder[rpc.mock.calls.findIndex(([n]) => n === 'purge_user_data')]
    expect(order).toBeLessThan(deleteAccount.mock.invocationCallOrder[0])
    deleteAccount.mockClear()
    const real = rpc.getMockImplementation()!
    rpc.mockImplementation(async (n, a) => (n === 'purge_user_data' ? { data: null, error: 'down' } : real(n, a)))
    expect((await call({ action: 'purge', ...proof })).status).toBe(503)
    expect(deleteAccount).not.toHaveBeenCalled()
    rpc.mockImplementation(real)
  })

  it('封禁中的不删登录账号；删除出错时注销仍算成功，标为待人工删除', async () => {
    deletable = false
    expect((await call({ action: 'purge', ...proof })).body).toMatchObject({ ok: true, accountPendingDeletion: true })
    expect(deleteAccount).not.toHaveBeenCalled()
    deletable = true
    deleteAccount.mockRejectedValueOnce(new Error('sudo: 403'))
    expect((await call({ action: 'purge', ...proof })).body).toMatchObject({ ok: true, dataDeleted: true, accountPendingDeletion: true })
  })

  it('备份分批清理：清到没有为止；清理失败不影响注销结果', async () => {
    const steps = () => rpc.mock.calls.filter(([n]) => n === 'purge_backup_step').length
    const real = rpc.getMockImplementation()!
    rpc.mockImplementation(async (n, a) => (n === 'purge_backup_step' ? { data: { more: steps() < 3 }, error: null } : real(n, a)))
    expect((await call({ action: 'purge', ...proof })).status).toBe(200)
    expect(steps()).toBe(3)
    rpc.mockImplementation(async (n, a) => (n === 'purge_backup_step' ? { data: null, error: 'down' } : real(n, a)))
    expect(await call({ action: 'purge', ...proof })).toMatchObject({ status: 200, body: { ok: true, dataDeleted: true } })
    rpc.mockImplementation(real)
  })

  it('发验证码：要登录、限次数、失败如实报告', async () => {
    const ask = { action: 'purge_code', email: 'a@b.test' }
    expect(await call(ask)).toEqual({ status: 200, body: { ok: true, verificationId: 'vid' } })
    expect((await call(ask, 'bad')).status).toBe(401)
    expect((await call({ ...ask, email: 'x' })).status).toBe(400)
    gateway.sendCode.mockRejectedValueOnce(new Error('send code: 429'))
    expect((await call(ask)).status).toBe(503)
    gateway.sendCode.mockClear()
    limited = 'acct-close:send:u1'
    expect((await call(ask)).status).toBe(429)
    expect(gateway.sendCode).not.toHaveBeenCalled()
    expect(purged()).toBe(false)
  })
})
