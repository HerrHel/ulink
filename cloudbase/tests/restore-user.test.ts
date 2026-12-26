/**
 * 单用户恢复（docs/USER_RESTORE.md）：脚本原样对本机 PGlite 跑一遍。
 * 子进程的用户目录指到临时目录，里面只有一个把 SQL 转给本机库的替身，碰不到真实环境。
 */
import type { PGlite } from '@electric-sql/pglite'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeUser, openDb, su } from './harness'

const SCRIPT = resolve(__dirname, '../../scripts/restore-user-backup.mjs')
const U = 'drill-user'
const OTHER = 'other-user'
let db: PGlite
let server: Server
let home: string

const FAKE_CLI = `
const http = require('node:http')
const sql = process.argv[process.argv.indexOf('--sql') + 1]
const req = http.request(process.env.DRILL_URL, { method: 'POST' }, (res) => {
  let s = ''; res.setEncoding('utf8'); res.on('data', (c) => { s += c })
  res.on('end', () => { process.stdout.write(s); process.exitCode = res.statusCode === 200 ? 0 : 1 })
})
req.end(sql)
`

beforeAll(async () => {
  db = await openDb()
  home = mkdtempSync(join(tmpdir(), 'ulink-drill-'))
  const cli = join(home, '.workbuddy/binaries/node/cli-connector-packages/node_modules/@cloudbase/cli/bin/tcb')
  mkdirSync(dirname(cli), { recursive: true })
  writeFileSync(cli, FAKE_CLI)
  server = createServer((req, res) => {
    let sql = ''
    req.setEncoding('utf8')
    req.on('data', (c) => { sql += c })
    req.on('end', async () => {
      try {
        const out = await db.exec(sql, { rowMode: 'array' })
        const rows = (out.at(-1)?.rows ?? []) as unknown[][]
        // 与 tcb --json 一致：每行是 JSON 数组字符串，json 列以文本返回
        const Rows = rows.map((r) => JSON.stringify(r.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))))
        res.end(JSON.stringify({ data: { Rows } }))
      } catch (e) {
        res.statusCode = 500
        res.end(`ERROR: ${(e as Error).message}`)
      }
    })
  })
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r) })

  for (const id of [U, OTHER]) await makeUser(db, id)
})
afterAll(async () => {
  await new Promise((r) => { server.close(r) })
  await db?.close()
  rmSync(home, { recursive: true, force: true })
})

function restore(...args: string[]) {
  return new Promise<{ code: number | null; out: string }>((done) => {
    const p = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: home,
      env: { ...process.env, USERPROFILE: home, HOME: home, TCB_BIN: join(home, 'none'), VITE_CLOUDBASE_ENV_ID: 'drill-local', DRILL_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    })
    let out = ''
    p.stdout.on('data', (c) => { out += c })
    p.stderr.on('data', (c) => { out += c })
    p.on('close', (code) => done({ code, out }))
  })
}

/** 一个用户四张表的内容，不含时间戳 */
async function contents(uid: string) {
  const out: Record<string, unknown[]> = {}
  for (const t of ['categories', 'custom_attributes', 'bookmarks', 'sibling_groups']) {
    const rows = await su<{ d: unknown }>(db, `SELECT to_jsonb(x) - 'updated_at' - 'updated_at_num' AS d FROM ${t} x WHERE user_id = $1 ORDER BY id`, [uid])
    out[t] = rows.map((r) => r.d)
  }
  return out
}
const one = async <T>(sql: string, args: unknown[] = []) => (await su<T>(db, sql, args))[0]

async function seed(uid: string) {
  await su(db, `INSERT INTO categories (user_id, id, name) VALUES ($1, 'c1', '分类')`, [uid])
  await su(db, `INSERT INTO custom_attributes (user_id, id, name) VALUES ($1, 'a1', '标签')`, [uid])
  await su(db, `INSERT INTO bookmarks (user_id, id, title, url, category_id, parent_id, attributes, password)
                VALUES ($1, 'p', '引号 '' $x$', 'https://p.example', 'c1', NULL, '{"a1":true}', '""'::jsonb),
                       ($1, 'k', '子', 'https://k.example', 'c1', 'p', '{}', '""'::jsonb),
                       ($1, 'gone', '备份时就在回收站', 'https://g.example', 'c1', NULL, '{}', '""'::jsonb)`, [uid])
  await su(db, `UPDATE bookmarks SET deleted_at = now() WHERE user_id = $1 AND id = 'gone'`, [uid])
  await su(db, `INSERT INTO sibling_groups (user_id, id, name, category_id, bookmark_ids, is_public) VALUES ($1, 'g1', '组', 'c1', '["p","k"]', true)`, [uid])
}

