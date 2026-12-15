import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { makeUser, openDb, rpc, run, su } from './harness'

let db: PGlite
const call = (uid: string, sql: string, params: unknown[] = []) => rpc<any>(db, 'authenticated', uid, sql, params)
const item = (id: string) => ({
  id, base_rev: 0, deleted: false,
  payload: { iv: 'A'.repeat(16), ct: Buffer.alloc(272).toString('base64') },
})
beforeAll(async () => {
  db = await openDb()
  for (const uid of ['alice','bob']) {
    await makeUser(db, uid)
    await su(db, `INSERT INTO user_security(user_id,vault_canary)
      VALUES($1,'{"v":2,"kid":"test","wrapped_pw":{},"wrapped_rk":{}}')`, [uid])
  }
  await su(db, `INSERT INTO entitlements(user_id,plan_id,status,expires_at,feature_overrides)
    VALUES('alice','plus_monthly','active',now()+interval '1 day','{"vault.items.max":1}')`)
})
afterAll(async () => { await db?.close() })

it('缺少独立分享表的旧环境也能备份私密表和密码设置', async () => {
  await db.exec('BEGIN')
  try {
    await db.exec('ALTER TABLE public.group_share_keys RENAME TO group_share_keys_later')
    const dump = await db.query<{ tables: Record<string,unknown> }>("select public.fn_dump_all_tables()->'tables' as tables")
    expect(dump.rows[0].tables).toMatchObject({vault_sync:[],vault_items:[],user_security:expect.any(Array)})
    expect(dump.rows[0].tables).not.toHaveProperty('group_share_keys')
  } finally { await db.exec('ROLLBACK') }
})

it('隔离密文、整批限额、版本竞争、过期取回与防复活', async () => {
  expect((await run(db,'anon',null,"select vault_enable('test')")).error?.code).toBe('42501')
  expect(await call('bob',"vault_enable('test')")).toEqual({error:'not_entitled'})
  const {epoch} = await call('alice',"vault_enable('test')")
  const pull = (uid = 'alice') => call(uid,'vault_pull($1)',[epoch])
  const put = (v: number, ...items: unknown[]) => call('alice','vault_put($1,$2,$3)',[epoch,v,JSON.stringify(items)])
  const a = item(crypto.randomUUID())
  const b = item(crypto.randomUUID())
  await expect(put(0,a,b)).rejects.toThrow(/vault_quota/)
  await su(db, `update entitlements set feature_overrides='{"vault.bytes.max":271}' where user_id='alice'`)
  await expect(put(0,a)).rejects.toThrow(/vault_quota/)
  await su(db, `update entitlements set feature_overrides='{}' where user_id='alice'`)
  expect((await pull()).writable).toBe(true)
  expect((await pull()).items).toEqual([])
  await expect(put(0,{...a,payload:{...a.payload,title:'x'}})).rejects.toThrow(/vault_payload/)
  expect(await put(0,a)).toEqual({version:1})
  expect((await call('alice','vault_pull($1,null,1)',[epoch])).items).toEqual([])
  await expect(su(db,"update user_security set vault_canary=null where user_id='alice'")).rejects.toThrow(/vault_key_mismatch/)
  expect(await put(0,b)).toEqual({error:'conflict'})
  expect(await pull('bob')).toEqual({error:'disabled'})
  expect((await run(db,'authenticated','alice','select * from vault_items')).error?.code).toBe('42501')
  await expect(put(1,a)).rejects.toThrow(/vault_conflict/)
  await su(db,"update entitlements set expires_at=now()-interval '1 day' where user_id='alice'")
  expect((await pull()).items).toHaveLength(1)
  expect((await pull()).writable).toBe(false)
  await expect(put(1,{...a,base_rev:1})).rejects.toThrow(/vault_not_entitled/)
  expect(await put(1,{...a,base_rev:1,deleted:true})).toEqual({version:2})
  expect((await call('alice','vault_pull($1,null,1)',[epoch])).items[0]).toMatchObject({id:a.id,deleted:true,rev:2})
  await expect(put(2,{...a,base_rev:2})).rejects.toThrow(/vault_conflict/)
  expect(await call('bob','vault_clear($1)',[epoch])).toBe(false)
  expect(await call('alice','vault_clear($1)',[epoch])).toBe(true)
  expect(await put(2,b)).toEqual({error:'disabled'})
  expect(await su(db,'select * from vault_items')).toEqual([])
})
