/** 旧历史补加密：只列本人没加密的版本，写回只收密文，碰不到别人的行与其他字段。 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { makeUser, openDb, rpc, run, su } from './harness'

let db: PGlite
const SEALED = `${'A'.repeat(43)}=.${'B'.repeat(16)}.${'C'.repeat(24)}`
const add = async (uid: string, item: string, data: unknown, type = 'bookmark') =>
  Number((await su<{ id: number }>(db, `INSERT INTO data_history (user_id, item_id, item_type, data) VALUES ($1, $2, $3, $4) RETURNING id`, [uid, item, type, JSON.stringify(data)]))[0].id)
const data = async (id: number) => (await su<{ data: unknown }>(db, `SELECT data FROM data_history WHERE id = $1`, [id]))[0].data
const list = async (uid: string, after = 0, limit = 200) => (await run<{ id: number; username: string | null; password: string | null }>(db, 'authenticated', uid, `SELECT * FROM my_plain_history($1, $2)`, [after, limit])).rows.map((r) => ({ ...r, id: Number(r.id) }))

beforeAll(async () => { db = await openDb(); await makeUser(db, 'me'); await makeUser(db, 'you') })
afterAll(async () => { await db?.close() })

it('只列本人没加密的书签版本，可翻页', async () => {
  const a = await add('me', 'a', { title: 't', username: 'bob', password: 'c2VjcmV0' })
  const b = await add('me', 'b', { username: SEALED, password: 'c2VjcmV0' })
  await add('me', 'c', { username: SEALED, password: { encrypted: true, salt: 's', iv: 'i', data: 'd' } })
  await add('me', 'd', { username: '', password: '' })
  await add('me', 'g', { username: 'x', name: 'g' }, 'group')
  await add('you', 'a', { username: 'alice', password: 'eA==' })
  expect(await list('me')).toEqual([{ id: a, username: 'bob', password: 'c2VjcmV0' }, { id: b, username: null, password: 'c2VjcmV0' }])
  expect(await list('me', a, 1)).toEqual([{ id: b, username: null, password: 'c2VjcmV0' }])
  expect((await run(db, 'anon', null, `SELECT * FROM my_plain_history()`)).error).toBeTruthy()
})

it('写回只收密文，其余字段不动，改不了别人的', async () => {
  const mine = await add('me', 'e', { title: '标题', username: 'bob', password: 'c2VjcmV0' })
  const theirs = await add('you', 'e', { username: 'alice', password: 'eA==' })
  const seal = (items: unknown) => rpc<number>(db, 'authenticated', 'me', `seal_my_history($1::jsonb)`, [JSON.stringify(items)])
  expect(await seal([{ id: mine, username: '明文', password: 'eA==' }])).toBe(0)
  expect(await seal([{ id: theirs, username: SEALED, password: SEALED }])).toBe(0)
  expect(await data(theirs)).toEqual({ username: 'alice', password: 'eA==' })
  expect(await seal([{ id: mine, username: SEALED, password: 'eA==', title: '改' }])).toBe(1)
  expect(await data(mine)).toEqual({ title: '标题', username: SEALED, password: 'c2VjcmV0' })
  expect(await seal([{ id: mine, password: SEALED }])).toBe(1)
  expect((await list('me')).some((r) => r.id === mine)).toBe(false)
})
