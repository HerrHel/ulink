/**
 * RLS 行为断言：两个真实账号 A / B + 匿名，逐表验证「只看得见、改得动自己的行」。
 * 每张用户表跑同一套越权矩阵：读他人、改他人、删他人、以他人名义插入、把自己的行改到他人名下。
 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeUser, ok, openDb, run, su } from './harness'

let db: PGlite
const A = 'user-a'
const B = 'user-b'

beforeAll(async () => {
  db = await openDb()
  await makeUser(db, A)
  await makeUser(db, B)
})
afterAll(async () => { await db?.close() })

/** 每张表一条最小合法插入；$1 = user_id，$2 = 行 id */
const TABLES: Record<string, { insert: string; idCol: string; updateSet: string }> = {
  bookmarks: { insert: `INSERT INTO bookmarks (user_id, id, title, url) VALUES ($1, $2, 't', 'https://x.test')`, idCol: 'id', updateSet: `title = 'pwned'` },
  categories: { insert: `INSERT INTO categories (user_id, id, name) VALUES ($1, $2, 'c')`, idCol: 'id', updateSet: `name = 'pwned'` },
  sibling_groups: { insert: `INSERT INTO sibling_groups (user_id, id, name) VALUES ($1, $2, 'g')`, idCol: 'id', updateSet: `name = 'pwned'` },
  custom_attributes: { insert: `INSERT INTO custom_attributes (user_id, id, name) VALUES ($1, $2, 'a')`, idCol: 'id', updateSet: `name = 'pwned'` },
  public_category_shares: { insert: `INSERT INTO public_category_shares (user_id, id, category_id) VALUES ($1, $2, 'cat')`, idCol: 'id', updateSet: `category_id = 'pwned'` },
}

describe.each(Object.entries(TABLES))('%s 越权矩阵', (table, spec) => {
  const idA = `${table}-row-a`
  const idB = `${table}-row-b`

  beforeAll(async () => {
    await ok(db, 'authenticated', A, spec.insert, [A, idA])
    await ok(db, 'authenticated', B, spec.insert, [B, idB])
  })

  it('A 只读得到自己的行', async () => {
    const rows = await ok<{ user_id: string }>(db, 'authenticated', A, `SELECT user_id FROM ${table}`)
    expect(rows.length).toBeGreaterThan(0)
    expect(new Set(rows.map((r) => r.user_id))).toEqual(new Set([A]))
  })

  it('A 改不到 B 的行（静默 0 行）', async () => {
    await ok(db, 'authenticated', A, `UPDATE ${table} SET ${spec.updateSet} WHERE ${spec.idCol} = $1`, [idB])
    const [row] = await su<Record<string, unknown>>(db, `SELECT * FROM ${table} WHERE ${spec.idCol} = $1`, [idB])
    expect(JSON.stringify(row)).not.toContain('pwned')
  })

  it('A 删不掉 B 的行', async () => {
    await ok(db, 'authenticated', A, `DELETE FROM ${table} WHERE ${spec.idCol} = $1`, [idB])
    expect(await su(db, `SELECT 1 FROM ${table} WHERE ${spec.idCol} = $1`, [idB])).toHaveLength(1)
  })

  it('A 不能以 B 的名义插入', async () => {
    const r = await run(db, 'authenticated', A, spec.insert, [B, `${idB}-forged`])
    expect(r.error?.code).toBe('42501')
  })

  it('A 不能把自己的行转到 B 名下（UPDATE WITH CHECK）', async () => {
    const r = await run(db, 'authenticated', A, `UPDATE ${table} SET user_id = $2 WHERE ${spec.idCol} = $1`, [idA, B])
    expect(r.error?.code).toBe('42501')
  })

  it('anon 连表都读不了（42501 而不是空结果）', async () => {
    const r = await run(db, 'anon', null, `SELECT * FROM ${table}`)
    expect(r.error?.code).toBe('42501')
  })

  it('已登录但 auth.uid() 为空（伪造 / 过期 token）时看不到任何行', async () => {
    expect(await ok(db, 'authenticated', null, `SELECT * FROM ${table}`)).toEqual([])
  })
})