/** 事故：彻底删掉父书签、子书签进回收站、删分类和标签、另改了一个组名、又新建了一条 */
async function damage(uid: string) {
  await su(db, `UPDATE categories SET deleted_at = now() WHERE user_id = $1`, [uid])
  await su(db, `UPDATE custom_attributes SET deleted_at = now() WHERE user_id = $1`, [uid])
  await su(db, `DELETE FROM bookmarks WHERE user_id = $1 AND id = 'p'`, [uid])
  await su(db, `UPDATE bookmarks SET category_id = 'uncategorized', parent_id = NULL, deleted_at = now() WHERE user_id = $1 AND id = 'k'`, [uid])
  await su(db, `UPDATE sibling_groups SET category_id = 'uncategorized', bookmark_ids = '[]', name = '改过的组名' WHERE user_id = $1`, [uid])
  await su(db, `INSERT INTO bookmarks (user_id, id, title, url, password) VALUES ($1, 'new', '备份后新建', 'https://n.example', '""'::jsonb)`, [uid])
}

describe('单用户恢复', () => {
  let day = ''
  let good: Record<string, unknown[]>

  it('预览：报出数量，数据一条不动', async () => {
    await seed(U); await seed(OTHER)
    await su(db, `SELECT fn_create_db_backup(30)`)
    ;({ day } = await one<{ day: string }>(`UPDATE db_backup SET day = day - 1 RETURNING day::text`))
    good = await contents(U)
    await damage(U); await damage(OTHER)
    const before = await contents(U)
    const r = await restore('--user', U, '--day', day)
    expect(r.out).toContain('补回已彻底删除的 1 条，从回收站拿回 3 条')
    expect(r.out).toContain('数据未改动')
    expect(await contents(U)).toEqual(before)
  })

  it('不带 --yes 拒绝执行', async () => {
    const r = await restore('--user', U, '--apply')
    expect(r.code).toBe(1)
  })

  it('执行：找回缺的和回收站里的并挂回原处，别人不动，改过的和新建的保留', async () => {
    const others = await contents(OTHER)
    const r = await restore('--user', U, '--day', day, '--apply', '--yes')
    expect(r.out).toContain('恢复完成')
    expect(await contents(OTHER)).toEqual(others)
    expect(await one(`SELECT category_id, parent_id, deleted_at FROM bookmarks WHERE user_id = $1 AND id = 'k'`, [U]))
      .toEqual({ category_id: 'c1', parent_id: 'p', deleted_at: null })
    expect(await one(`SELECT attributes FROM bookmarks WHERE user_id = $1 AND id = 'p'`, [U])).toEqual({ attributes: { a1: true } })
    // 组名改过，默认不换；成员和分类挂回去
    expect(await one(`SELECT name, category_id, bookmark_ids, is_public FROM sibling_groups WHERE user_id = $1`, [U]))
      .toMatchObject({ name: '改过的组名', category_id: 'c1', is_public: true })
    expect((await one<{ n: number }>(`SELECT jsonb_array_length(bookmark_ids) AS n FROM sibling_groups WHERE user_id = $1`, [U])).n).toBe(2)
    expect(await one(`SELECT count(*)::int AS n FROM bookmarks WHERE user_id = $1 AND id = 'new'`, [U])).toEqual({ n: 1 })
    expect(await one(`SELECT deleted_at IS NOT NULL AS trashed FROM bookmarks WHERE user_id = $1 AND id = 'gone'`, [U])).toEqual({ trashed: true })
    expect(await su(db, `SELECT 1 FROM deleted_item_graveyard WHERE user_id = $1`, [U])).toEqual([])
    expect(await su(db, `SELECT 1 FROM deleted_item_graveyard WHERE user_id = $1`, [OTHER])).toHaveLength(1)
    // 另存表对客户端不可读
    const keep = r.out.match(/_userrestore_\w+/)![0]
    expect(await one(`SELECT has_table_privilege('authenticated', 'public.${keep}', 'SELECT') AS a, has_table_privilege('anon', 'public.${keep}', 'SELECT') AS b`))
      .toEqual({ a: false, b: false })
  })

  it('--overwrite 换回备份版本（公开状态保持现状），并能按另存表退回', async () => {
    const before = await contents(U)
    const r = await restore('--user', U, '--day', day, '--overwrite', '--apply', '--yes')
    expect(r.out).toContain('换回备份版本 1 条')
    const after = await contents(U)
    expect(after.sibling_groups).toEqual([good.sibling_groups[0]])

    const keep = r.out.match(/_userrestore_\w+/)![0]
    const back = await restore('--user', U, '--from', keep, '--overwrite', '--apply', '--yes')
    expect(back.out).toContain('恢复完成')
    expect(await contents(U)).toEqual(before)
  })

  it('用户名和日期不合法时不发任何语句', async () => {
    expect((await restore('--user', "x'; DROP TABLE bookmarks; --")).code).toBe(1)
    expect((await restore('--user', U, '--day', "1' OR '1")).code).toBe(1)
  })
})
