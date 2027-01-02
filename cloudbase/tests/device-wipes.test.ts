/** 退出其他设备时的「清除本机书签」标记（20270102000002～4）：只能标记自己的设备、匿名只查得到时长、满 1 年删 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeUser, openDb, rpc, run, su } from './harness'

const D1 = '11111111-1111-4111-8111-111111111111'
const D2 = '22222222-2222-4222-8222-222222222222'
let db: PGlite
const as = <T = unknown>(uid: string, call: string, params: unknown[] = []) => rpc<T>(db, 'authenticated', uid, call, params)
const age = (uid: string, id: string) => rpc<number | null>(db, 'anon', null, 'device_wipe_age($1, $2)', [uid, id])
const mark = (uid: string, ids: string[]) => as<boolean>(uid, 'request_my_device_wipe($1::text[])', [ids])

beforeAll(async () => { db = await openDb(); await makeUser(db, 'dw-a'); await makeUser(db, 'dw-b') })
afterAll(async () => { await db?.close() })

describe('清除设备标记', () => {
  it('只作用于自己账号；匿名要同时说对账号和设备编号才查得到', async () => {
    expect(await mark('dw-a', [D1, D1])).toBe(true)
    expect(await age('dw-a', D1)).toBe(1) // 不能是 0：前端 SDK 会当成空值
    expect(await age('dw-a', D2)).toBeNull()
    expect(await age('dw-b', D1)).toBeNull()
    await as('dw-b', 'cancel_my_device_wipe($1::text[])', [[D1]])
    expect(await age('dw-a', D1)).toBeTypeOf('number')
    await as('dw-a', 'cancel_my_device_wipe($1::text[])', [[D1]])
    expect(await age('dw-a', D1)).toBeNull()
  })

  it('再次标记重新计时', async () => {
    await mark('dw-a', [D1])
    await su(db, `UPDATE private.device_wipes SET created_at = now() - interval '1 hour'`)
    expect(await age('dw-a', D1)).toBeGreaterThanOrEqual(3600)
    await mark('dw-a', [D1])
    expect(await age('dw-a', D1)).toBeLessThan(60)
  })

  it('空列表、过多或格式不对的编号不写入；匿名不能标记', async () => {
    expect(await mark('dw-b', [])).toBe(false)
    expect(await mark('dw-b', Array.from({ length: 101 }, (_, i) => `device-${String(i).padStart(12, '0')}`))).toBe(false)
    expect((await run(db, 'authenticated', 'dw-b', `SELECT request_my_device_wipe(ARRAY['<b>短</b>'])`)).error).not.toBeNull()
    expect((await run(db, 'anon', null, `SELECT request_my_device_wipe(ARRAY['${D1}'])`)).error).not.toBeNull()
    expect(await su(db, `SELECT 1 FROM private.device_wipes WHERE user_id = 'dw-b'`)).toEqual([])
  })

  it('每个账号最多 200 条，先删最早的', async () => {
    await su(db, `INSERT INTO private.device_wipes SELECT 'dw-b', 'old-' || lpad(i::text, 16, '0'), now() - interval '1 day' FROM generate_series(1, 200) i`)
    await mark('dw-b', [D1, D2])
    expect(await su(db, `SELECT count(*)::int AS n FROM private.device_wipes WHERE user_id = 'dw-b'`)).toEqual([{ n: 200 }])
    expect(await age('dw-b', D1)).toBeTypeOf('number')
    expect(await age('dw-b', D2)).toBeTypeOf('number')
  })

  it('满 1 年由每日清理删除', async () => {
    await su(db, `DELETE FROM private.device_wipes`)
    await mark('dw-a', [D1, D2])
    await su(db, `UPDATE private.device_wipes SET created_at = now() - interval '366 days' WHERE device_id = '${D1}'`)
    await rpc(db, 'service_role', null, 'cleanup_expired_data()')
    expect(await age('dw-a', D1)).toBeNull()
    expect(await age('dw-a', D2)).toBeTypeOf('number')
  })
})