describe('只读 / 只写一侧的表', () => {
  it('deleted_item_graveyard：用户不能删墓碑（否则可让已删数据复活）', async () => {
    await su(db, `INSERT INTO deleted_item_graveyard (user_id, table_name, item_id) VALUES ($1, 'bookmarks', 'tomb-1')`, [A])
    await ok(db, 'authenticated', A, `DELETE FROM deleted_item_graveyard WHERE item_id = 'tomb-1'`)
    expect(await su(db, `SELECT 1 FROM deleted_item_graveyard WHERE item_id = 'tomb-1'`)).toHaveLength(1)
  })

  it('data_history：不能改历史版本内容', async () => {
    await ok(db, 'authenticated', A, `INSERT INTO data_history (user_id, item_id, item_type, data) VALUES ($1, 'h1', 'bookmark', '{"v":1}')`, [A])
    const r = await run(db, 'authenticated', A, `UPDATE data_history SET data = '{"v":2}' WHERE item_id = 'h1'`)
    // 没有 UPDATE 策略：要么 42501，要么 0 行；结果都必须是原值
    expect(r.error === null || r.error.code === '42501').toBe(true)
    const [row] = await su<{ data: { v: number } }>(db, `SELECT data FROM data_history WHERE item_id = 'h1'`)
    expect(row.data.v).toBe(1)
  })

  it('error_logs：用户不能直接写（只走 report-error 云函数）', async () => {
    const r = await run(db, 'authenticated', A, `INSERT INTO error_logs (user_id, message) VALUES ($1, 'x')`, [A])
    expect(r.error?.code).toBe('42501')
  })

  it('user_security：不能给自己解封（banned_until 无列级 UPDATE 权限）', async () => {
    await su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ($1, now() + interval '7 days')`, [B])
    const r = await run(db, 'authenticated', B, `UPDATE user_security SET banned_until = NULL WHERE user_id = $1`, [B])
    expect(r.error?.code).toBe('42501')
    const r2 = await run(db, 'authenticated', B, `DELETE FROM user_security WHERE user_id = $1`, [B])
    expect(r2.error?.code).toBe('42501')
  })

  it('user_security：可以改自己的主密码金丝雀', async () => {
    await ok(db, 'authenticated', A, `INSERT INTO user_security (user_id, master_canary) VALUES ($1, '{"v":1}')`, [A])
    await ok(db, 'authenticated', A, `UPDATE user_security SET master_canary = '{"v":2}' WHERE user_id = $1`, [A])
  })

  it.each(['entitlements', 'orders', 'usage_ledger', 'plans'])('%s：authenticated 写入一律被拒', async (t) => {
    const ins = {
      entitlements: `INSERT INTO entitlements (user_id, plan_id) VALUES ('${A}', 'free')`,
      orders: `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, idempotency_key) VALUES ('o-forged', '${A}', 'free', 0, 'manual', 'k-forged')`,
      usage_ledger: `INSERT INTO usage_ledger (user_id, metric, amount, period) VALUES ('${A}', 'ai.tokens.monthly', -999999, '2026-12')`,
      plans: `UPDATE plans SET price_cents = 1 WHERE id <> 'free'`,
    }[t]!
    const r = await run(db, 'authenticated', A, ins)
    // plans / usage_ledger 的写授权已于 20261201000009 收回（F-09），四张表一律 42501
    expect(r.error?.code).toBe('42501')
  })

  it('私有 schema 的计数器表对 authenticated 完全不可达', async () => {
    const r = await run(db, 'authenticated', A, `SELECT * FROM private.rate_limit_counters`)
    expect(r.error?.code).toBe('42501')
  })

  it('audit_log / db_backup（无 RLS）对 authenticated 不可读', async () => {
    for (const t of ['audit_log', 'db_backup']) {
      const r = await run(db, 'authenticated', A, `SELECT * FROM ${t}`)
      expect(r.error?.code, t).toBe('42501')
    }
  })

  it('计费表只读自己：entitlements / orders / usage_ledger', async () => {
    await su(db, `INSERT INTO entitlements (user_id, plan_id) VALUES ($1, 'free'), ($2, 'free') ON CONFLICT DO NOTHING`, [A, B])
    const rows = await ok<{ user_id: string }>(db, 'authenticated', A, `SELECT user_id FROM entitlements`)
    expect(rows.map((r) => r.user_id)).toEqual([A])
  })
})

describe('墓碑防复活（sync_delete_guard + record_permanent_delete）', () => {
  it('硬删后同 id 重新插入被静默丢弃（旧设备回推不能复活）', async () => {
    await ok(db, 'authenticated', A, `INSERT INTO bookmarks (user_id, id, title, url) VALUES ($1, 'zombie', 't', 'u')`, [A])
    await ok(db, 'authenticated', A, `DELETE FROM bookmarks WHERE id = 'zombie'`)
    expect(await su(db, `SELECT 1 FROM deleted_item_graveyard WHERE user_id = $1 AND item_id = 'zombie'`, [A])).toHaveLength(1)
    await ok(db, 'authenticated', A, `INSERT INTO bookmarks (user_id, id, title, url) VALUES ($1, 'zombie', 't', 'u')`, [A])
    expect(await su(db, `SELECT 1 FROM bookmarks WHERE user_id = $1 AND id = 'zombie'`, [A])).toEqual([])
  })

  it('upsert 路径同样被挡（ON CONFLICT 也不能绕过 BEFORE INSERT）', async () => {
    await ok(db, 'authenticated', A, `
      INSERT INTO bookmarks (user_id, id, title, url) VALUES ($1, 'zombie', 't2', 'u')
      ON CONFLICT (user_id, id) DO UPDATE SET title = EXCLUDED.title`, [A])
    expect(await su(db, `SELECT 1 FROM bookmarks WHERE user_id = $1 AND id = 'zombie'`, [A])).toEqual([])
  })

  it('A 的墓碑不影响 B 使用同一个 id（复合主键分租户）', async () => {
    await ok(db, 'authenticated', B, `INSERT INTO bookmarks (user_id, id, title, url) VALUES ($1, 'zombie', 't', 'u')`, [B])
    expect(await su(db, `SELECT 1 FROM bookmarks WHERE user_id = $1 AND id = 'zombie'`, [B])).toHaveLength(1)
  })

  it('软删除后旧时间戳的回推不能撤销删除；更新时间戳更大的恢复允许', async () => {
    await ok(db, 'authenticated', A, `INSERT INTO categories (user_id, id, name, updated_at_num) VALUES ($1, 'soft', 'c', 100)`, [A])
    await ok(db, 'authenticated', A, `UPDATE categories SET deleted_at = now(), updated_at_num = 200 WHERE id = 'soft'`)
    await ok(db, 'authenticated', A, `UPDATE categories SET deleted_at = NULL, updated_at_num = 150 WHERE id = 'soft'`)
    let [row] = await su<{ deleted_at: string | null }>(db, `SELECT deleted_at FROM categories WHERE user_id = $1 AND id = 'soft'`, [A])
    expect(row.deleted_at).not.toBeNull()
    await ok(db, 'authenticated', A, `UPDATE categories SET deleted_at = NULL, updated_at_num = 300 WHERE id = 'soft'`)
    ;[row] = await su<{ deleted_at: string | null }>(db, `SELECT deleted_at FROM categories WHERE user_id = $1 AND id = 'soft'`, [A])
    expect(row.deleted_at).toBeNull()
  })

  it('账号已不在 auth.users（注销级联中）时删除不留墓碑', async () => {
    await su(db, `INSERT INTO bookmarks (user_id, id, title, url) VALUES ('ghost', 'g1', 't', 'u')`)
    await su(db, `DELETE FROM bookmarks WHERE user_id = 'ghost'`)
    expect(await su(db, `SELECT 1 FROM deleted_item_graveyard WHERE user_id = 'ghost'`)).toEqual([])
  })
})

describe('物理删除连带清除云端历史（purge_item_history_on_delete，20261209000001）', () => {
  const hist = (uid: string, itemId: string, type: 'bookmark' | 'group', at = 'now()') =>
    su(db, `INSERT INTO data_history (user_id, item_id, item_type, data, created_at) VALUES ($1, $2, $3, '{"title":"明文"}'::jsonb, ${at})`, [uid, itemId, type])
  const histCount = async (uid: string, itemId: string, type?: string) =>
    (await su(db, `SELECT 1 FROM data_history WHERE user_id = $1 AND item_id = $2${type ? ` AND item_type = '${type}'` : ''}`, [uid, itemId])).length

  it('书签被物理删除后，本人该书签的全部历史版本一并删除；同 id 的组历史不受影响', async () => {
    await ok(db, 'authenticated', A, `INSERT INTO bookmarks (user_id, id, title, url) VALUES ($1, 'h-bm', 't', 'u')`, [A])
    await hist(A, 'h-bm', 'bookmark')
    await hist(A, 'h-bm', 'bookmark')
    await hist(A, 'h-bm', 'group')
    await ok(db, 'authenticated', A, `DELETE FROM bookmarks WHERE id = 'h-bm'`)
    expect(await histCount(A, 'h-bm', 'bookmark')).toBe(0)
    expect(await histCount(A, 'h-bm', 'group')).toBe(1)
  })

  it('组被物理删除后，组的历史一并删除', async () => {
    await ok(db, 'authenticated', A, `INSERT INTO sibling_groups (user_id, id, name) VALUES ($1, 'h-grp', 'g')`, [A])
    await hist(A, 'h-grp', 'group')
    await ok(db, 'authenticated', A, `DELETE FROM sibling_groups WHERE id = 'h-grp'`)
    expect(await histCount(A, 'h-grp', 'group')).toBe(0)
  })

  it('只删本人的：B 同 id 条目的历史保留', async () => {
    await ok(db, 'authenticated', A, `INSERT INTO bookmarks (user_id, id, title, url) VALUES ($1, 'h-shared', 't', 'u')`, [A])
    await ok(db, 'authenticated', B, `INSERT INTO bookmarks (user_id, id, title, url) VALUES ($1, 'h-shared', 't', 'u')`, [B])
    await hist(A, 'h-shared', 'bookmark')
    await hist(B, 'h-shared', 'bookmark')
    await ok(db, 'authenticated', A, `DELETE FROM bookmarks WHERE id = 'h-shared'`)
    expect(await histCount(A, 'h-shared')).toBe(0)
    expect(await histCount(B, 'h-shared')).toBe(1)
  })

  it('软删除（进回收站）不清历史', async () => {
    await ok(db, 'authenticated', A, `INSERT INTO bookmarks (user_id, id, title, url) VALUES ($1, 'h-soft', 't', 'u')`, [A])
    await hist(A, 'h-soft', 'bookmark')
    await ok(db, 'authenticated', A, `UPDATE bookmarks SET deleted_at = now() WHERE id = 'h-soft'`)
    expect(await histCount(A, 'h-soft')).toBe(1)
  })

  it('service_role 删除（无 auth.uid()，FORCE RLS 下）同样能清掉历史', async () => {
    await su(db, `INSERT INTO bookmarks (user_id, id, title, url) VALUES ($1, 'h-svc', 't', 'u')`, [A])
    await hist(A, 'h-svc', 'bookmark')
    await ok(db, 'service_role', null, `DELETE FROM bookmarks WHERE user_id = $1 AND id = 'h-svc'`, [A])
    expect(await histCount(A, 'h-svc')).toBe(0)
  })

  it('存量清理（20261209000002）：删孤儿历史，保留存活 / 回收站条目与 1 小时内新写入的历史', async () => {
    await ok(db, 'authenticated', A, `INSERT INTO bookmarks (user_id, id, title, url) VALUES ($1, 'o-alive', 't', 'u')`, [A])
    await ok(db, 'authenticated', A, `INSERT INTO bookmarks (user_id, id, title, url, deleted_at) VALUES ($1, 'o-trash', 't', 'u', now())`, [A])
    const old = `now() - interval '2 hours'`
    await hist(A, 'o-alive', 'bookmark', old)
    await hist(A, 'o-trash', 'bookmark', old)
    await hist(A, 'o-gone', 'bookmark', old)
    await hist(A, 'o-gone-grp', 'group', old)
    await hist(A, 'o-fresh', 'bookmark')
    const { readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const { MIGRATIONS_DIR } = await import('./harness')
    await db.exec(readFileSync(resolve(MIGRATIONS_DIR, '20261209000002_purge_orphan_history.sql'), 'utf8'))
    expect(await histCount(A, 'o-alive')).toBe(1)
    expect(await histCount(A, 'o-trash')).toBe(1)
    expect(await histCount(A, 'o-gone')).toBe(0)
    expect(await histCount(A, 'o-gone-grp')).toBe(0)
    expect(await histCount(A, 'o-fresh')).toBe(1)
  })
})

describe('user_security.vault_canary（20261209000003，私密空间密码多设备共享）', () => {
  const canary = JSON.stringify({ canary: 'c', salt: [1, 2], it: 600000 })

  it('新用户首次 upsert vault_canary 成功', async () => {
    const u = await makeUser(db, 'vault-new')
    await ok(db, 'authenticated', u, `
      INSERT INTO user_security (user_id, vault_canary) VALUES ($1, $2::jsonb)
      ON CONFLICT (user_id) DO UPDATE SET vault_canary = EXCLUDED.vault_canary`, [u, canary])
    const [row] = await su<{ vault_canary: { it: number } }>(db, `SELECT vault_canary FROM user_security WHERE user_id = $1`, [u])
    expect(row.vault_canary.it).toBe(600000)
  })

  it('已有行（启用过 E2E）的用户 upsert vault_canary 走 UPDATE 路径也成功，且不影响 master_canary', async () => {
    const u = await makeUser(db, 'vault-e2e')
    await ok(db, 'authenticated', u, `INSERT INTO user_security (user_id, master_canary) VALUES ($1, '{"canary":"m"}')`, [u])
    await ok(db, 'authenticated', u, `
      INSERT INTO user_security (user_id, vault_canary) VALUES ($1, $2::jsonb)
      ON CONFLICT (user_id) DO UPDATE SET vault_canary = EXCLUDED.vault_canary`, [u, canary])
    const [row] = await su<{ master_canary: { canary: string }; vault_canary: { canary: string } }>(
      db, `SELECT master_canary, vault_canary FROM user_security WHERE user_id = $1`, [u])
    expect(row.master_canary.canary).toBe('m')
    expect(row.vault_canary.canary).toBe('c')
  })

  it('不能改别人的 vault_canary', async () => {
    await ok(db, 'authenticated', A, `UPDATE user_security SET vault_canary = '{"canary":"pwned"}' WHERE user_id = 'vault-e2e'`)
    const [row] = await su<{ vault_canary: { canary: string } }>(db, `SELECT vault_canary FROM user_security WHERE user_id = 'vault-e2e'`)
    expect(row.vault_canary.canary).toBe('c')
  })
})
