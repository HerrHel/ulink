/**
 * mimo-chat 按一次提问计次：真实函数代码 + 真实迁移 + 假上游，跑两个互不共享内存的函数实例。
 *
 * 旧缺陷（2026-12-25 线上实测）：「已扣过」只记在实例内存，并发请求分到不同实例时重复扣次。
 */
import type { PGlite } from '@electric-sql/pglite'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import Module, { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { makeUser, openDb, run, su } from './harness'

const FN_DIR = resolve(process.env.LV_MIMO_FN_DIR || 'cloudbase/functions/mimo-chat')
const require = createRequire(import.meta.url)
let db: PGlite
let upstream: Server
const instances: Server[] = []
let failWhen: (n: number) => boolean = () => false
let hits = 0

/** PGlite 单连接：每条 RPC 是独立事务，逐个排队执行 */
let queue: Promise<unknown> = Promise.resolve()
const rdb = {
  rpc(name: string, args: Record<string, unknown> = {}) {
    const keys = Object.keys(args)
    const sql = `SELECT ${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) AS v`
    const p = queue.then(async () => {
      const r = await run<{ v: unknown }>(db, 'service_role', null, sql, keys.map((k) => args[k]))
      return { data: r.rows[0]?.v ?? null, error: r.error?.message ?? null }
    })
    queue = p
    return p
  },
}

const M = Module as unknown as { _load: (r: string, ...rest: unknown[]) => unknown }
const originalLoad = M._load

/** 每次都清掉模块缓存重新加载，等于起一个新的函数实例 */
async function boot(): Promise<Server> {
  for (const k of Object.keys(require.cache)) if (k.startsWith(FN_DIR)) delete require.cache[k]
  const http = require('node:http') as typeof import('node:http')
  const create = http.createServer
  let server!: Server
  http.createServer = ((...a: Parameters<typeof create>) => {
    server = create(...a)
    const listen = server.listen.bind(server)
    server.listen = ((_port: unknown, cb?: () => void) => listen(0, '127.0.0.1', cb)) as never
    return server
  }) as typeof create
  try { require(resolve(FN_DIR, 'index.js')) } finally { http.createServer = create }
  if (!server.listening) await new Promise((r) => server.once('listening', r))
  return server
}

async function ask(inst: number, uid: string, turn: string) {
  const { port } = instances[inst].address() as AddressInfo
  const r = await fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${uid}`, 'content-type': 'application/json',
      origin: 'http://localhost:5173', 'x-ulink-turn-id': turn,
    },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], stream: true }),
  })
  return { status: r.status, body: await r.text() }
}

/** 与批量补齐相近的节奏：首批单独，随后三批并发，再两批 */
async function sixRequests(uid: string, turn: string) {
  const out = [await ask(0, uid, turn)]
  out.push(...await Promise.all([ask(0, uid, turn), ask(1, uid, turn), ask(1, uid, turn)]))
  out.push(...await Promise.all([ask(0, uid, turn), ask(1, uid, turn)]))
  return out.map((r) => r.status)
}

const used = async (uid: string) =>
  (await su<{ used: number }>(db, 'SELECT used FROM ai_trial_usage WHERE user_id = $1', [uid]))[0]?.used ?? 0
const counters = async (uid: string) =>
  (await su<{ count: number }>(db, `SELECT count FROM private.rate_limit_counters WHERE key LIKE 'feature:ai.requests.%:' || $1 || ':%'`, [uid])).map((r) => r.count)

beforeAll(async () => {
  db = await openDb()
  upstream = createServer((req, res) => {
    req.resume().on('end', () => {
      const bad = failWhen(++hits)
      setTimeout(() => {
        res.writeHead(bad ? 500 : 200, { 'content-type': bad ? 'application/json' : 'text/event-stream' })
        res.end(bad ? '{}' : 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n')
      }, 20)
    })
  })
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
  Object.assign(process.env, {
    CLOUDBASE_ENV_ID: 'test-env', CLOUDBASE_APIKEY: 'test', MIMO_API_KEY: 'test', BILLING_MODE: 'enforce',
    MIMO_BASE_URL: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
  })
  M._load = function (this: unknown, r: string, ...rest: unknown[]) {
    if (r === '@cloudbase/node-sdk') return { init: () => ({ rdb: () => rdb }) }
    if (r === './cb-auth.js') return { verifyCbToken: async (h: string) => ({ ok: true, uid: h.split(' ')[1] }) }
    return originalLoad.call(this, r, ...rest)
  }
  instances.push(await boot(), await boot())
})
afterAll(async () => {
  M._load = originalLoad
  for (const s of [...instances, upstream]) { s?.closeAllConnections(); s?.close() }
  await queue
  await db?.close()
})
beforeEach(() => { hits = 0; failWhen = () => false })

describe('mimo-chat 跨实例按一次提问计次', () => {
  it('免费用户：同一次提问的 6 个请求分到两个实例，只扣 1 次', async () => {
    await makeUser(db, 'm1')
    expect(await sixRequests('m1', 'turn-m1-0001')).toEqual([200, 200, 200, 200, 200, 200])
    expect(await used('m1')).toBe(1)
  })

  it('PRO：每日与每月各计 1 次，不动试用；月次数用完返回 429', async () => {
    await makeUser(db, 'm2')
    await su(db, `INSERT INTO entitlements (user_id, plan_id, status, expires_at) VALUES ('m2', 'plus_monthly', 'active', now() + interval '9 days')
                  ON CONFLICT (user_id) DO UPDATE SET plan_id = 'plus_monthly', status = 'active', expires_at = now() + interval '9 days'`)
    expect(await sixRequests('m2', 'turn-m2-0001')).toEqual([200, 200, 200, 200, 200, 200])
    expect(await counters('m2')).toEqual([1, 1])
    expect(await used('m2')).toBe(0)
    await su(db, `UPDATE private.rate_limit_counters SET count = 1000000 WHERE key LIKE 'feature:ai.requests.monthly:m2:%'`)
    const r = await ask(0, 'm2', 'turn-m2-0002')
    expect(r.status).toBe(429)
    expect(JSON.parse(r.body)).toMatchObject({ error: 'quota_exceeded', quota: 'ai.requests.monthly' })
  })

  it('上游全部失败：退还；只有一个失败：不退', async () => {
    await makeUser(db, 'm3')
    failWhen = () => true
    const bad = await Promise.all([ask(0, 'm3', 'turn-m3-0001'), ask(1, 'm3', 'turn-m3-0001')])
    expect(bad.every((r) => r.status >= 400)).toBe(true)
    await expect.poll(() => used('m3')).toBe(0)
    hits = 0
    failWhen = (n) => n === 1
    const mixed = await Promise.all([ask(0, 'm3', 'turn-m3-0002'), ask(1, 'm3', 'turn-m3-0002')])
    expect(mixed.filter((r) => r.status === 200)).toHaveLength(1)
    await expect.poll(async () => (await su<{ live: number }>(db, `SELECT live FROM private.ai_turn_charges WHERE uid = 'm3'`))[0]?.live).toBe(1)
    expect(await used('m3')).toBe(1)
  })

  it('次数用完：402，不请求上游', async () => {
    await makeUser(db, 'm4')
    await su(db, `INSERT INTO ai_trial_usage (user_id, used) VALUES ('m4', 10)`)
    const r = await ask(0, 'm4', 'turn-m4-0001')
    expect(r.status).toBe(402)
    expect(JSON.parse(r.body)).toMatchObject({ error: 'ai_trial_exhausted', limit: 10 })
    expect(hits).toBe(0)
  })
})
