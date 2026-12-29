import { expect, it } from 'vitest'
import { makeUser, openDb, rpc, su } from './harness'

it('sync_delta_v1 isolates owners, validates overlap and explicitly delegates overflow', async () => {
  const db = await openDb()
  try {
    for (const uid of ['a', 'b']) {
      await makeUser(db, uid)
      await su(db, "INSERT INTO bookmarks(user_id,id,title,url,deleted_at) VALUES ($1,'same','old','https://example.org',now())", [uid])
    }
    const sql = 'public.sync_delta_v1($1,$2)'
    const read = (since = '-infinity', tag: string | null = null) =>
      rpc<any>(db, 'authenticated', 'a', sql, [since, tag])
    await expect(rpc(db, 'anon', null, sql, ['-infinity', null])).rejects.toThrow()
    const first = await read()
    expect(first.bookmarks).toMatchObject([{ user_id: 'a', id: 'same', deleted_at: expect.any(String) }])
    expect((await read(first.bookmarks[0].updated_at)).bookmarks).toEqual([])
    expect(await read(undefined, first.tag)).toEqual({ owner: 'a', unchanged: first.tag })
    await su(db, "UPDATE bookmarks SET title='new' WHERE user_id='a'")
    expect((await read(undefined, first.tag)).bookmarks[0].title).toBe('new')
    await su(db, "INSERT INTO bookmarks(user_id,id,title,url) SELECT 'a',i::text,'test','https://example.org' FROM generate_series(1,63) i")
    expect((await read()).bookmarks).toHaveLength(64)
    await su(db, "INSERT INTO bookmarks(user_id,id,title,url) VALUES ('a','extra','test','https://example.org')")
    expect(await read()).toMatchObject({ bookmarks: null, categories: [], custom_attributes: [], sibling_groups: [] })
    await su(db, "UPDATE bookmarks SET notes=repeat('x',66000) WHERE user_id='b'")
    expect((await rpc<any>(db, 'authenticated', 'b', sql, ['-infinity', null])).bookmarks).toBeNull()
  } finally { await db.close() }
})
