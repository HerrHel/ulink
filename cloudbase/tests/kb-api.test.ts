/**
 * 开放 API / 远程 MCP（P1 云轨只读）数据库契约：20261209000004 / 000005
 *
 * 锁死：
 * - 令牌只存哈希，明文只在创建时返回一次；创建需要 api.access 权益且受 api.tokens.max 限制
 * - 列出 / 吊销只作用于本人令牌；吊销与过期立即失效
 * - consume_api_access：无权益拒绝、过期回落免费档、日额度按账号时区计数
 * - 只读数据 RPC：凭证列（username / password）与分享密码哈希从不出库；只返回本人、未删除的数据
 * - 全部 kb-api 专用函数对 anon / authenticated 不可达
 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeUser, ok, openDb, rpc, run, su } from './harness'

let db: PGlite
const PRO = 'kb-pro'
const PRO2 = 'kb-pro-2'
const FREE = 'kb-free'

const API_FEATURES = JSON.stringify({ 'api.access': true, 'api.requests.daily': 3, 'api.tokens.max': 2 })

async function grantPro(uid: string, expiresSql = `now() + interval '30 days'`) {
  await su(db, `INSERT INTO entitlements (user_id, plan_id, status, expires_at, feature_overrides)
                VALUES ($1, 'plus_monthly', 'active', ${expiresSql}, $2::jsonb)
                ON CONFLICT (user_id) DO UPDATE SET expires_at = EXCLUDED.expires_at, feature_overrides = EXCLUDED.feature_overrides`,
  [uid, API_FEATURES])
}

const sha = async (t: string) => (await su<{ h: string }>(db, `SELECT encode(sha256(convert_to($1,'UTF8')),'hex') h`, [t]))[0].h

beforeAll(async () => {
  db = await openDb()
  await makeUser(db, PRO)
  await makeUser(db, PRO2)
  await makeUser(db, FREE)
  await grantPro(PRO)
  await grantPro(PRO2)
})
afterAll(async () => { await db?.close() })

describe('令牌自助管理', () => {
  it('免费账号不能创建令牌', async () => {
    const r = await rpc<{ ok: boolean; reason: string }>(db, 'authenticated', FREE, `create_my_api_token('x', 90)`)
    expect(r).toMatchObject({ ok: false, reason: 'not_entitled' })
  })

  it('未登录不能创建令牌', async () => {
    const r = await run(db, 'anon', null, `SELECT create_my_api_token('x', 90)`)
    expect(r.error?.code).toBe('42501')
  })

  it('PRO 创建：返回一次明文 ulk_ 令牌，库里只有哈希；有效期只能是 30/90/365 天', async () => {
    const bad = await rpc<{ ok: boolean; reason: string }>(db, 'authenticated', PRO, `create_my_api_token('x', 7)`)
    expect(bad).toMatchObject({ ok: false, reason: 'bad_days' })

    const r = await rpc<{ ok: boolean; token: string; prefix: string }>(db, 'authenticated', PRO, `create_my_api_token('我的脚本', 90)`)
    expect(r.ok).toBe(true)
    expect(r.token).toMatch(/^ulk_[0-9a-f]{64}$/)
    expect(r.prefix).toBe(r.token.slice(0, 12))
    const rows = await su<Record<string, unknown>>(db, `SELECT * FROM private.api_tokens WHERE user_id = $1`, [PRO])
    expect(rows).toHaveLength(1)
    expect(JSON.stringify(rows)).not.toContain(r.token)
    expect(rows[0].token_hash).toBe(await sha(r.token))
  })

  it('数量上限（api.tokens.max = 2）', async () => {
    await rpc(db, 'authenticated', PRO, `create_my_api_token('第二个', 30)`)
    const r = await rpc<{ ok: boolean; reason: string; max: number }>(db, 'authenticated', PRO, `create_my_api_token('第三个', 30)`)
    expect(r).toMatchObject({ ok: false, reason: 'too_many_tokens', max: 2 })
  })

  it('列出只含本人、不含哈希；不能吊销别人的令牌', async () => {
    const mine = await ok<Record<string, unknown>>(db, 'authenticated', PRO, `SELECT * FROM list_my_api_tokens()`)
    expect(mine).toHaveLength(2)
    expect(Object.keys(mine[0])).not.toContain('token_hash')
    expect(await ok(db, 'authenticated', PRO2, `SELECT * FROM list_my_api_tokens()`)).toHaveLength(0)
    const victim = mine[0].id as string
    expect(await rpc<boolean>(db, 'authenticated', PRO2, `revoke_my_api_token($1)`, [victim])).toBe(false)
    expect(await ok(db, 'authenticated', PRO, `SELECT * FROM list_my_api_tokens()`)).toHaveLength(2)
  })

  it('API 角色无法直接读写令牌表', async () => {
    for (const role of ['anon', 'authenticated'] as const) {
      const r = await run(db, role, PRO, `SELECT * FROM private.api_tokens`)
      expect(r.error?.code).toBe('42501')
    }
  })
})

describe('api_resolve_token', () => {
  it('有效令牌解析出本人 uid 与 scopes；吊销后立即失效', async () => {
    const t = await rpc<{ token: string; id: string }>(db, 'authenticated', PRO2, `create_my_api_token('resolve', 30)`)
    const h = await sha(t.token)
    const r = await rpc<{ ok: boolean; uid: string; scopes: string[] }>(db, 'service_role', null, `api_resolve_token($1)`, [h])
    expect(r).toMatchObject({ ok: true, uid: PRO2, scopes: ['kb:read'] })
    await rpc(db, 'authenticated', PRO2, `revoke_my_api_token($1)`, [t.id])
    expect(await rpc(db, 'service_role', null, `api_resolve_token($1)`, [h])).toMatchObject({ ok: false, reason: 'invalid_token' })
  })

  it('过期令牌失效；非法哈希格式直接拒绝', async () => {
    const t = await rpc<{ token: string; id: string }>(db, 'authenticated', PRO2, `create_my_api_token('exp', 30)`)
    await su(db, `UPDATE private.api_tokens SET expires_at = now() - interval '1 second' WHERE id = $1`, [t.id])
    expect(await rpc(db, 'service_role', null, `api_resolve_token($1)`, [await sha(t.token)])).toMatchObject({ ok: false })
    expect(await rpc(db, 'service_role', null, `api_resolve_token('not-a-hash')`)).toMatchObject({ ok: false, reason: 'invalid_token' })
  })
})

describe('consume_api_access：权益与额度', () => {
  const TOKEN_ID = '00000000-0000-4000-8000-000000000001'

  it('日额度 3 次：第 4 次 quota_exceeded', async () => {
    for (let i = 0; i < 3; i++) {
      expect(await rpc(db, 'service_role', null, `consume_api_access($1, $2::uuid)`, [PRO, TOKEN_ID])).toMatchObject({ ok: true, limit: 3 })
    }
    expect(await rpc(db, 'service_role', null, `consume_api_access($1, $2::uuid)`, [PRO, TOKEN_ID]))
      .toMatchObject({ ok: false, reason: 'quota_exceeded', scope: 'daily' })
  })

  it('免费账号 not_entitled', async () => {
    expect(await rpc(db, 'service_role', null, `consume_api_access($1, $2::uuid)`, [FREE, TOKEN_ID]))
      .toMatchObject({ ok: false, reason: 'not_entitled' })
  })

  it('封禁中：不能建新令牌，已有令牌也不放行；解封后恢复', async () => {
    const u = await makeUser(db, 'kb-banned')
    await grantPro(u)
    const ban = (sql: string) => su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ($1, ${sql}) ON CONFLICT (user_id) DO UPDATE SET banned_until = EXCLUDED.banned_until`, [u])
    const create = () => rpc(db, 'authenticated', u, `create_my_api_token('x', 30)`)
    const consume = () => rpc(db, 'service_role', null, `consume_api_access($1, $2::uuid)`, [u, '00000000-0000-4000-8000-000000000009'])
    await ban(`now() + interval '1 day'`)
    expect(await create()).toMatchObject({ ok: false, reason: 'banned' })
    expect(await consume()).toMatchObject({ ok: false, reason: 'banned' })
    await ban('NULL')
    expect(await create()).toMatchObject({ ok: true })
    expect(await consume()).toMatchObject({ ok: true })
  })

  it('PRO 过期：回落免费档 → not_entitled', async () => {
    const u = await makeUser(db, 'kb-expired')
    await grantPro(u, `now() - interval '1 day'`)
    expect(await rpc(db, 'service_role', null, `consume_api_access($1, $2::uuid)`, [u, TOKEN_ID]))
      .toMatchObject({ ok: false, reason: 'not_entitled' })
  })
})

describe('只读数据 RPC：凭证不出库、只看本人', () => {
  beforeAll(async () => {
    await su(db, `INSERT INTO bookmarks (user_id, id, title, url, username, password, notes, use_count)
                  VALUES ($1, 'kb-b1', 'React 文档', 'https://react.dev', 'secret-user-ZZ', '{"encrypted":true,"data":"PWDATA-ZZ","iv":"i","salt":"s"}', '前端 100%_完成', 5),
                         ($1, 'kb-b2', '已删除的', 'https://gone.example', '', '""', '', 0),
                         ($2, 'kb-b1', '别人的书签', 'https://other.example', 'other-user', '""', '', 0)`, [PRO, PRO2])
    await su(db, `UPDATE bookmarks SET deleted_at = now() WHERE user_id = $1 AND id = 'kb-b2'`, [PRO])
    await su(db, `INSERT INTO sibling_groups (user_id, id, name, notes, share_password_hash)
                  VALUES ($1, 'kb-g1', '前端笔记', '<p>hooks</p>', 'SHAREHASH-ZZ')`, [PRO])
  })

  it('corpus：不含 username / password / share_password_hash，不含已删除与他人数据', async () => {
    const c = await rpc<{ bookmarks: Array<{ id: string; title: string }>; groups: unknown[] }>(db, 'service_role', null, `api_kb_corpus($1)`, [PRO])
    const text = JSON.stringify(c)
    for (const leak of ['secret-user-ZZ', 'PWDATA-ZZ', 'SHAREHASH-ZZ', 'username', 'password', 'share_password_hash', '别人的书签']) {
      expect(text).not.toContain(leak)
    }
    expect(c.bookmarks.map((b) => b.id)).toEqual(['kb-b1'])
    expect(c.groups).toHaveLength(1)
  })

  it('get：只取本人未删除的；他人同 id 取不到；单条也不含凭证', async () => {
    const b = await rpc<Record<string, unknown>>(db, 'service_role', null, `api_kb_get($1, 'bookmark', 'kb-b1')`, [PRO])
    expect(b.title).toBe('React 文档')
    expect(JSON.stringify(b)).not.toContain('secret-user-ZZ')
    expect(await rpc(db, 'service_role', null, `api_kb_get($1, 'bookmark', 'kb-b2')`, [PRO])).toBeNull()
    expect(await rpc(db, 'service_role', null, `api_kb_get($1, 'bookmark', 'kb-b1')`, [FREE])).toBeNull()
    const g = await rpc<Record<string, unknown>>(db, 'service_role', null, `api_kb_get($1, 'group', 'kb-g1')`, [PRO])
    expect(JSON.stringify(g)).not.toContain('SHAREHASH-ZZ')
  })

  it('keyword_search：LIKE 通配符按字面匹配；空查询返回空', async () => {
    const hit = await rpc<{ bookmarks: unknown[] }>(db, 'service_role', null, `api_kb_keyword_search($1, '100%_完成', 10)`, [PRO])
    expect(hit.bookmarks).toHaveLength(1)
    // 'R%t' 若被当作通配符会匹配 'React'；按字面处理则无命中
    const wildcard = await rpc<{ bookmarks: unknown[] }>(db, 'service_role', null, `api_kb_keyword_search($1, 'R%t', 10)`, [PRO])
    expect(wildcard.bookmarks).toHaveLength(0)
    const underscore = await rpc<{ bookmarks: unknown[] }>(db, 'service_role', null, `api_kb_keyword_search($1, 'R_act', 10)`, [PRO])
    expect(underscore.bookmarks).toHaveLength(0)
    const empty = await rpc<{ bookmarks: unknown[]; groups: unknown[] }>(db, 'service_role', null, `api_kb_keyword_search($1, '  ', 10)`, [PRO])
    expect(empty.bookmarks).toHaveLength(0)
    expect(empty.groups).toHaveLength(0)
  })

  it('stats.version：物理删除也会让版本号变化（缓存失效）', async () => {
    await su(db, `UPDATE bookmarks SET updated_at_num = 1800000000000 WHERE user_id = $1 AND id = 'kb-b1'`, [PRO])
    const stats = () => rpc<{ version: string; bookmarks: number }>(db, 'service_role', null, `api_kb_stats($1)`, [PRO])
    const before = await stats()
    expect(before.bookmarks).toBe(1)
    expect(await stats()).toEqual(before)
    await su(db, `DELETE FROM bookmarks WHERE user_id = $1 AND id = 'kb-b2'`, [PRO])
    const after = await stats()
    expect(after.bookmarks).toBe(1)
    expect(after.version).not.toBe(before.version)
    await su(db, `UPDATE bookmarks SET title = '离线修改', updated_at_num = 1 WHERE user_id = $1 AND id = 'kb-b1'`, [PRO])
    expect((await stats()).version).not.toBe(after.version)
  })

  it('按需读取组与分类：按顺序取前 100 个有效成员，排除回收站和他人的同名记录', async () => {
    await su(db, `INSERT INTO categories (user_id,id,name,"order") VALUES
      ($1,'detail-cat','本人',1),($1,'detail-empty','空分类',2),($2,'detail-cat','他人',1)`, [FREE, PRO2])
    await su(db, `INSERT INTO bookmarks (user_id,id,title,url,category_id,username)
      SELECT $1,'detail-'||i,'标题','https://example.org/'||i,'detail-cat','private-ZZ'
      FROM generate_series(1,102) i`, [FREE])
    await su(db, `UPDATE bookmarks SET deleted_at=now() WHERE user_id=$1 AND id='detail-102'`, [FREE])
    const ids = ['kb-b1', ...Array.from({ length: 102 }, (_, i) => 'detail-' + (102 - i))]
    await su(db, `INSERT INTO sibling_groups (user_id,id,name,category_id,bookmark_ids,share_password_hash)
      VALUES ($1,'detail-g','组','detail-cat',$2::jsonb,'hash-ZZ')`, [FREE, JSON.stringify(ids)])
    const group = await rpc<{ bookmarks: { id: string }[] }>(db, 'service_role', null,
      `api_kb_detail($1,'group','detail-g')`, [FREE])
    expect(group).toMatchObject({ categoryName: '本人', bookmarkCount: 103 })
    expect(group.bookmarks.map(b => b.id)).toEqual(ids.slice(2, 102))
    expect(JSON.stringify(group)).not.toMatch(/private-ZZ|hash-ZZ|他人|bookmarkIds/)
    expect(await rpc(db, 'service_role', null, `api_kb_detail($1,'bookmark','detail-102')`, [FREE])).toBeNull()
    expect(await rpc(db, 'service_role', null, `api_kb_categories($1)`, [FREE])).toEqual({ categories: [
      { id: 'detail-cat', name: '本人', bookmarks: 101, groups: 1 },
      { id: 'detail-empty', name: '空分类', bookmarks: 0, groups: 0 },
    ] })
  })

  it('kb-api 专用函数对 anon / authenticated 不可达', async () => {
    const calls = [
      `api_kb_detail('${PRO}', 'bookmark', 'kb-b1')`, `api_kb_categories('${PRO}')`,
      `api_resolve_token('x')`, `consume_api_access('${PRO}', '00000000-0000-4000-8000-000000000001'::uuid)`,
      `api_kb_stats('${PRO}')`, `api_kb_corpus('${PRO}')`, `api_kb_keyword_search('${PRO}', 'a')`, `api_kb_get('${PRO}', 'bookmark', 'kb-b1')`,
    ]
    for (const role of ['anon', 'authenticated'] as const) {
      for (const c of calls) {
        const r = await run(db, role, PRO, `SELECT ${c}`)
        expect(r.error?.code, `${role} ${c}`).toBe('42501')
      }
    }
  })
})

describe('写入（20261230000001）：只能新增，不能改写', () => {
  const W = 'kb-writer'
  let writeId = '', readId = ''
  const add = (tok: string, url: string, extra: { uid?: string; title?: string; notes?: string; cat?: string | null } = {}) =>
    rpc<{ ok: boolean; reason?: string; created?: boolean; item: { id: string } }>(db, 'service_role', null,
      `api_kb_add_bookmark($1, $2::uuid, $3, $4, $5, $6)`, [extra.uid ?? W, tok, url, extra.title ?? '标题', extra.notes ?? '', extra.cat ?? null])
  const note = (tok: string, id: string, text: string, uid = W) =>
    rpc<{ ok: boolean; reason?: string; appended?: boolean }>(db, 'service_role', null, `api_kb_append_note($1, $2::uuid, $3, $4)`, [uid, tok, id, text])
  const row = async (id: string) => (await su<Record<string, any>>(db, `SELECT * FROM bookmarks WHERE user_id = $1 AND id = $2`, [W, id]))[0]

  beforeAll(async () => {
    await makeUser(db, W)
    await grantPro(W)
    await su(db, `INSERT INTO categories (user_id, id, name) VALUES ($1, 'w-cat', '设计'), ($2, 'other-cat', '别人的')`, [W, PRO2])
    const r = await rpc<{ id: string; scopes: string[] }>(db, 'authenticated', W, `create_my_api_token(p_label => '只读', p_days => 30)`)
    expect(r.scopes).toEqual(['kb:read'])
    const w = await rpc<{ id: string; scopes: string[] }>(db, 'authenticated', W, `create_my_api_token(p_label => '可写', p_days => 30, p_write => true)`)
    expect(w.scopes).toEqual(['kb:read', 'kb:write'])
    readId = r.id
    writeId = w.id
  })

  it('只读令牌、别人的令牌、已吊销的令牌都不能写', async () => {
    expect(await add(readId, 'https://no.example')).toMatchObject({ ok: false, reason: 'insufficient_scope' })
    expect(await add(writeId, 'https://no.example', { uid: PRO2 })).toMatchObject({ ok: false, reason: 'insufficient_scope' })
    await su(db, `UPDATE private.api_tokens SET revoked_at = now() WHERE id = $1`, [writeId])
    expect(await add(writeId, 'https://no.example')).toMatchObject({ ok: false, reason: 'insufficient_scope' })
    await su(db, `UPDATE private.api_tokens SET revoked_at = NULL WHERE id = $1`, [writeId])
    expect(await su(db, `SELECT 1 FROM bookmarks WHERE url = 'https://no.example'`)).toHaveLength(0)
  })

  it('新增：能被增量同步取回；同网址再存返回原有那条', async () => {
    const before = (await su<{ t: string }>(db, `SELECT (now() - interval '1 second')::text t`))[0].t
    const a = await add(writeId, 'https://remove.bg/', { title: '抠图', notes: '去背景', cat: 'w-cat' })
    expect(a).toMatchObject({ ok: true, created: true, item: { title: '抠图', categoryName: '设计' } })
    const r = await row(a.item.id)
    expect(r).toMatchObject({ category_id: 'w-cat', username: '', password: '', deleted_at: null, parent_id: null })
    expect(Math.abs(Number(r.updated_at_num) - Date.now())).toBeLessThan(120_000)
    const delta = await rpc<{ bookmarks: Array<{ id: string }> }>(db, 'authenticated', W, `sync_delta_v1($1::timestamptz, '{}')`, [before])
    expect(delta.bookmarks.map((b) => b.id)).toContain(a.item.id)
    expect(await add(writeId, 'https://remove.bg', { title: '另一个名字' })).toMatchObject({ ok: true, created: false, item: { id: a.item.id, title: '抠图' } })
    expect(await su(db, `SELECT 1 FROM bookmarks WHERE user_id = $1`, [W])).toHaveLength(1)
  })

  it('分类必须是本人的；网址只收 http(s)', async () => {
    expect(await add(writeId, 'https://c.example', { cat: 'other-cat' })).toMatchObject({ ok: false, reason: 'category_not_found' })
    for (const u of ['javascript:alert(1)', 'https://a b', '']) expect(await add(writeId, u)).toMatchObject({ ok: false, reason: 'bad_args' })
  })

  it('追加备注：原文不动、时间推进、重试不重复；密文与他人、回收站的书签不写', async () => {
    const id = (await su<{ id: string }>(db, `SELECT id FROM bookmarks WHERE user_id = $1`, [W]))[0].id
    await su(db, `UPDATE bookmarks SET updated_at_num = 9000000000000 WHERE user_id = $1`, [W])
    expect(await note(writeId, id, '每天免费 1 张')).toMatchObject({ ok: true, appended: true })
    expect(await note(writeId, id, '每天免费 1 张')).toMatchObject({ ok: true, appended: false })
    expect(await row(id)).toMatchObject({ notes: '去背景\n每天免费 1 张' })
    expect(Number((await row(id)).updated_at_num)).toBe(9000000000001)
    expect(await note(writeId, 'kb-b1', 'x')).toMatchObject({ ok: false, reason: 'not_found' })
    const cipher = 'A'.repeat(43) + '=.' + 'B'.repeat(16) + '.' + 'C'.repeat(24)
    await su(db, `INSERT INTO bookmarks (user_id, id, notes, deleted_at) VALUES ($1, 'w-cipher', $2, NULL), ($1, 'w-gone', '', now())`, [W, cipher])
    expect(await note(writeId, 'w-cipher', 'x')).toMatchObject({ ok: false, reason: 'encrypted' })
    expect((await row('w-cipher')).notes).toBe(cipher)
    expect(await note(writeId, 'w-gone', 'x')).toMatchObject({ ok: false, reason: 'not_found' })
  })

  it('每日写入上限；重复项不占次数', async () => {
    await su(db, `UPDATE entitlements SET feature_overrides = feature_overrides || '{"api.writes.daily": 4}' WHERE user_id = $1`, [W])
    for (const n of [1, 2]) expect(await add(writeId, `https://q${n}.example`)).toMatchObject({ created: true })
    expect(await add(writeId, 'https://q3.example')).toMatchObject({ ok: false, reason: 'writes_exceeded' })
    expect(await add(writeId, 'https://q1.example')).toMatchObject({ ok: true, created: false })
  })

  it('会员到期、封禁、已注销都不能写', async () => {
    await su(db, `UPDATE entitlements SET expires_at = now() - interval '1 day' WHERE user_id = $1`, [W])
    expect(await add(writeId, 'https://e.example')).toMatchObject({ ok: false, reason: 'not_entitled' })
    await su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ($1, now() + interval '1 day') ON CONFLICT (user_id) DO UPDATE SET banned_until = EXCLUDED.banned_until`, [W])
    expect(await add(writeId, 'https://e.example')).toMatchObject({ ok: false, reason: 'banned' })
    await su(db, `UPDATE user_security SET banned_until = NULL WHERE user_id = $1`, [W])
    await su(db, `INSERT INTO private.closed_accounts (uid_hash) VALUES (private.uid_hash($1))`, [W])
    expect(await note(writeId, 'x', 'x')).toMatchObject({ ok: false, reason: 'banned' })
  })

  it('写入函数对 anon / authenticated 不可达', async () => {
    for (const role of ['anon', 'authenticated'] as const) {
      for (const c of [`api_kb_add_bookmark('${W}', '${writeId}'::uuid, 'https://x.example', 'x')`, `api_kb_append_note('${W}', '${writeId}'::uuid, 'x', 'x')`]) {
        expect((await run(db, role, W, `SELECT ${c}`)).error?.code).toBe('42501')
      }
    }
  })
})

describe('套餐权益（20261209000007）', () => {
  it('三个 PRO 档开通开放接口；免费档不开通', async () => {
    const rows = await su<{ id: string; a: string | null; d: string | null; m: string | null }>(db, `
      SELECT id, features->>'api.access' a, features->>'api.requests.daily' d, features->>'api.tokens.max' m
        FROM plans WHERE id IN ('free', 'plus_monthly', 'pro_quarterly', 'plus_yearly') ORDER BY id`)
    const by = Object.fromEntries(rows.map((r) => [r.id, r]))
    for (const id of ['plus_monthly', 'pro_quarterly', 'plus_yearly']) expect(by[id]).toMatchObject({ a: '1', d: '2000', m: '5' })
    expect(by.free).toMatchObject({ a: null, d: null, m: null })
  })

  it('仅靠套餐（无覆盖）的 PRO 账号：可创建令牌、可计次', async () => {
    const u = await makeUser(db, 'kb-plain-pro')
    await su(db, `INSERT INTO entitlements (user_id, plan_id, status, expires_at) VALUES ($1, 'plus_yearly', 'active', now() + interval '1 year')`, [u])
    const t = await rpc<{ ok: boolean; id: string }>(db, 'authenticated', u, `create_my_api_token('plain', 365)`)
    expect(t.ok).toBe(true)
    expect(await rpc(db, 'service_role', null, `consume_api_access($1, $2::uuid)`, [u, t.id])).toMatchObject({ ok: true, limit: 2000 })
  })
})
