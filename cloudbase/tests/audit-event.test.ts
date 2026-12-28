/** 客户端审计上报只收登录事件：普通用户不能伪造后台记录，也占不掉后台写操作的每日上限。 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { makeUser, openDb, rpc, su } from './harness'

let db: PGlite
beforeAll(async () => { db = await openDb(); await makeUser(db, 'evil'); await makeUser(db, 'boss') })
afterAll(async () => { await db?.close() })
const rows = () => su<{ action: string; detail: unknown }>(db, `SELECT action, detail FROM audit_log WHERE uid = 'evil'`)

it('伪造的后台 / 封禁记录写不进去', async () => {
  for (const a of ['admin_ban', 'admin_codes', 'ADMIN_ban', 'ban_lift', 'order_paid', 'login ', '']) {
    await rpc(db, 'authenticated', 'evil', `audit_log_event($1, 'account', 'boss', '{"via":"online","count":"x"}'::jsonb)`, [a])
  }
  expect(await rows()).toEqual([])
})

it('正常登录事件照常记录，附带内容不入库', async () => {
  for (const a of ['login', 'login_password', 'password_reset']) {
    await rpc(db, 'authenticated', 'evil', `audit_log_event($1, 'x', 'y', '{"via":"online"}'::jsonb)`, [a])
  }
  expect(await rows()).toEqual(['login', 'login_password', 'password_reset'].map((action) => ({ action, detail: null })))
})

it('普通用户尝试刷满之后，后台封禁与发码仍可用', async () => {
  await su(db, `DELETE FROM private.rate_limit_counters`)
  for (let i = 0; i < 40; i++) {
    if (i % 8 === 0) await su(db, `DELETE FROM private.rate_limit_counters`)
    await rpc(db, 'authenticated', 'evil', `audit_log_event('admin_x', NULL, NULL, '{"via":"online"}'::jsonb)`)
  }
  const write = (n: number, op: string, args: unknown) => rpc<{ ok: boolean }>(db, 'service_role', null,
    `admin_write('boss', $1, $2, $3::jsonb)`, [`op-0000000000000000-${n}`, op, JSON.stringify(args)])
  expect(await write(1, 'ban', { uid: 'evil', days: 1, note: 't' })).toMatchObject({ ok: true })
  expect(await write(2, 'codes', { plan: 'plus_monthly', days: 30, note: 't', codes: ['ABCDEFGH'] })).toMatchObject({ ok: true })
})
