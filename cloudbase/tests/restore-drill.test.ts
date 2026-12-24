/**
 * 恢复演练（docs/ARCHITECTURE_AUDIT_20261222.md 阶段 5）
 *
 * backup-check 工作流只证明「当天有备份」，证明不了「备份能恢复」。这里用合成数据把
 * scripts/restore-db-backup.mjs --apply --yes 原样跑一遍：备份 → 破坏 → 恢复 → 逐表比对内容。
 *
 * 隔离：脚本通过用户目录下的 tcb 命令行访问云端；子进程的用户目录指到临时目录，
 * 里面只有一个把 SQL 转给本机 PGlite 的替身，碰不到真实环境。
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

const SCRIPT = resolve(__dirname, '../../scripts/restore-db-backup.mjs')
const U = 'drill-user'
let db: PGlite
let server: Server
let home: string
/** 暂存表存在期间，是否有任何一张对客户端角色可读 */
let stageOpen = false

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
        const open = await db.query(`SELECT 1 FROM pg_class c, unnest(ARRAY['anon','authenticated']) r
          WHERE c.relname ~ '^_(pre)?restore_' AND c.relkind = 'r'
            AND (NOT c.relrowsecurity OR has_table_privilege(r, c.oid, 'SELECT'))`)
        if (open.rows.length) stageOpen = true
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

  await makeUser(db, U)
  await su(db, `INSERT INTO categories (user_id, id, name) VALUES ($1, 'c1', '分类')`, [U])
  // 含引号、换行、反斜杠、美元引用、空密码（jsonb ''）与超过单片上限的长笔记
  await su(db, `INSERT INTO bookmarks (user_id, id, title, url, category_id, notes, password)
                SELECT $1, 'b' || i, '标题 '' " \\ $x$ ' || i, 'https://e' || i || '.example', 'c1', E'第一行\\n第二行', '""'::jsonb FROM generate_series(1, 200) i`, [U])
  await su(db, `UPDATE bookmarks SET notes = repeat('长笔记', 4000) WHERE user_id = $1 AND id = 'b1'`, [U])
  await su(db, `INSERT INTO sibling_groups (user_id, id, name, category_id, bookmark_ids, is_public) VALUES ($1, 'g1', '组', 'c1', '["b1","b2"]', true)`, [U])
  await su(db, `INSERT INTO entitlements (user_id, plan_id, status, expires_at) VALUES ($1, 'plus_yearly', 'active', now() + interval '300 days')`, [U])
  await su(db, `INSERT INTO error_logs (message) SELECT '报错 ' || i FROM generate_series(1, 20) i`)
})
afterAll(async () => {
  await new Promise((r) => { server.close(r) })
  await db?.close()
  rmSync(home, { recursive: true, force: true })
})

function restore(...args: string[]) {
  return new Promise<{ code: number | null; out: string }>((done) => {
    const p = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: home, // 生成的 SQL 写进临时目录
      env: { ...process.env, USERPROFILE: home, HOME: home, TCB_BIN: join(home, 'none'), VITE_CLOUDBASE_ENV_ID: 'drill-local', DRILL_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    })
    let out = ''
    p.stdout.on('data', (c) => { out += c })
    p.stderr.on('data', (c) => { out += c })
    p.on('close', (code) => done({ code, out }))
  })
}

type Dump = Record<string, unknown[]>
/** 逐表内容；行顺序不属于恢复承诺，排序后比较 */
async function contents(): Promise<Dump> {
  const [{ d }] = await su<{ d: { tables: Dump } }>(db, `SELECT fn_dump_all_tables() AS d`)
  return Object.fromEntries(Object.entries(d.tables).map(([t, rows]) => [t, rows.map((r) => JSON.stringify(r)).sort()]))
}
const count = async (t: string) => Number((await su<{ n: number }>(db, `SELECT count(*) n FROM ${t}`))[0].n)

