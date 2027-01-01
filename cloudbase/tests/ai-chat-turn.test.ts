/**
 * ai-chat 按一次提问计次：真实函数代码 + 真实迁移 + 假上游，跑两个互不共享内存的函数实例。
 *
 * 旧缺陷（2026-12-25 线上实测）：「已扣过」只记在实例内存，并发请求分到不同实例时重复扣次。
 */
import type { PGlite } from '@electric-sql/pglite'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import Module, { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { enrichPrompt } from '../../src/contracts/aiHelperPrompts/index'
import { allowFailureLog, anonymousId, describeFailure } from '../_shared/chat-failure'
import { makeUser, openDb, run, su } from './harness'

const FN_DIR = resolve(process.env.LV_CHAT_FN_DIR || 'cloudbase/functions/ai-chat')
const require = createRequire(import.meta.url)
let db: PGlite
let upstream: Server
const instances: Server[] = []
let failWhen: (n: number) => boolean = () => false
let hits = 0
/** 设置后改为逐帧吐这些 SSE 数据，最后一帧之后隔 200ms 才结束（留出中途断开的窗口） */
let frames: string[] | null = null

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
    // 与真实 SDK 一致：只有 then，没有 catch / finally
    return { then: p.then.bind(p) }
  },
  from: (table: string) => ({
    insert(row: Record<string, unknown>) {
      const keys = Object.keys(row)
      const sql = `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`
      const p = queue.then(async () => ({ error: (await run(db, 'service_role', null, sql, keys.map((k) => row[k]))).error?.message ?? null }))
      queue = p
      return { then: p.then.bind(p) }
    },
  }),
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

const CHAT = { messages: [{ role: 'user', content: 'hi' }], stream: true }
const batch = (n: number) => ({
  messages: [{ role: 'system', content: enrichPrompt({ notes: true, tags: true }, [], true) }, { role: 'user', content: `第 ${n} 批` }],
  stream: false,
})

async function ask(inst: number, uid: string, turn: string, body: object = CHAT) {
  const { port } = instances[inst].address() as AddressInfo
  const r = await fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${uid}`, 'content-type': 'application/json',
      origin: 'http://localhost:5173', 'x-ulink-turn-id': turn,
    },
    body: JSON.stringify(body),
  })
  return { status: r.status, body: await r.text() }
}

/** 与批量补齐相近的节奏：首批单独，随后三批并发，再两批 */
async function sixRequests(uid: string, turn: string) {
  const out = [await ask(0, uid, turn, batch(1))]
  out.push(...await Promise.all([ask(0, uid, turn, batch(2)), ask(1, uid, turn, batch(3)), ask(1, uid, turn, batch(4))]))
  out.push(...await Promise.all([ask(0, uid, turn, batch(5)), ask(1, uid, turn, batch(6))]))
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
      if (frames) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        for (const f of frames) res.write(`data: ${f}\n\n`)
        setTimeout(() => res.end('data: [DONE]\n\n'), 200)
        return
      }
      setTimeout(() => {
        res.writeHead(bad ? 500 : 200, { 'content-type': bad ? 'application/json' : 'text/event-stream' })
        res.end(bad ? '{}' : 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n')
      }, 20)
    })
  })
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
  Object.assign(process.env, {
    CLOUDBASE_ENV_ID: 'test-env', CLOUDBASE_APIKEY: 'test', LLM_API_KEY: 'test', BILLING_MODE: 'enforce',
    LLM_BASE_URL: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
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
beforeEach(() => { hits = 0; failWhen = () => false; frames = null })

describe('ai-chat 跨实例按一次提问计次', () => {
  it('免费用户：同一次提问的 6 个请求分到两个实例，只扣 1 次', async () => {
    await makeUser(db, 'm1')
    expect(await sixRequests('m1', 'turn-m1-0001')).toEqual([200, 200, 200, 200, 200, 200])
    expect(await used('m1')).toBe(1)
  })

  it('同一标识下换了问题：重新扣次；续轮不扣', async () => {
    await makeUser(db, 'm1b')
    const chat = (...m: object[]) => ({ messages: m, stream: true })
    const q = { role: 'user', content: '问题一' }
    await ask(0, 'm1b', 'turn-m1b-001', chat(q))
    await ask(1, 'm1b', 'turn-m1b-001', chat(q, { role: 'assistant', content: '', tool_calls: [] }, { role: 'tool', tool_call_id: 'c', content: '结果' }))
    expect(await used('m1b')).toBe(1)
    await ask(1, 'm1b', 'turn-m1b-001', chat({ role: 'user', content: '问题二' }))
    expect(await used('m1b')).toBe(2)
  })

  it('封禁账号：返回 403 和说明，不调用上游、不扣次数', async () => {
    await makeUser(db, 'm-ban')
    await su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ('m-ban', now() + interval '1 day')
                  ON CONFLICT (user_id) DO UPDATE SET banned_until = EXCLUDED.banned_until`)
    const r = await ask(0, 'm-ban', 'turn-mban-001')
    expect(r.status).toBe(403)
    expect(JSON.parse(r.body)).toMatchObject({ error: 'account_banned' })
    expect(hits).toBe(0)
    expect(await used('m-ban')).toBe(0)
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

