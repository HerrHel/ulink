/**
 * share-ssr 分享密码门：免费尝试用完后改为要求 PoW 通行证（P-4，2026-12-01）
 *
 * 锁住的契约：
 *   1. 免费额度（同一分享 30 次 / 10 分钟，与 IP 无关）内，密码错 401、对 302 解锁；
 *   2. 免费额度用完后**不锁门**：不带通行证 → 428 + 带解题脚本的密码门（真实访客仍可进入）；
 *   3. 带有效 share-pass 通行证 + 正确密码 → 302 解锁；
 *   4. 别的 scope 的通行证 / 伪造通行证 → 428；一张通行证最多试 3 次，第 4 次 → 428。
 *
 * 做法同 share-ssr-go.test.ts：子进程真实启动 index.js，-r 预加载假 SDK；
 * FAKE_RATE_LIMIT=1 让 consume_rate_limit 用进程内计数。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { mintPass, readPassSecrets, type PassSecrets } from '../../cloudbase/_shared/abuse-guard'

const require = createRequire(import.meta.url)
const ROOT = resolve(__dirname, '../..')
const FN_DIR = resolve(ROOT, 'cloudbase/functions/share-ssr')
const ENTRY = resolve(FN_DIR, 'index.js')
const FAKE_SDK = resolve(__dirname, 'helpers/share-ssr-fake-sdk.cjs')
const { hashPassword } = require(resolve(FN_DIR, 'share-lock.js')) as { hashPassword: (p: string) => string }

const GID = 'gatetest01'
const PASSWORD = 'correct-horse-9'
const ABUSE_SECRET = 'q'.repeat(48)
const secrets = readPassSecrets({ ABUSE_PASS_SECRET: ABUSE_SECRET }) as PassSecrets

let child: ChildProcess
let base = ''
let stdout = ''
let ipSeq = 0

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const srv = createServer()
    srv.once('error', fail)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => done(port))
    })
  })
}

/** 每次换一个伪造 IP：模拟攻击者绕过 (gid, IP) 层，只剩与 IP 无关的分享级额度在起作用 */
function submit(password: string, pass?: string) {
  ipSeq += 1
  const body = new URLSearchParams({ password, ...(pass ? { pass } : {}) })
  return fetch(`${base}/s/${GID}`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-real-ip': `203.0.113.${ipSeq % 250}`,
      'user-agent': 'Mozilla/5.0 Chrome/131.0',
      // 不留 keep-alive 连接：子进程结束时残留的连接在 Windows 上可能让测试 worker 异常退出
      connection: 'close',
    },
    body: body.toString(),
  })
}

beforeAll(async () => {
  const port = await freePort()
  child = spawn(process.execPath, ['-r', FAKE_SDK, ENTRY], {
    cwd: FN_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      CLOUDBASE_ENV_ID: 'test-env',
      CLOUDBASE_APIKEY: 'test-key',
      APP_ORIGIN: 'https://ulink.ren',
      SHARE_LOCK_SECRET: 's'.repeat(48),
      IP_HASH_SALT: 'test-salt',
      ABUSE_PASS_SECRET: ABUSE_SECRET,
      FAKE_RATE_LIMIT: '1',
      FAKE_RPC: JSON.stringify({
        get_share_secret: { [GID]: { has_password: true, password_hash: hashPassword(PASSWORD) } },
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (d) => (stdout += String(d)))
  await new Promise<void>((done, fail) => {
    const timer = setTimeout(() => fail(new Error('share-ssr 子进程 10s 内未就绪')), 10_000)
    child.stdout?.on('data', () => {
      if (stdout.includes('listening')) {
        clearTimeout(timer)
        done()
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      fail(new Error(`share-ssr 子进程提前退出，code=${code}`))
    })
  })
  base = `http://127.0.0.1:${port}`
}, 15_000)

afterAll(async () => {
  if (!child || child.exitCode !== null) return
  // 等子进程真正退出再结束，避免 worker 退出时还有未关闭的句柄
  await new Promise<void>((done) => {
    child.once('exit', () => done())
    child.kill()
    setTimeout(done, 3000)
  })
})

describe('share-ssr 密码门 PoW', () => {
  it('免费额度内：错密码 401，对密码 302 并下发票据', async () => {
    const bad = await submit('wrong-password')
    expect(bad.status).toBe(401)
    const ok = await submit(PASSWORD)
    expect(ok.status).toBe(302)
    expect(ok.headers.get('set-cookie') || '').toMatch(/./)
  })

  it('免费额度用完：不锁门，返回 428 + 带解题脚本的密码门', async () => {
    // 前一个用例已用 2 次，再刷满到 30
    for (let i = 0; i < 28; i++) {
      const r = await submit('wrong-password')
      expect(r.status).toBe(401)
    }
    const r = await submit(PASSWORD)
    expect(r.status).toBe(428)
    expect(r.headers.get('cache-control')).toBe('no-store')
    const html = await r.text()
    expect(html).toContain('data-pow="1"')
    expect(html).toContain('lvSha256Hex')
  }, 30_000)

  it('带有效通行证 + 正确密码 → 302 解锁', async () => {
    const { pass } = mintPass(secrets, 'share-pass')
    const r = await submit(PASSWORD, pass)
    expect(r.status).toBe(302)
  })

  it('别的 scope / 伪造的通行证 → 428', async () => {
    expect((await submit(PASSWORD, mintPass(secrets, 'check-link').pass)).status).toBe(428)
    expect((await submit(PASSWORD, 'v1.abc.' + '0'.repeat(64))).status).toBe(428)
  })

  it('一张通行证最多试 3 次，第 4 次 → 428', async () => {
    const { pass } = mintPass(secrets, 'share-pass')
    for (let i = 0; i < 3; i++) expect((await submit('wrong-password', pass)).status).toBe(401)
    expect((await submit('wrong-password', pass)).status).toBe(428)
  })
})
