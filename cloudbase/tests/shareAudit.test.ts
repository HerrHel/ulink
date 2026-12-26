/**
 * 分享功能的公开范围与取消 / 恢复契约（20261226000020 / 000021，本地回放，只用假数据）。
 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeUser, openDb, rpc, run, su } from './harness'

let db: PGlite
const A = 'audit-owner'

type Payload = {
  group?: { bookmark_ids: string[]; use_count: number; updated_at_num: number }
  groups?: { id: string; name: string; notes: string }[]
  bookmarks: { id: string }[]
}

async function cat(id: string) {
  await su(db, `INSERT INTO categories (user_id, id, name) VALUES ($1, $2, $2)`, [A, id])
}
async function bm(id: string, category: string, parent: string | null = null, deleted = false) {
  await su(db, `INSERT INTO bookmarks (user_id, id, title, url, category_id, parent_id, deleted_at)
                VALUES ($1, $2, $2, 'https://' || $2 || '.test', $3, $4, CASE WHEN $5 THEN now() END)`,
  [A, id, category, parent, deleted])
}
async function grp(id: string, category: string, ids: string[], o: { pub?: boolean; pw?: string } = {}) {
  await su(db, `INSERT INTO sibling_groups (user_id, id, name, category_id, bookmark_ids, is_public, share_password_hash)
                VALUES ($1, $2, $2, $3, $4::jsonb, $5, $6)`,
  [A, id, category, JSON.stringify(ids), o.pub ?? false, o.pw ?? null])
}
const shareCat = (c: string) => rpc<string>(db, 'authenticated', A, `upsert_public_category_share($1)`, [c])
const readCat = (sid: string) => rpc<Payload | null>(db, 'anon', null, `get_public_category($1)`, [sid])
const readGroup = (key: string) => rpc<Payload | null>(db, 'anon', null, `get_public_group($1)`, [key])
const ids = (r: Payload | null) => (r?.bookmarks ?? []).map((b) => b.id).sort()

beforeAll(async () => {
  db = await openDb()
  await makeUser(db, A)
})
afterAll(async () => { await db?.close() })

describe('分类分享的公开范围', () => {
  it('带出从没开过分享的组（含笔记正文），之后新增的内容也自动公开', async () => {
    await cat('c1')
    await grp('g-never', 'c1', [])
    const sid = await shareCat('c1')
    expect((await readCat(sid))!.groups!.map((g) => g.id)).toEqual(['g-never'])
    await bm('later', 'c1')
    expect(ids(await readCat(sid))).toEqual(['later'])
  })

  it('带密码组里的书签，即使同分类普通组也引用了它，仍不随分类公开', async () => {
    await cat('c2')
    await bm('both', 'c2')
    await grp('g2-locked', 'c2', ['both'], { pw: 'hash' })
    await grp('g2-plain', 'c2', ['both'])
    expect(ids(await readCat(await shareCat('c2')))).toEqual([])
  })

  it('带密码的组移进回收站后，它里面的书签仍不公开', async () => {
    await cat('c3')
    await bm('secret3', 'c3')
    await grp('g3', 'c3', ['secret3'], { pw: 'hash' })
    const sid = await shareCat('c3')
    expect(ids(await readCat(sid))).toEqual([])
    await su(db, `UPDATE sibling_groups SET deleted_at = now() WHERE user_id = $1 AND id = 'g3'`, [A])
    expect(ids(await readCat(sid))).toEqual([])
  })

  it('组里引用的别的分类书签、子书签别的分类，一并公开', async () => {
    await cat('c4'); await cat('c4-other')
    await bm('outside', 'c4-other')
    await bm('parent4', 'c4')
    await bm('kid4', 'c4-other', 'parent4')
    await grp('g4', 'c4', ['outside'])
    expect(ids(await readCat(await shareCat('c4')))).toEqual(['kid4', 'outside', 'parent4'])
  })

  it('超过 500 条截断，返回里带总数供分享页提示', async () => {
    await cat('c5')
    await su(db, `INSERT INTO bookmarks (user_id, id, title, url, category_id)
                  SELECT $1, 'many' || i, 'm', 'https://m.test/' || i, 'c5' FROM generate_series(1, 501) i`, [A])
    const r = await readCat(await shareCat('c5'))
    expect(r!.bookmarks).toHaveLength(500)
    expect((r as unknown as { total: number }).total).toBe(501)
  })

  it('分类移进回收站后链接失效；恢复后不自动公开，重新开启沿用原链接', async () => {
    await cat('c6')
    await bm('b6', 'c6')
    const sid = await shareCat('c6')
    await su(db, `UPDATE categories SET deleted_at = now() WHERE user_id = $1 AND id = 'c6'`, [A])
    expect(await readCat(sid)).toBeNull()
    await su(db, `UPDATE categories SET deleted_at = NULL, updated_at_num = COALESCE(updated_at_num, 0) + 1 WHERE user_id = $1 AND id = 'c6'`, [A])
    expect(await readCat(sid)).toBeNull()
    expect(await shareCat('c6')).toBe(sid)
    expect(ids(await readCat(sid))).toEqual(['b6'])
  })
})

describe('组分享的取消 / 恢复 / 密码', () => {
  it('匿名数据不带已删除成员的编号和使用次数', async () => {
    await cat('c7')
    await bm('live7', 'c7')
    await bm('gone7', 'c7', null, true)
    await grp('g7', 'c7', ['live7', 'gone7'], { pub: true })
    const r = await readGroup('g7')
    expect(r!.group!.bookmark_ids).toEqual(['live7'])
    expect(ids(r)).toEqual(['live7'])
    expect(r!.group!.use_count).toBe(0)
  })

  it('公开组移进回收站再恢复 → 保持不公开；重新开启后原链接可用', async () => {
    await grp('g8', 'c7', [], { pub: true })
    await su(db, `UPDATE sibling_groups SET deleted_at = now() WHERE user_id = $1 AND id = 'g8'`, [A])
    expect(await readGroup('g8')).toBeNull()
    await su(db, `UPDATE sibling_groups SET deleted_at = NULL, updated_at_num = COALESCE(updated_at_num, 0) + 1 WHERE user_id = $1 AND id = 'g8'`, [A])
    expect(await readGroup('g8')).toBeNull()
    await su(db, `UPDATE sibling_groups SET is_public = true WHERE user_id = $1 AND id = 'g8'`, [A])
    expect(await readGroup('g8')).not.toBeNull()
  })

  it('取消后重新分享：旧链接和旧密码一起恢复', async () => {
    await grp('g9', 'c7', [], { pub: true, pw: 'hash' })
    await su(db, `UPDATE sibling_groups SET is_public = false WHERE user_id = $1 AND id = 'g9'`, [A])
    await su(db, `UPDATE sibling_groups SET is_public = true WHERE user_id = $1 AND id = 'g9'`, [A])
    const sec = await rpc<{ has_password: boolean }>(db, 'service_role', null, `get_share_secret($1)`, ['g9'])
    expect(sec.has_password).toBe(true)
  })

  it('数据库本身允许「先设密码、后公开」（一步完成可行）', async () => {
    await grp('g10', 'c7', [])
    expect(await rpc(db, 'service_role', null, `set_share_password($1, $2, $3)`, ['g10', A, 'hash'])).toBe(true)
  })

  it('云端还没有这一行时，开启分享的写入不报错', async () => {
    const r = await run(db, 'authenticated', A, `UPDATE sibling_groups SET is_public = true WHERE id = $1 AND user_id = $2`, ['not-synced', A])
    expect(r.error).toBeNull()
  })

  it('匿名直接查表读不到任何内容', async () => {
    for (const t of ['bookmarks', 'sibling_groups', 'categories', 'public_category_shares']) {
      const r = await run(db, 'anon', null, `SELECT * FROM ${t}`)
      expect(r.rows, t).toEqual([])
    }
  })

  it('账号被封禁期间已有分享下线，解封后恢复', async () => {
    await grp('g11', 'c7', [], { pub: true })
    const sid = await shareCat('c7')
    await su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ($1, now() + interval '1 day')
                  ON CONFLICT (user_id) DO UPDATE SET banned_until = EXCLUDED.banned_until`, [A])
    expect(await readGroup('g11')).toBeNull()
    expect(await readCat(sid)).toBeNull()
    await su(db, `UPDATE user_security SET banned_until = now() - interval '1 minute' WHERE user_id = $1`, [A])
    expect(await readGroup('g11')).not.toBeNull()
    expect(await readCat(sid)).not.toBeNull()
  })
})

describe('笔记正文里的书签卡片', () => {
  const card = (id: string, name: string) =>
    `<span class="group-inline-card" contenteditable="false" data-bm-id="${id}" draggable="true"><img src="https://x.test/i.png" alt=""><span class="gic-name">${name}</span><span class="gic-domain">${name}.test</span><span class="gic-btn">详</span></span>`

  it('不在分享范围内的整张去掉（已删 / 带密码），范围内的与组引用保留', async () => {
    await su(db, `UPDATE user_security SET banned_until = NULL WHERE user_id = $1`, [A])
    await cat('c12')
    await bm('ok12', 'c12')
    await bm('gone12', 'c12', null, true)
    await bm('lock12', 'c12')
    await grp('g12-lock', 'c12', ['lock12'], { pw: 'hash' })
    const notes = `<p>前${card('ok12', '公开项')}${card('gone12', '假机密一')}${card('lock12', '假机密二')}` +
      `<span class="group-inline-card is-deleted" data-bm-id="purged12">假机密三</span>` +
      `<span class="group-inline-card group-ref-card" data-bm-id="ref:other"><span class="gic-name">引用组</span></span>后</p>`
    await grp('g12', 'c12', ['ok12'], { pub: true })
    await su(db, `UPDATE sibling_groups SET notes = $2 WHERE user_id = $1 AND id = 'g12'`, [A, notes])

    const fromGroup = (await readGroup('g12') as unknown as { group: { notes: string } }).group.notes
    const fromCat = (await readCat(await shareCat('c12')))!.groups!.find((g) => g.id === 'g12')!.notes
    for (const text of [fromGroup, fromCat]) {
      expect(text).not.toContain('假机密')
      expect(text).toContain('公开项')
      expect(text).toContain('引用组')
      expect(text.startsWith('<p>前<span')).toBe(true)
      expect(text.endsWith('后</p>')).toBe(true)
    }
  })
})

describe('用到的标签名', () => {
  it('只带分享出去的内容实际用到的标签', async () => {
    await cat('c13')
    await bm('t13', 'c13')
    await su(db, `INSERT INTO custom_attributes (user_id, id, name) VALUES ($1, 'used', '常用'), ($1, 'unused', '假私密标签')`, [A])
    await su(db, `UPDATE bookmarks SET attributes = '{"used": true, "unused": false}'::jsonb WHERE user_id = $1 AND id = 't13'`, [A])
    await grp('g13', 'c13', ['t13'], { pub: true })
    for (const r of [await readGroup('g13'), await readCat(await shareCat('c13'))]) {
      expect((r as unknown as { attribute_defs: unknown }).attribute_defs).toEqual([{ id: 'used', name: '常用' }])
    }
  })
})

describe('开启分类分享仍受封禁约束', () => {
  it('函数保持定义者身份并自带封禁检查；被封账号不能借「重新开启」解除停用', async () => {
    const [fn] = await su<{ prosecdef: boolean; prosrc: string }>(db,
      `SELECT prosecdef, prosrc FROM pg_proc WHERE proname = 'upsert_public_category_share'`)
    expect(fn.prosecdef).toBe(true)
    expect(fn.prosrc).toContain('fn_assert_not_banned')
    await cat('c14')
    await shareCat('c14')
    await su(db, `UPDATE public_category_shares SET disabled_at = now() WHERE user_id = $1 AND category_id = 'c14'`, [A])
    await su(db, `UPDATE user_security SET banned_until = now() + interval '1 day' WHERE user_id = $1`, [A])
    const r = await run(db, 'authenticated', A, `SELECT upsert_public_category_share('c14')`)
    expect(r.error?.message).toMatch(/account_banned_until/)
    await su(db, `UPDATE user_security SET banned_until = NULL WHERE user_id = $1`, [A])
  })
})
