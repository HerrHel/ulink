/**
 * 公开分享契约：匿名可调的 get_public_group / get_public_category 只吐白名单列，
 * 带密码 / 已删除 / 未公开 / 他人数据一律不出；以及 gid 跨租户碰撞（F-02，已修复）与封禁绕过（F-04）。
 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { MIGRATIONS_DIR, makeUser, ok, openDb, rpc, run, su } from './harness'

let db: PGlite
const A = 'owner-a'
const B = 'other-b'
const SECRET_KEYS = ['user_id', 'username', 'password', 'share_password_hash', 'password_hash']

function keysDeep(v: unknown, acc = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, acc))
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { acc.add(k); keysDeep(x, acc) }
  return acc
}

async function bm(uid: string, id: string, extra: Record<string, unknown> = {}) {
  const row = { category_id: 'cat1', parent_id: null, username: 'alice', password: '"s3cret"', deleted_at: null, ...extra }
  await su(db, `INSERT INTO bookmarks (user_id, id, title, url, category_id, parent_id, username, password, deleted_at)
                VALUES ($1, $2, $2, 'https://' || $2 || '.test', $3, $4, $5, $6::jsonb, $7)`,
  [uid, id, row.category_id, row.parent_id, row.username, row.password, row.deleted_at])
}
async function grp(uid: string, id: string, ids: string[], extra: { pub?: boolean; pw?: string | null; deleted?: boolean; cat?: string } = {}) {
  await su(db, `INSERT INTO sibling_groups (user_id, id, name, category_id, bookmark_ids, is_public, share_password_hash, deleted_at)
                VALUES ($1, $2, $2, $3, $4::jsonb, $5, $6, CASE WHEN $7 THEN now() END)`,
  [uid, id, extra.cat ?? 'cat1', JSON.stringify(ids), extra.pub ?? true, extra.pw ?? null, extra.deleted ?? false])
}

beforeAll(async () => {
  db = await openDb()
  await makeUser(db, A)
  await makeUser(db, B)
  await su(db, `INSERT INTO categories (user_id, id, name) VALUES ($1, 'cat1', '分类一')`, [A])
  await bm(A, 'b-open')
  await bm(A, 'b-open-child', { parent_id: 'b-open' })
  await bm(A, 'b-open-deleted', { deleted_at: new Date().toISOString() })
  await bm(A, 'b-locked')
  await bm(A, 'b-locked-child', { parent_id: 'b-locked' })
  await bm(B, 'b-of-b', { category_id: 'cat-b' })
  await grp(A, 'g-open', ['b-open', 'b-open-deleted', 'b-of-b'])
  await grp(A, 'g-locked', ['b-locked'], { pw: '$2b$10$hash' })
  await grp(A, 'g-private', ['b-open'], { pub: false })
  await grp(A, 'g-deleted', ['b-open'], { deleted: true })
})
afterAll(async () => { await db?.close() })

describe('get_public_group（anon）', () => {
  it('返回公开组 + 子书签，排除已删书签与他人书签', async () => {
    const r = await rpc<{ group: { id: string }; bookmarks: { id: string }[] }>(db, 'anon', null, `get_public_group($1)`, ['g-open'])
    expect(r.group.id).toBe('g-open')
    expect(r.bookmarks.map((b) => b.id).sort()).toEqual(['b-open', 'b-open-child'])
  })

  it('结果里不含任何账号凭据 / 归属列', async () => {
    const r = await rpc(db, 'anon', null, `get_public_group($1)`, ['g-open'])
    const keys = keysDeep(r)
    for (const k of SECRET_KEYS) expect(keys.has(k), k).toBe(false)
    expect(JSON.stringify(r)).not.toContain('s3cret')
    expect(JSON.stringify(r)).not.toContain('alice')
  })

  it.each(['g-locked', 'g-private', 'g-deleted', 'nope', ''])('%s → NULL', async (gid) => {
    expect(await rpc(db, 'anon', null, `get_public_group($1)`, [gid])).toBeNull()
  })

  it('anon 调不到带密码分支 / 取哈希的 service 专用 RPC', async () => {
    for (const fn of ['get_public_group_verified($1)', 'get_share_secret($1)']) {
      const r = await run(db, 'anon', null, `SELECT ${fn}`, ['g-locked'])
      expect(r.error?.code, fn).toBe('42501')
    }
  })
})

describe('get_public_category（anon）', () => {
  let shareId: string
  beforeAll(async () => {
    shareId = await rpc<string>(db, 'authenticated', A, `upsert_public_category_share($1)`, ['cat1'])
  })

  it('upsert 幂等：同一分类重复开启拿到同一个分享 id', async () => {
    expect(await rpc(db, 'authenticated', A, `upsert_public_category_share($1)`, ['cat1'])).toBe(shareId)
  })

  it('带密码组及其书签不出现在分类分享里', async () => {
    const r = await rpc<{ groups: { id: string }[]; bookmarks: { id: string }[] }>(db, 'anon', null, `get_public_category($1)`, [shareId])
    expect(r.groups.map((g) => g.id)).not.toContain('g-locked')
    expect(r.bookmarks.map((b) => b.id)).not.toContain('b-locked')
  })

  // 子书签默认继承父书签分类（useBookmark.addSub），且组的 bookmark_ids 只列父书签（20261201000005 修复）
  it('[F-03a] 带密码组内书签的子书签也不能出现在分类分享里', async () => {
    const r = await rpc<{ bookmarks: { id: string }[] }>(db, 'anon', null, `get_public_category($1)`, [shareId])
    expect(r.bookmarks.map((b) => b.id)).not.toContain('b-locked-child')
  })

  it('结果里不含账号凭据 / 归属列', async () => {
    const r = await rpc(db, 'anon', null, `get_public_category($1)`, [shareId])
    const keys = keysDeep(r)
    for (const k of SECRET_KEYS) expect(keys.has(k), k).toBe(false)
    expect(JSON.stringify(r)).not.toContain('s3cret')
  })

  it('他人不能替 A 开分类分享（share 行归属调用者，读的是调用者自己的分类）', async () => {
    const sid = await rpc<string>(db, 'authenticated', B, `upsert_public_category_share($1)`, ['cat1'])
    expect(await rpc(db, 'anon', null, `get_public_category($1)`, [sid])).toBeNull()
  })

  it('[F-03b] 分类软删除后分享立即失效（20261201000005）', async () => {
    await su(db, `UPDATE categories SET deleted_at = now() WHERE user_id = $1 AND id = 'cat1'`, [A])
    try {
      expect(await rpc(db, 'anon', null, `get_public_category($1)`, [shareId])).toBeNull()
    } finally {
      await su(db, `UPDATE categories SET deleted_at = NULL WHERE user_id = $1 AND id = 'cat1'`, [A])
    }
  })
})

describe('[F-02] 组 id 跨租户碰撞（20261201000002 修复）', () => {
  // 027 把主键改成 (user_id, id) 后 sibling_groups.id 不再全局唯一，而分享链路只按 gid 定位。
  // 不变量：同一 gid 至多一个公开（未删除）行，由 BEFORE 触发器 guard_public_gid 维持；
  // 冲突时静默改回不公开（不抛错，免得普通同步批量 upsert 整批失败）。
  beforeAll(async () => {
    await su(db, `INSERT INTO private.share_stats_daily (share_kind, share_id, day, event, source, count)
                  VALUES ('g', 'g-locked', current_date, 'view', 'direct', 42)`)
  })

  const pubOf = async (uid: string, gid: string) =>
    (await su<{ is_public: boolean }>(db, `SELECT is_public FROM sibling_groups WHERE user_id = $1 AND id = $2`, [uid, gid]))[0]?.is_public

  it('他人插入同 gid 的公开组：插入成功但被改回不公开（不报错，不打断同步）', async () => {
    const r = await run(db, 'authenticated', B, `
      INSERT INTO sibling_groups (user_id, id, name, is_public, bookmark_ids) VALUES ($1, 'g-locked', '钓鱼内容', true, '[]')`, [B])
    expect(r.error).toBeNull()
    expect(await pubOf(B, 'g-locked')).toBe(false)
    expect(await pubOf(A, 'g-locked')).toBe(true)
  })

  it('UPDATE 把同 gid 的私有组改成公开同样被拦；upsert 路径同样', async () => {
    await ok(db, 'authenticated', B, `UPDATE sibling_groups SET is_public = true WHERE id = 'g-locked'`)
    expect(await pubOf(B, 'g-locked')).toBe(false)
    await ok(db, 'authenticated', B, `
      INSERT INTO sibling_groups (user_id, id, name, is_public) VALUES ($1, 'g-locked', 'x', true)
      ON CONFLICT (user_id, id) DO UPDATE SET is_public = EXCLUDED.is_public`, [B])
    expect(await pubOf(B, 'g-locked')).toBe(false)
  })

  it('受害者的带密码分享链接不会被他人同 gid 的无密码组顶替', async () => {
    const sec = await rpc<{ has_password: boolean } | null>(db, 'service_role', null, `get_share_secret($1)`, ['g-locked'])
    const pub = await rpc<{ group: { name: string } } | null>(db, 'anon', null, `get_public_group($1)`, ['g-locked'])
    const ver = await rpc<{ group: { name: string } } | null>(db, 'service_role', null, `get_public_group_verified($1)`, ['g-locked'])
    expect(sec?.has_password).toBe(true)
    expect(pub).toBeNull()
    expect(ver?.group.name).toBe('g-locked')
  })

  it('攻击者读不到受害者分享的访问统计；主人照常看得到', async () => {
    expect(await ok(db, 'authenticated', B, `SELECT * FROM get_my_share_stats(30) WHERE share_id = 'g-locked'`)).toEqual([])
    const mine = await ok<{ total: string }>(db, 'authenticated', A, `SELECT total FROM get_my_share_stats(30) WHERE share_id = 'g-locked'`)
    expect(mine.map((r) => Number(r.total))).toEqual([42])
  })

  it('原主人取消公开后 gid 释放，另一账号可以公开同 id（种子组 sg_welcome 场景）', async () => {
    await su(db, `INSERT INTO sibling_groups (user_id, id, name, is_public) VALUES ($1, 'sg_welcome', 'A 的指南', true)`, [A])
    await ok(db, 'authenticated', B, `INSERT INTO sibling_groups (user_id, id, name, is_public) VALUES ($1, 'sg_welcome', 'B 的指南', true)`, [B])
    expect(await pubOf(B, 'sg_welcome')).toBe(false)
    await ok(db, 'authenticated', A, `UPDATE sibling_groups SET is_public = false WHERE id = 'sg_welcome'`)
    await ok(db, 'authenticated', B, `UPDATE sibling_groups SET is_public = true WHERE id = 'sg_welcome'`)
    expect(await pubOf(B, 'sg_welcome')).toBe(true)
    const g = await rpc<{ group: { name: string } }>(db, 'anon', null, `get_public_group('sg_welcome')`)
    expect(g.group.name).toBe('B 的指南')
  })

  it('主人自己的公开组改名 / 改内容不受影响（只在「变成公开」时检查）', async () => {
    await ok(db, 'authenticated', A, `UPDATE sibling_groups SET name = 'renamed', updated_at_num = updated_at_num + 1 WHERE id = 'g-open'`)
    expect(await pubOf(A, 'g-open')).toBe(true)
  })

  it('从回收站恢复一个公开组时，若 gid 已被他人公开则不再公开', async () => {
    await su(db, `INSERT INTO sibling_groups (user_id, id, name, is_public, deleted_at, updated_at_num) VALUES ($1, 'g-trash', 'old', true, now(), 1)`, [A])
    await su(db, `INSERT INTO sibling_groups (user_id, id, name, is_public) VALUES ($1, 'g-trash', 'new owner', true)`, [B])
    await ok(db, 'authenticated', A, `UPDATE sibling_groups SET deleted_at = NULL, updated_at_num = 2 WHERE id = 'g-trash'`)
    expect(await pubOf(A, 'g-trash')).toBe(false)
    expect(await pubOf(B, 'g-trash')).toBe(true)
  })

  it('触发器函数不对 API 角色开放', async () => {
    for (const role of ['anon', 'authenticated']) {
      const [r] = await su<{ x: boolean }>(db, `SELECT has_function_privilege($1, 'public.guard_public_gid()', 'EXECUTE') AS x`, [role])
      expect(r.x, role).toBe(false)
    }
  })
})

describe('[F-02] 存量重复清理（迁移内 ② 段的口径）', () => {
  it('同 gid 多个公开行时只保留 created_at 最早的一行', async () => {
    // 绕过触发器模拟修复前的存量脏数据
    await su(db, `ALTER TABLE sibling_groups DISABLE TRIGGER trg_sibling_groups_public_gid_guard`)
    await su(db, `INSERT INTO sibling_groups (user_id, id, name, is_public, created_at) VALUES
      ('dup-1', 'g-dup', 'first', true, now() - interval '2 days'),
      ('dup-2', 'g-dup', 'second', true, now() - interval '1 day'),
      ('dup-3', 'g-dup', 'third', true, now())`)
    await su(db, `ALTER TABLE sibling_groups ENABLE TRIGGER trg_sibling_groups_public_gid_guard`)
    const sql = readFileSync(resolve(MIGRATIONS_DIR, '20261201000003_public_gid_guard.sql'), 'utf8')
    const dedupe = /WITH ranked AS[\s\S]*?r\.rn > 1;/.exec(sql)
    expect(dedupe).not.toBeNull()
    await su(db, dedupe![0])
    const rows = await su<{ user_id: string }>(db, `SELECT user_id FROM sibling_groups WHERE id = 'g-dup' AND is_public`)
    expect(rows).toEqual([{ user_id: 'dup-1' }])
    expect((await su(db, `SELECT 1 FROM audit_log WHERE object_id = 'g-dup' AND action = 'share_off'`)).length).toBe(2)
  })
})

describe('[F-04] 封禁对分享入口的约束（20261201000006 修复）', () => {
  beforeAll(async () => {
    await makeUser(db, 'banned-c')
    await su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ('banned-c', now() + interval '30 days')`)
    await su(db, `INSERT INTO sibling_groups (user_id, id, name) VALUES ('banned-c', 'g-banned', 'x')`)
    await su(db, `INSERT INTO categories (user_id, id, name) VALUES ('banned-c', 'cat-banned', 'x')`)
  })

  it('RPC 入口拦截被封账号', async () => {
    const r = await run(db, 'authenticated', 'banned-c', `SELECT upsert_public_category_share('cat-banned')`)
    expect(r.error?.message).toMatch(/account_banned_until/)
  })

  it('被封账号不能直接改表把组设为公开（静默改回不公开）', async () => {
    const r = await run(db, 'authenticated', 'banned-c', `UPDATE sibling_groups SET is_public = true WHERE id = 'g-banned'`)
    const [row] = await su<{ is_public: boolean }>(db, `SELECT is_public FROM sibling_groups WHERE user_id = 'banned-c' AND id = 'g-banned'`)
    expect(r.error !== null || row.is_public === false).toBe(true)
  })

  it('被封账号不能直接插表开分类分享', async () => {
    const r = await run(db, 'authenticated', 'banned-c', `
      INSERT INTO public_category_shares (id, user_id, category_id) VALUES ('cat_direct', 'banned-c', 'cat-banned')`)
    expect(r.error?.message).toMatch(/account_banned_until/)
  })

  it('被封账号同步时新建即公开的组也被改回不公开，且不留 share_on 审计', async () => {
    const r = await run(db, 'authenticated', 'banned-c', `
      INSERT INTO sibling_groups (user_id, id, name, is_public) VALUES ('banned-c', 'g-banned-new', 'x', true)`)
    expect(r.error).toBeNull()
    const [row] = await su<{ is_public: boolean }>(db, `SELECT is_public FROM sibling_groups WHERE user_id = 'banned-c' AND id = 'g-banned-new'`)
    expect(row.is_public).toBe(false)
    expect(await su(db, `SELECT 1 FROM audit_log WHERE object_id = 'g-banned-new' AND action = 'share_on'`)).toEqual([])
  })

  it('解封后可以正常公开', async () => {
    await su(db, `UPDATE user_security SET banned_until = now() - interval '1 second' WHERE user_id = 'banned-c'`)
    await ok(db, 'authenticated', 'banned-c', `UPDATE sibling_groups SET is_public = true WHERE id = 'g-banned'`)
    const [row] = await su<{ is_public: boolean }>(db, `SELECT is_public FROM sibling_groups WHERE user_id = 'banned-c' AND id = 'g-banned'`)
    expect(row.is_public).toBe(true)
    await su(db, `UPDATE user_security SET banned_until = now() + interval '30 days' WHERE user_id = 'banned-c'`)
  })
})

describe('分享统计写入', () => {
  it('record_share_event 只收白名单事件 / 合法 id，非法来源归一为 direct', async () => {
    await rpc(db, 'service_role', null, `record_share_event('g', 'g-open', 'view', 'Bad Source!')`)
    await rpc(db, 'service_role', null, `record_share_event('g', 'g-open', 'drop table', 'x')`)
    await rpc(db, 'service_role', null, `record_share_event('g', '../etc', 'view', 'x')`)
    const rows = await su<{ event: string; source: string }>(db, `SELECT event, source FROM private.share_stats_daily WHERE share_id IN ('g-open', '../etc')`)
    expect(rows).toEqual([{ event: 'view', source: 'direct' }])
  })

  it('record_share_fork 需要登录且只对存在的公开分享计数，并按用户限流', async () => {
    expect(await rpc(db, 'authenticated', null, `record_share_fork('g', 'g-open')`)).toBe(false)
    expect(await rpc(db, 'authenticated', B, `record_share_fork('g', 'g-private')`)).toBe(false)
    let okCount = 0
    for (let i = 0; i < 35; i++) if (await rpc(db, 'authenticated', B, `record_share_fork('g', 'g-open')`)) okCount++
    expect(okCount).toBe(30)
  })

  it('get_my_share_stats 只返回自己分享的统计', async () => {
    const rowsA = await ok<{ share_id: string }>(db, 'authenticated', A, `SELECT share_id FROM get_my_share_stats(30)`)
    expect(rowsA.map((r) => r.share_id)).toContain('g-open')
    const rowsAnon = await ok(db, 'authenticated', null, `SELECT * FROM get_my_share_stats(30)`)
    expect(rowsAnon).toEqual([])
  })
})
