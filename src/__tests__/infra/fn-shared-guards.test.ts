/**
 * 云函数共享模块单测（2026-12-01）：全局日预算 / 客户端 IP 弱信号 / 海外探针签名
 * 真源：cloudbase/_shared/daily-budget.ts、cloudbase/_shared/weak-ip.ts、functions/_lib/probe-sign.ts
 */
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  BUDGET_EXHAUSTED_BODY,
  consumeDailyBudget,
  readDailyBudget,
  shanghaiDay,
  type BudgetDb,
} from '../../../cloudbase/_shared/daily-budget'
import { weakClientIp, weakIpHash } from '../../../cloudbase/_shared/weak-ip'
import {
  buildSignedProbeUrl,
  isProbeSecretUsable,
  verifyProbeSignature,
} from '../../../functions/_lib/probe-sign'

function memoryDb(opts: { failRpc?: boolean } = {}) {
  const counts = new Map<string, number>()
  const inserts: Record<string, unknown>[] = []
  const db: BudgetDb = {
    rpc: vi.fn(async (_name: string, args: Record<string, unknown>) => {
      if (opts.failRpc) return { data: null, error: { message: 'boom' } }
      const key = String(args.p_key)
      const n = (counts.get(key) || 0) + 1
      counts.set(key, n)
      // 与线上一致：拒绝时 data 是 {} 而非 false
      return { data: n <= Number(args.p_limit) ? true : {}, error: null }
    }),
    from: () => ({
      insert: async (row: Record<string, unknown>) => {
        inserts.push(row)
        return { error: null }
      },
    }),
  }
  return { db, counts, inserts }
}

describe('全局日预算', () => {
  it('readDailyBudget：未配置用默认，非法值按默认，0 / 负数关闭', () => {
    expect(readDailyBudget(undefined, 100)).toBe(100)
    expect(readDailyBudget('', 100)).toBe(100)
    expect(readDailyBudget('abc', 100)).toBe(100)
    expect(readDailyBudget('250', 100)).toBe(250)
    expect(readDailyBudget('0', 100)).toBe(0)
    expect(readDailyBudget('-5', 100)).toBe(0)
  })

  it('额度内放行；触顶后 exhausted，且每天只写一条告警', async () => {
    const { db, inserts } = memoryDb()
    const now = Date.UTC(2026, 11, 1, 3, 0, 0)
    expect(await consumeDailyBudget(db, 'check-link', 2, now)).toBe('ok')
    expect(await consumeDailyBudget(db, 'check-link', 2, now)).toBe('ok')
    expect(await consumeDailyBudget(db, 'check-link', 2, now)).toBe('exhausted')
    expect(await consumeDailyBudget(db, 'check-link', 2, now)).toBe('exhausted')
    expect(inserts).toHaveLength(1)
    expect(inserts[0].component).toBe('budget')
    expect(String(inserts[0].message)).toContain('check-link')
  })

  it('按北京时间自然日分桶：次日重新计数', async () => {
    const { db } = memoryDb()
    const day1 = Date.UTC(2026, 11, 1, 15, 59, 0) // 北京 12-01 23:59
    const day2 = Date.UTC(2026, 11, 1, 16, 1, 0) // 北京 12-02 00:01
    expect(shanghaiDay(day1)).toBe('2026-12-01')
    expect(shanghaiDay(day2)).toBe('2026-12-02')
    expect(await consumeDailyBudget(db, 'ai-api', 1, day1)).toBe('ok')
    expect(await consumeDailyBudget(db, 'ai-api', 1, day1)).toBe('exhausted')
    expect(await consumeDailyBudget(db, 'ai-api', 1, day2)).toBe('ok')
  })

  it('limit 为 0 时关闭（不计数）；计数 RPC 出错时返回 error（调用方 fail-closed）', async () => {
    const { db, counts } = memoryDb()
    expect(await consumeDailyBudget(db, 'x', 0)).toBe('ok')
    expect(counts.size).toBe(0)
    const failing = memoryDb({ failRpc: true })
    expect(await consumeDailyBudget(failing.db, 'x', 10)).toBe('error')
  })

  it('统一的 503 响应体', () => {
    expect(BUDGET_EXHAUSTED_BODY.error).toBe('budget_exhausted')
  })
})

describe('客户端 IP 弱信号', () => {
  const req = (headers: Record<string, string>, remoteAddress?: string) => ({ headers, socket: { remoteAddress } })

  it('优先 x-real-ip，其次 XFF 最后一跳，再退回 cf-connecting-ip / socket', () => {
    expect(weakClientIp(req({ 'x-real-ip': ' 1.1.1.1 ', 'x-forwarded-for': '2.2.2.2' }))).toBe('1.1.1.1')
    expect(weakClientIp(req({ 'x-forwarded-for': '9.9.9.9, 3.3.3.3' }))).toBe('3.3.3.3')
    expect(weakClientIp(req({ 'cf-connecting-ip': '4.4.4.4' }))).toBe('4.4.4.4')
    expect(weakClientIp(req({}, '5.5.5.5'))).toBe('5.5.5.5')
    expect(weakClientIp(req({}))).toBe('unknown')
  })

  it('哈希与原各函数写法 sha256Hex(ip + "|" + 盐) 逐位一致（限流键不变）', () => {
    const r = req({ 'x-forwarded-for': '9.9.9.9, 3.3.3.3' })
    const legacy = createHash('sha256').update('3.3.3.3' + '|' + 'salt-x', 'utf8').digest('hex')
    expect(weakIpHash(r, 'salt-x')).toBe(legacy)
  })
})

describe('海外探针签名', () => {
  const SECRET = 'k'.repeat(48)

  it('签名往返通过；过期 / 篡改 / 缺失 / 密钥过短均失败', async () => {
    const now = 1_800_000_000_000
    const href = await buildSignedProbeUrl('https://probe.test/api/check-link', SECRET, 'https://example.com/', now)
    const q = new URL(href).searchParams
    expect(await verifyProbeSignature(SECRET, q.get('url')!, q.get('ts'), q.get('sig'), now + 1000)).toBeNull()
    expect(await verifyProbeSignature(SECRET, q.get('url')!, q.get('ts'), q.get('sig'), now + 61_000)).toBe('expired')
    expect(await verifyProbeSignature(SECRET, 'https://evil.example/', q.get('ts'), q.get('sig'), now)).toBe('bad_signature')
    expect(await verifyProbeSignature(SECRET, q.get('url')!, null, q.get('sig'), now)).toBe('missing')
    expect(await verifyProbeSignature('short', q.get('url')!, q.get('ts'), q.get('sig'), now)).toBe('not_configured')
  })

  it('isProbeSecretUsable：至少 32 字符', () => {
    expect(isProbeSecretUsable('x'.repeat(31))).toBe(false)
    expect(isProbeSecretUsable('x'.repeat(32))).toBe(true)
    expect(isProbeSecretUsable(undefined)).toBe(false)
  })
})
