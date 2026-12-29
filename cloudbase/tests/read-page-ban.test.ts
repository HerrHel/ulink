/** read-page：封禁中 / 已注销的账号不抓网页、不耗当天额度；查不到封禁状态时不放行 */
import http from 'node:http'
import Module, { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const M = Module as unknown as { _load: (id: string, ...rest: unknown[]) => unknown }
const load = M._load
let server: http.Server
let banError: { message: string } | null = null
const fetchPage = vi.fn(async () => ({ body: Buffer.from('<p>正文</p>'), type: 'text/html' }))
const budget = vi.fn(async () => 'ok')
const rpc = vi.fn(async (name: string) => (name === 'fn_assert_not_banned' ? { data: null, error: banError } : { data: true, error: null }))

beforeAll(async () => {
  vi.stubEnv('CLOUDBASE_ENV_ID', 'e')
  vi.stubEnv('CLOUDBASE_APIKEY', 'k')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  // 函数首次用到数据库时才加载 SDK，所以替换要保留到测试结束
  M._load = function (id, ...rest) {
    if (id === '@cloudbase/node-sdk') return { init: () => ({ rdb: () => ({ rpc }) }) }
    if (id === './cb-auth.js') return { verifyCbToken: async () => ({ ok: true, uid: 'u1' }) }
    if (id === './page-fetch.js') return { ...(load.call(this, id, ...rest) as object), fetchPage }
    if (id === './daily-budget.js') return { ...(load.call(this, id, ...rest) as object), consumeDailyBudget: budget }
    return load.call(this, id, ...rest)
  }
  // 函数加载时就会监听固定端口：截住 listen，换成随机端口
  const spy = vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server) { server = this; return this })
  try { require('../functions/read-page/index.js') } finally { spy.mockRestore() }
  await new Promise<void>((ok) => { server.listen(0, '127.0.0.1', ok) })
})
afterAll(() => {
  M._load = load
  server.closeAllConnections()
  server.close()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})
beforeEach(() => { fetchPage.mockClear(); budget.mockClear() })

const read = async () => {
  const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
    method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://a.test/' }),
  })
  return { status: r.status, body: await r.json() as { error?: string } }
}

it.each([
  ['封禁中', 'account_banned_until_2027-01-01 00:00', 403, 'account_banned'],
  ['已注销', 'account_banned_closed', 403, 'account_banned'],
  ['封禁状态查不到', 'connection reset', 503, 'Service temporarily unavailable'],
])('%s：不抓网页', async (_n, message, status, error) => {
  banError = { message }
  expect(await read()).toEqual({ status, body: { error } })
  expect(rpc).toHaveBeenCalledWith('fn_assert_not_banned', { p_uid: 'u1' })
  expect(fetchPage).not.toHaveBeenCalled()
  expect(budget).not.toHaveBeenCalled()
})

it('正常账号照常读取', async () => {
  banError = null
  expect((await read()).status).toBe(200)
  expect(fetchPage).toHaveBeenCalledOnce()
})
