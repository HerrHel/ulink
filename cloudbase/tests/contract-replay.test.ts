/**
 * 跨端契约回放（docs/ARCHITECTURE_AUDIT_20261222.md 阶段 5）
 *
 * 其余测试各自用手写的假返回值。这里让真实 SQL 的输出直接流进真实的消费者，
 * 任何一端改了字段名或取值，另一端没跟上就会红：
 *   分享：get_public_group / get_public_category → share-ssr 渲染核 + 前端 syncShare 解析
 *   开放接口：令牌 / 计次 / 只读 RPC → kb-api 核心（REST 与 MCP）
 * 数据全部是合成样例。
 */
import type { PGlite } from '@electric-sql/pglite'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createKbHandler, type KbPort } from '../_shared/kb-core'
import { makeUser, ok, openDb, rpc, su } from './harness'

let db: PGlite
/** 前端的匿名 RPC 直接打到本地 PG */
vi.mock('../../src/lib/dbApi.js', () => ({
  dbFrom: () => { throw new Error('只读分享不应直接访问表') },
  dbRpc: async (name: string, args: Record<string, unknown>) => {
    const keys = Object.keys(args)
    const data = await rpc(db, 'anon', null, `${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`, Object.values(args))
    return { data, error: null }
  },
}))
/** 净化库要 DOM；本测试只核对字段，不测净化 */
vi.mock('dompurify', () => ({ default: { removeAllHooks() {}, addHook() {}, sanitize: (v: string) => v } }))
vi.mock('../../src/composables/domain/useSyncHistory.js', () => ({ _getUserId: () => null }))
vi.mock('../../src/stores/app.js', () => ({ saveAppData: () => { throw new Error('只读分享不应落盘') } }))
vi.mock('../../src/stores/data.js', () => ({ useDataStore: () => { throw new Error('只读分享不应写入本地书签') } }))

const { fetchPublicGroup, fetchPublicCategory } = await import('../../src/composables/domain/syncShare')
const render = createRequire(import.meta.url)(resolve(__dirname, '../functions/share-ssr/share-render.js')) as {
  renderSharePage: (g: unknown, b: unknown[], url: string, origin: string, locale: string, extra: string, key: string) => string
  renderShareCategoryPage: (c: unknown, g: unknown[], b: unknown[], id: string, url: string, origin: string, locale: string, layout?: string) => string
}
const ORIGIN = 'https://ulink.ren'
const A = 'replay-a'
const B = 'replay-b'
const SECRETS = ['login-ZZ', 'cipher-ZZ', 'hash-ZZ']
const clean = (v: unknown) => { const s = typeof v === 'string' ? v : JSON.stringify(v); for (const x of SECRETS) expect(s).not.toContain(x) }

const ssrGroup = async (key: string) => {
  const d = await rpc<{ group: unknown; bookmarks: unknown[] } | null>(db, 'service_role', null, `get_public_group_verified($1)`, [key])
  return d && render.renderSharePage(d.group, d.bookmarks, `${ORIGIN}/s/${key}`, ORIGIN, 'zh-CN', '', key)
}
const keyOf = async (uid: string, gid: string) =>
  (await su<{ share_key: string }>(db, `SELECT share_key FROM public.group_share_keys WHERE user_id = $1 AND group_id = $2`, [uid, gid]))[0].share_key

beforeAll(async () => {
  db = await openDb()
  for (const u of [A, B]) {
    await makeUser(db, u)
    await su(db, `INSERT INTO categories (user_id, id, name) VALUES ($1, 'c-full', '满分类'), ($1, 'c-empty', '空分类')`, [u])
    await su(db, `INSERT INTO bookmarks (user_id, id, title, url, category_id, username, password)
                  VALUES ($1, 'b1', $1 || ' 的书签', 'https://' || $1 || '.example', 'c-full', 'login-ZZ', '{"encrypted":true,"data":"cipher-ZZ","iv":"i","salt":"s"}')`, [u])
    // 两个账号用同一个组 id：后公开的那个，链接段与组 id 不同
    await su(db, `INSERT INTO sibling_groups (user_id, id, name, category_id, bookmark_ids, is_public) VALUES ($1, 'same-gid', $1 || ' 的组', 'c-full', '["b1"]', true)`, [u])
  }
  // 旧数据：可空字段全空，书签清单里还留着已不存在的 id
  await su(db, `INSERT INTO sibling_groups (user_id, id, name, bookmark_ids, is_public) VALUES ($1, 'legacy', '旧组', '["gone"]', true)`, [A])
  await su(db, `INSERT INTO sibling_groups (user_id, id, name, bookmark_ids, is_public, share_password_hash) VALUES ($1, 'locked', '加密组', '["b-locked-only"]', true, 'hash-ZZ')`, [A])
})
afterAll(async () => { await db?.close() })