describe('恢复演练', () => {
  it('误删、误改、误增之后，从当天备份恢复到逐表内容一致', async () => {
    await su(db, `SELECT fn_create_db_backup(30)`)
    // 恢复前脚本会再拍一张「当前库」快照，同一天会覆盖；把好备份挪到昨天，与真实事故一致
    const [{ day }] = await su<{ day: string }>(db, `UPDATE db_backup SET day = day - 1 RETURNING day::text`)
    const before = await contents()

    await su(db, `DELETE FROM bookmarks WHERE user_id = $1 AND id > 'b2'`, [U])
    await su(db, `UPDATE sibling_groups SET name = '被改坏' WHERE user_id = $1`, [U])
    await su(db, `INSERT INTO categories (user_id, id, name) VALUES ($1, 'junk', '多出来的')`, [U])
    await su(db, `DELETE FROM entitlements WHERE user_id = $1`, [U])

    const start = performance.now()
    const r = await restore('--day', day, '--apply', '--yes')
    const ms = Math.round(performance.now() - start)
    expect(r.out).toContain('恢复完成并核对通过')
    expect(r.code).toBe(0)

    const after = await contents()
    const diff = Object.keys(before).map((t) => ({ t, before: before[t].length, after: after[t]?.length })).filter((x) => x.before !== x.after)
    const rows = Object.values(before).reduce((n, x) => n + x.length, 0)
    console.log(`[恢复演练] ${Object.keys(before).length} 张表 ${rows} 行，耗时 ${ms} ms，行数差异 ${diff.length}`)
    expect(diff).toEqual([])
    // 触发器会改写的审计 / 历史表也必须与备份一致，否则恢复本身制造了新数据
    for (const t of Object.keys(before)) expect(after[t], t).toEqual(before[t])

    // 触发器全部恢复启用
    expect(await su(db, `SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgenabled <> 'O'`)).toEqual([])
    // 自增序列已推进：恢复后还能正常写入
    await su(db, `INSERT INTO error_logs (message) VALUES ('恢复后新增')`)
  })

  it('演练（--dry-run）：数据与自增序列都不变，之后还能正常写入；暂存表对客户端不可读', async () => {
    const [{ day }] = await su<{ day: string }>(db, `SELECT min(day)::text AS day FROM db_backup`)
    await su(db, `INSERT INTO error_logs (message) SELECT '备份之后 ' || i FROM generate_series(1, 5) i`)
    const before = await contents()
    stageOpen = false
    const r = await restore('--day', day, '--apply', '--dry-run')
    expect(r.out).toContain('演练通过')
    expect(r.code).toBe(0)
    expect(stageOpen).toBe(false)
    expect(await contents()).toEqual(before)
    // setval 不随事务回滚：曾经演练完序列退回备份时的值，下一次写入撞主键
    await su(db, `INSERT INTO error_logs (message) VALUES ('演练后新增')`)
    expect(await su(db, `SELECT tablename FROM pg_tables WHERE tablename LIKE '\\_restore\\_%'`)).toEqual([])
  })

  it('当天已有备份时恢复：恢复前的数据另存一份，选错了能退回', async () => {
    const [{ day }] = await su<{ day: string }>(db, `SELECT min(day)::text AS day FROM db_backup`)
    await su(db, `SELECT fn_create_db_backup(30)`)
    await su(db, `INSERT INTO categories (user_id, id, name) VALUES ($1, 'new', '备份之后新增')`, [U])
    const before = await contents()
    stageOpen = false
    const r = await restore('--day', day, '--apply', '--yes')
    expect(r.out).toContain('恢复完成并核对通过')
    expect(await contents()).not.toEqual(before)

    const undo = r.out.match(/_prerestore_\w+/)?.[0] ?? ''
    const back = await restore('--from', undo, '--apply', '--yes')
    expect(back.out).toContain('恢复完成并核对通过')
    expect(await contents()).toEqual(before)
    expect(stageOpen).toBe(false)
  })

  it('恢复中途失败：整批回滚，当前数据一条不少', async () => {
    const [{ day }] = await su<{ day: string }>(db, `SELECT min(day)::text AS day FROM db_backup`)
    const before = await count('bookmarks')
    // 真正写业务表的只有最后那条 DO 语句；让备份里混进一条违反主键的行
    await su(db, `UPDATE db_backup SET payload = jsonb_set(jsonb_set(payload, '{tables,bookmarks}', (payload#>'{tables,bookmarks}') || (payload#>'{tables,bookmarks,0}')),
                    '{row_counts,bookmarks}', to_jsonb((payload#>>'{row_counts,bookmarks}')::int + 1)) WHERE day = $1::date`, [day])
    const r = await restore('--day', day, '--apply', '--yes')
    expect(r.code).toBe(1)
    expect(r.out).toContain('整批已回滚')
    expect(await count('bookmarks')).toBe(before)
    expect(await su(db, `SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgenabled <> 'O'`)).toEqual([])
  })
})
