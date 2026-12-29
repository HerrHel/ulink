/**
 * 20261226000040：备份带上 private 表（注销时一并清掉）；组图片登记后 35 天才可清理。
 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeUser, ok, openDb, run, su } from './harness'

let db: PGlite
const U = 'img-user'
const OTHER = 'img-other'
const due = async () => (await su<{ p: string[] }>(db, 'SELECT list_deleted_group_images(35) AS p'))[0].p.sort()
const image = (name: string) => su(db, `INSERT INTO storage.objects (bucket_id, name) VALUES ('group-images', $1)`, [name])
const group = (uid: string, id: string, notes = '') =>
  su(db, `INSERT INTO sibling_groups (user_id, id, name, notes) VALUES ($1, $2, '组', $3)`, [uid, id, notes])
const queue = (uid: string, gid: string) => ok(db, 'authenticated', uid, 'SELECT queue_group_image_delete($1)', [gid])
const age = () => su(db, `UPDATE private.group_image_queue SET queued_at = now() - interval '40 days'`)

beforeAll(async () => {
  db = await openDb()
  for (const id of [U, OTHER]) await makeUser(db, id)
})
afterAll(async () => { await db?.close() })

describe('组图片延迟清理', () => {
  it('登记的到期才列出；没登记的（移入私密空间）、别人的、别处还引用的都留下', async () => {
    for (const n of ['g1/a.png', 'g1/shared.png', 'vault/v.png', 'g2/b.png']) await image(`${U}/${n}`)
    await image(`${OTHER}/g1/o.png`)
    await group(U, 'keep', `<img src="https://x/object/public/group-images/${U}/g1/shared.png">`)
    await queue(U, 'g1')
    await queue(U, 'g2')
    expect(await due()).toEqual([])
    await age()
    expect(await due()).toEqual([`${U}/g1/a.png`, `${U}/g2/b.png`])
  })

  it('组恢复回来就撤销登记', async () => {
    await group(U, 'g2')
    expect(await due()).toEqual([`${U}/g1/a.png`])
  })

  it('客户端只能登记，读不到队列也调不了清单', async () => {
    expect((await run(db, 'authenticated', U, 'SELECT * FROM private.group_image_queue')).error).not.toBeNull()
    expect((await run(db, 'authenticated', U, 'SELECT list_deleted_group_images(35)')).error).not.toBeNull()
  })

  it('备份带 private 表；注销账号连备份里的和未到期图片一起处理', async () => {
    await su(db, `INSERT INTO private.ext_consents (user_id, kind, granted, policy_version) VALUES ($1, 'site_credentials', true, '1'), ($2, 'site_credentials', true, '1')`, [U, OTHER])
    await su(db, 'SELECT fn_create_db_backup(30)')
    const owners = async () => (await su<{ u: string }>(db, `SELECT x->>'user_id' AS u FROM db_backup, jsonb_array_elements(payload->'private_tables'->'ext_consents') x`)).map((r) => r.u).sort()
    expect(await owners()).toEqual([OTHER, U])
    const paths = (await su<{ p: string[] }>(db, 'SELECT list_user_image_paths($1) AS p', [U]))[0].p
    expect(paths).toContain(`${U}/g1/a.png`)
    expect(paths.every((p) => p.startsWith(`${U}/`))).toBe(true)
    await su(db, 'SELECT purge_user_data($1)', [U])
    await su(db, 'SELECT purge_backup_step($1, 60000)', [U])
    expect(await owners()).toEqual([OTHER])
    expect(await su(db, 'SELECT 1 FROM private.group_image_queue WHERE user_id = $1', [U])).toEqual([])
  })

  it('注销只列本人（含旧身份）目录；笔记里引用的他人图片不碰，没删完的由每日任务列出', async () => {
    await makeUser(db, 'forker')
    for (const n of ['forker/g/own.png', 'forker-2/g/x.png', 'legacy-f/g/old.png']) await image(n)
    await su(db, `INSERT INTO legacy_identity_map (legacy_uuid, email, cb_sub) VALUES ('legacy-f', 'f@x.test', 'forker')`)
    await group('forker', 'copy', `<img src="https://x/object/public/group-images/${OTHER}/g1/o.png">`)
    const mine = ['forker/g/own.png', 'legacy-f/g/old.png']
    expect((await su<{ p: string[] }>(db, `SELECT list_user_image_paths('forker') AS p`))[0].p).toEqual(mine)
    const left = async () => (await su<{ p: string[] }>(db, 'SELECT list_closed_account_images() AS p'))[0].p
    expect((await left()).filter((p) => mine.includes(p))).toEqual([])
    await su(db, `SELECT purge_user_data('forker')`)
    const now = await left()
    expect(now).toEqual(expect.arrayContaining(mine))
    expect(now).not.toContain('forker-2/g/x.png')
    expect(now).not.toContain(`${OTHER}/g1/o.png`)
  })
})