describe('分享：数据库 → 分享页 + 应用', () => {
  it('链接段不等于组 id 时，两端拿到的都是链接主人的内容', async () => {
    const [ka, kb] = [await keyOf(A, 'same-gid'), await keyOf(B, 'same-gid')]
    expect(kb).not.toBe('same-gid')
    for (const [key, me, other] of [[ka, A, B], [kb, B, A]]) {
      const app = await fetchPublicGroup(key)
      expect(app?.group).toMatchObject({ id: 'same-gid', name: `${me} 的组`, bookmarkIds: ['b1'] })
      expect(app?.bookmarks).toMatchObject([{ id: 'b1', title: `${me} 的书签`, url: `https://${me}.example`, username: '', password: '' }])
      const html = await ssrGroup(key)
      expect(html).toContain(`${me} 的书签`)
      expect(html).toContain(`/s/${key}`)
      expect(html).not.toContain(`${other} 的`)
      clean(app); clean(html)
    }
  })

  it('旧数据字段为空、书签已删：两端都能打开，不报错', async () => {
    const app = await fetchPublicGroup('legacy')
    expect(app?.group.name).toBe('旧组')
    expect(app?.bookmarks).toEqual([])
    expect(await ssrGroup('legacy')).toContain('旧组')
  })

  it('带密码的组：匿名应用拿不到内容，数据库只对服务端放行', async () => {
    expect(await fetchPublicGroup('locked')).toBeNull()
    expect(await rpc(db, 'service_role', null, `get_share_secret('locked')`)).toMatchObject({ has_password: true })
  })

  it('空分类与有内容的分类：两端都能打开，不含凭证和带密码的组', async () => {
    for (const [cat, count] of [['c-empty', 0], ['c-full', 1]] as const) {
      const sid = await rpc<string>(db, 'authenticated', A, `upsert_public_category_share($1)`, [cat])
      const app = await fetchPublicCategory(sid)
      expect(app?.category.id).toBe(cat)
      expect(app?.bookmarks).toHaveLength(count)
      const d = await rpc<{ category: { name: string }; groups: unknown[]; bookmarks: unknown[] }>(db, 'anon', null, `get_public_category($1)`, [sid])
      const html = render.renderShareCategoryPage(d.category, d.groups || [], d.bookmarks || [], sid, `${ORIGIN}/s/c/${sid}`, ORIGIN, 'zh-CN')
      expect(html).toContain(d.category.name)
      for (const v of [app, html]) { clean(v); expect(JSON.stringify(v)).not.toContain('加密组') }
    }
  })

  it('取消公开后两端立即都拿不到', async () => {
    await ok(db, 'authenticated', A, `UPDATE sibling_groups SET is_public = false WHERE id = 'legacy' AND user_id = $1`, [A])
    expect(await fetchPublicGroup('legacy')).toBeNull()
    expect(await ssrGroup('legacy')).toBeNull()
  })
})

describe('开放接口：数据库 → kb-api', () => {
  const svc = <T>(call: string, params: unknown[]) => rpc<T>(db, 'service_role', null, call, params)
  const port: KbPort = {
    resolveToken: (h) => svc(`api_resolve_token($1)`, [h]),
    consume: (u, t) => svc(`consume_api_access($1, $2::uuid)`, [u, t]),
    stats: (u) => svc(`api_kb_stats($1)`, [u]),
    corpus: (u, max) => svc(`api_kb_corpus($1, $2)`, [u, max]),
    keywordSearch: (u, q, n) => svc(`api_kb_keyword_search($1, $2, $3)`, [u, q, n]),
    get: (u, k, id) => svc(`api_kb_detail($1, $2, $3)`, [u, k, id]),
    categories: u => svc(`api_kb_categories($1)`, [u]),
    addBookmark: (u, t, b) => svc(`api_kb_add_bookmark($1, $2::uuid, $3, $4, $5, $6)`, [u, t, b.url, b.title, b.notes, b.categoryId]),
    appendNote: (u, t, id, text) => svc(`api_kb_append_note($1, $2::uuid, $3, $4)`, [u, t, id, text]),
  }
  const api = createKbHandler({ port })
  const get = (path: string, token?: string) => api.handle({ method: 'GET', path, headers: token ? { authorization: `Bearer ${token}` } : {}, body: null })

  it('匿名 401 → 授权可读且只读到自己的 → 会员到期 403 → 撤销 401', async () => {
    await su(db, `INSERT INTO entitlements (user_id, plan_id, status, expires_at) VALUES ($1, 'plus_monthly', 'active', now() + interval '30 days')`, [A])
    const t = await rpc<{ id: string; token: string }>(db, 'authenticated', A, `create_my_api_token('回放', 30)`)

    expect((await get('/v1/bookmarks/b1')).status).toBe(401)

    const one = await get('/v1/bookmarks/b1', t.token)
    expect(one.status).toBe(200)
    expect(JSON.stringify(one.body)).toContain(`https://${A}.example`)
    const group = await get('/v1/groups/same-gid', t.token)
    expect(JSON.stringify(group.body)).toContain(`${A} 的组`)
    const cats = await get('/v1/categories', t.token)
    expect(JSON.stringify(cats.body)).toContain('空分类')
    expect(api._cache.size()).toBe(0)
    const found = await api.handle({
      method: 'POST', path: '/mcp', headers: { authorization: `Bearer ${t.token}` },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: { query: '书签' } } },
    })
    expect(JSON.stringify(found.body)).toContain('b1')
    for (const r of [one, group, cats, found]) { clean(r.body); expect(JSON.stringify(r.body)).not.toContain(B) }

    for (const method of ['POST', 'PUT', 'DELETE']) {
      expect((await api.handle({ method, path: '/v1/bookmarks/b1', headers: { authorization: `Bearer ${t.token}` }, body: {} })).status).toBe(405)
    }

    await su(db, `UPDATE entitlements SET expires_at = now() - interval '1 day' WHERE user_id = $1`, [A])
    expect((await get('/v1/bookmarks/b1', t.token)).status).toBe(403)
    await su(db, `UPDATE entitlements SET expires_at = now() + interval '1 day' WHERE user_id = $1`, [A])
    expect((await get('/v1/bookmarks/b1', t.token)).status).toBe(200)

    expect(await rpc(db, 'authenticated', A, `revoke_my_api_token($1)`, [t.id])).toBe(true)
    expect((await get('/v1/bookmarks/b1', t.token)).status).toBe(401)
  })
})