/** 与 MiMo 真实返回同形的一帧（外壳约 300 字节，正文只有几个字） */
const frame = (delta: Record<string, unknown>) => JSON.stringify({
  id: 'f'.repeat(98), created: 1798280496, model: 'mimo-v2.6-flash', object: 'chat.completion.chunk',
  choices: [{ delta: { content: null, role: null, tool_calls: null, reasoning_content: null, ...delta }, finish_reason: null, index: 0, logprobs: null }],
})
const usageFrame = (prompt: number, completion: number) =>
  JSON.stringify({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } })

/** 收到指定内容（或响应头）后立刻断开 */
function askAndAbort(uid: string, turn: string, until: string | null) {
  const { port } = instances[0].address() as AddressInfo
  return new Promise<void>((done) => {
    const r = request({
      host: '127.0.0.1', port, method: 'POST',
      headers: { authorization: `Bearer ${uid}`, 'content-type': 'application/json', origin: 'http://localhost:5173', 'x-ulink-turn-id': turn },
    }, (res) => {
      let got = ''
      const stop = () => { r.destroy(); done() }
      if (until === null) { stop(); return }
      res.on('data', (c) => { got += c; if (got.includes(until)) stop() })
      res.on('error', () => {})
    })
    r.on('error', () => {})
    r.end(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], stream: true }))
  })
}

const makePro = async (uid: string) => {
  await makeUser(db, uid)
  await su(db, `INSERT INTO entitlements (user_id, plan_id, status, expires_at) VALUES ($1, 'plus_monthly', 'active', now() + interval '9 days')
                ON CONFLICT (user_id) DO UPDATE SET plan_id = 'plus_monthly', status = 'active', expires_at = now() + interval '9 days'`, [uid])
}
/** 还没失败的请求数；全部退还后登记行会被删掉 */
const live = async (uid: string) => (await su<{ live: number }>(db, 'SELECT live FROM private.ai_turn_charges WHERE uid = $1', [uid]))[0]?.live
const tokens = async (uid: string) => {
  const [r] = await su<{ n: string; settled: number }>(db, `SELECT sum(amount) AS n, count(*) FILTER (WHERE kind = 'settle')::int AS settled
    FROM usage_ledger WHERE user_id = $1 AND metric = 'ai.tokens.monthly'`, [uid])
  return r.settled ? Number(r.n) : null
}

describe('用户中途断开', () => {
  it('免费：收到内容后断开照样算 1 次；一个字都没收到才退还', async () => {
    await makeUser(db, 'd1')
    frames = [frame({ content: '第一段' }), frame({ content: '第二段' })]
    await askAndAbort('d1', 'turn-d1-0001', '第二段')
    await new Promise((r) => setTimeout(r, 300))
    await queue
    expect(await used('d1')).toBe(1)

    frames = [frame({ role: 'assistant', content: '' })]
    await askAndAbort('d1', 'turn-d1-0002', null)
    await expect.poll(() => su(db, `SELECT live FROM private.ai_turn_charges WHERE uid = 'd1' ORDER BY live`)).toEqual([{ live: 1 }])
    expect(await used('d1')).toBe(1)
  })

  it('PRO 同口径：没收到内容退还每日与每月次数，收到内容不退', async () => {
    await makePro('d2')
    frames = [frame({ role: 'assistant', content: '' })]
    await askAndAbort('d2', 'turn-d2-0001', null)
    await expect.poll(() => live('d2')).toBeUndefined()
    expect(await counters('d2')).toEqual([0, 0])
    frames = [frame({ reasoning_content: '思考' }), frame({ content: '回答' })]
    await askAndAbort('d2', 'turn-d2-0002', '回答')
    await new Promise((r) => setTimeout(r, 300))
    await queue
    expect(await counters('d2')).toEqual([1, 1])
  })
})

