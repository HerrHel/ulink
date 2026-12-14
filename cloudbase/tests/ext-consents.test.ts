/**
 * 扩展「保存网站密码」单独同意记录：20261210000001 / 000002
 *
 * 锁死：
 * - 只追加：每次同意 / 撤回都是一行，状态取最近一笔；从未记录视为未同意
 * - 只作用于本人（auth.uid()），未登录不可调用，表本身对 API 角色不可见
 * - kind 白名单、版本号格式、每账号每天 50 笔上限
 * - 注销账号时删除
 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeUser, openDb, rpc, run, su } from './harness'

let db: PGlite
const A = 'consent-a'
const B = 'consent-b'

type Rec = { ok: boolean; reason?: string; granted?: boolean }
type Cur = { granted: boolean; policy_version?: string; ext_version?: string }

const record = (uid: string, args: string) => rpc<Rec>(db, 'authenticated', uid, `record_my_ext_consent(${args})`)
const current = (uid: string) => rpc<Cur>(db, 'authenticated', uid, `get_my_ext_consent('site_credentials')`)

beforeAll(async () => {
  db = await openDb()
  await makeUser(db, A)
  await makeUser(db, B)
})
afterAll(async () => { await db?.close() })

describe('同意 / 撤回', () => {
  it('从未记录：未同意', async () => {
    expect(await current(A)).toEqual({ granted: false })
  })

  it('同意后状态为已同意，带政策与扩展版本', async () => {
    expect(await record(A, `'site_credentials', true, '2026-12-10', '2.1.0'`)).toMatchObject({ ok: true, granted: true })
    expect(await current(A)).toMatchObject({ granted: true, policy_version: '2026-12-10', ext_version: '2.1.0' })
  })

  it('撤回后状态为未同意，历史仍保留两笔', async () => {
    expect(await record(A, `'site_credentials', false, '2026-12-10', '2.1.0'`)).toMatchObject({ ok: true, granted: false })
    expect(await current(A)).toMatchObject({ granted: false })
    const rows = await su(db, `SELECT granted FROM private.ext_consents WHERE user_id = $1 ORDER BY created_at, id`, [A])
    expect(rows.map((r) => r.granted)).toEqual([true, false])
  })

  it('只看得到自己的：B 不受 A 影响', async () => {
    expect(await current(B)).toEqual({ granted: false })
  })
})

describe('参数与权限', () => {
  it('未登录不可调用', async () => {
    const r = await run(db, 'anon', null, `SELECT record_my_ext_consent('site_credentials', true, '2026-12-10', '2.1.0')`)
    expect(r.error?.code).toBe('42501')
    const g = await run(db, 'anon', null, `SELECT get_my_ext_consent('site_credentials')`)
    expect(g.error?.code).toBe('42501')
  })

  it('表本身对 API 角色不可见', async () => {
    const r = await run(db, 'authenticated', A, `SELECT * FROM private.ext_consents`)
    expect(r.error).toBeTruthy()
  })

  it('kind 不在白名单、版本号含奇怪字符、缺 granted 一律拒绝且不写入', async () => {
    const before = await su(db, `SELECT count(*)::int n FROM private.ext_consents WHERE user_id = $1`, [B])
    expect(await record(B, `'browsing_history', true, '2026-12-10', '2.1.0'`)).toMatchObject({ ok: false, reason: 'invalid_args' })
    expect(await record(B, `'site_credentials', true, '<script>', '2.1.0'`)).toMatchObject({ ok: false, reason: 'invalid_args' })
    expect(await record(B, `'site_credentials', true, '', '2.1.0'`)).toMatchObject({ ok: false, reason: 'invalid_args' })
    expect(await record(B, `'site_credentials', true, '2026-12-10', repeat('x', 33)`)).toMatchObject({ ok: false, reason: 'invalid_args' })
    expect(await record(B, `'site_credentials', NULL, '2026-12-10', '2.1.0'`)).toMatchObject({ ok: false, reason: 'invalid_args' })
    const after = await su(db, `SELECT count(*)::int n FROM private.ext_consents WHERE user_id = $1`, [B])
    expect(after).toEqual(before)
  })

  it('扩展版本可省略', async () => {
    expect(await record(B, `'site_credentials', true, '2026-12-10'`)).toMatchObject({ ok: true })
    expect(await current(B)).toMatchObject({ granted: true, ext_version: '' })
  })

  it('每账号每天最多 50 笔', async () => {
    const C = 'consent-spam'
    await makeUser(db, C)
    for (let i = 0; i < 50; i++) await record(C, `'site_credentials', ${i % 2 === 0}, '2026-12-10', '2.1.0'`)
    expect(await record(C, `'site_credentials', true, '2026-12-10', '2.1.0'`)).toMatchObject({ ok: false, reason: 'rate_limited' })
  })
})