describe('没成功的请求记到后台「报错」', () => {
  const logs = (uid: string) => su<{ message: string; stack: string }>(db, `SELECT message, stack FROM error_logs WHERE component = 'ai-chat' AND user_id = $1 ORDER BY id`, [anonymousId(uid)])
  const settle = async () => { await new Promise((r) => setTimeout(r, 200)); await queue }

  it('模型服务报错：记下原因与步骤，不含账号和提问内容', async () => {
    await makeUser(db, 'f1')
    failWhen = () => true
    expect((await ask(0, 'f1', 'turn-f1-0001', { messages: [{ role: 'user', content: '我的秘密问题' }], stream: true })).status).toBe(502)
    await settle()
    const rows = await logs('f1')
    expect(rows).toHaveLength(1)
    expect(rows[0].message).toBe('[AI] 没有完成：模型服务拒绝（upstream_non_2xx），停在「等待模型回答」')
    expect(rows[0].stack).toContain('模型服务 500')
    const all = JSON.stringify(await su(db, `SELECT * FROM error_logs WHERE component = 'ai-chat'`))
    expect(all).not.toContain('秘密')
    expect(all).not.toContain('"f1"')
  })

  it('还没扣次数就断开：记下停在哪一步', async () => {
    await makeUser(db, 'f2')
    let release!: () => void
    queue = queue.then(() => new Promise<void>((r) => { release = r })) // 数据库变慢，用户等不及
    const { port } = instances[0].address() as AddressInfo
    const c = request({ port, host: '127.0.0.1', method: 'POST', headers: { authorization: 'Bearer f2', 'content-type': 'application/json', 'x-ulink-turn-id': 'turn-f2-0001' } })
    c.on('error', () => {})
    c.end(JSON.stringify(CHAT))
    await new Promise((r) => setTimeout(r, 150))
    c.destroy()
    await new Promise((r) => setTimeout(r, 100))
    release()
    await expect.poll(async () => (await logs('f2')).map((r) => r.message)).toEqual(['[AI] 没有完成：用户停止或网络断开（client_disconnect），停在「检查请求频率」'])
    expect(await used('f2')).toBe(0)
  })

  it('请求格式不对要记；成功、次数用完不记', async () => {
    for (const u of ['f3', 'f4', 'f5']) await makeUser(db, u)
    expect((await ask(0, 'f3', 'turn-f3-0001', { messages: [] })).status).toBe(400)
    await su(db, `INSERT INTO ai_trial_usage (user_id, used) VALUES ('f4', 10)`)
    expect((await ask(0, 'f4', 'turn-f4-0001')).status).toBe(402)
    expect((await ask(0, 'f5', 'turn-f5-0001')).status).toBe(200)
    await settle()
    expect((await logs('f3')).map((r) => r.message)).toEqual(['[AI] 没有完成：请求被拒（messages must be a non-empty array），停在「读取请求」'])
    expect(await logs('f4')).toEqual([])
    expect(await logs('f5')).toEqual([])
  })

  it('同一账号反复失败：10 分钟内最多 10 条；看到内容后自己停下不算', () => {
    expect(Array.from({ length: 12 }, () => allowFailureLog('f6', 1000)).filter(Boolean)).toHaveLength(10)
    expect(allowFailureLog('f6', 1000 + 600_000)).toBe(true)
    expect(describeFailure({ stage: '接收回答', errorKind: null, status: 200, clientAborted: true, outChars: 5, elapsedMs: 1 })).toBeNull()
  })
})

describe('PRO 月度 token 计量', () => {
  it('按模型返回的真实用量结算，不把 SSE 外壳算进去', async () => {
    await makePro('k1')
    frames = [...Array.from({ length: 100 }, () => frame({ content: '好的' })), usageFrame(11, 100)]
    expect((await ask(0, 'k1', 'turn-k1-0001')).status).toBe(200)
    await expect.poll(() => tokens('k1')).toBe(111)
  })

  it('没等到用量就断开：按实际收到的文字估算', async () => {
    await makePro('k2')
    frames = Array.from({ length: 100 }, (_, i) => frame({ content: i === 99 ? '完了' : '好的' }))
    await askAndAbort('k2', 'turn-k2-0001', '完了')
    await expect.poll(() => tokens('k2')).toBe(101) // 输入 2 字 + 输出 200 字，折半
  })
})
