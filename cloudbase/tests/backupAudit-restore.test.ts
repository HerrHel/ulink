/**
 * 备份恢复审查（2026-12-26）：演练补上后加的表，并记录「只能整库恢复」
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
  await su(db, `INSERT INTO user_security (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [U])
  await su(db, `INSERT INTO vault_sync (user_id, kid, version) VALUES ($1, 'k1', 2)`, [U])
  await su(db, `INSERT INTO vault_items (user_id, id, rev, payload, size, deleted, changed_at_version) VALUES ($1, '00000000-0000-0000-0000-000000000001', 1, '{"iv":"a","data":"b"}', 10, false, 1)`, [U])
  await su(db, `INSERT INTO ai_chat_sessions (user_id, id, title, turns) VALUES ($1, 's1', '对话', '[{"q":"问"}]')`, [U])
  await su(db, `INSERT INTO ai_user_profiles (user_id, entries) VALUES ($1, '["偏好"]')`, [U])
  await su(db, `INSERT INTO data_history (user_id, item_id, item_type, data) VALUES ($1, 'b1', 'bookmark', '{"title":"旧"}')`, [U])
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

describe('恢复演练（扩展）', () => {
  it('私密空间、AI 对话、历史版本也能原样恢复；另一个用户备份后的新数据被一起抹掉', async () => {
    await su(db, 'SELECT fn_create_db_backup(30)')
    const [{ day }] = await su<{ day: string }>(db, 'UPDATE db_backup SET day = day - 1 RETURNING day::text')
    const before = await contents()
    for (const t of ['vault_items', 'ai_chat_sessions', 'ai_user_profiles', 'data_history']) expect(before[t].length, t).toBeGreaterThan(0)

    await su(db, 'DELETE FROM user_security WHERE user_id = $1', [U])
    await su(db, 'DELETE FROM ai_chat_sessions WHERE user_id = $1', [U])
    await makeUser(db, 'other-user')
    await su(db, "INSERT INTO categories (user_id, id, name) VALUES ('other-user', 'new', '别人备份后新建的')")

    const r = await restore('--day', day, '--apply', '--yes')
    expect(r.out).toContain('恢复完成并核对通过')
    const after = await contents()
    for (const t of Object.keys(before)) expect(after[t], t).toEqual(before[t])
    expect(await count("categories WHERE user_id = 'other-user'")).toBe(0)
  })

  it('备份与正式数据在同一个库；private 下只缺临时数据表', async () => {
    const rows = await su<{ s: string; t: string }>(db, "SELECT schemaname s, tablename t FROM pg_tables WHERE schemaname IN ('public','private')")
    const dumped = new Set(Object.keys(await contents()))
    const extraKeys = new Set((await su<{ k: string }>(db, "SELECT jsonb_object_keys(fn_dump_all_tables()->'private_tables') AS k")).map((r) => r.k))
    const missing = rows.filter((x) => !dumped.has(x.t) && !extraKeys.has(x.t)).map((x) => x.s + '.' + x.t).sort()
    console.log('[未备份的表]', missing.join(', '))
    expect(missing).toContain('public.db_backup')
    // 备份节点心跳必须由当前任务重新产生，恢复旧时间戳会误报健康。
    // active_days 有意不备份：备份会让它超过隐私政策承诺的 90 天，丢了也不影响用户。
    // device_wipes 有意不备份：恢复旧标记会让已重新登录的设备再被清一次。
    // feedback_threads 有意不备份：注销后不该还留在备份里；丢了只是少了回信，反馈原文仍在。
    // feedback_images 同理，且只留 90 天，进备份会超期。
    // channel_refunds 只是退款过程：办完的记在 orders 与 audit_log，没办完的单号可由订单重新算出，不会重复退钱。
    expect(missing.filter((t) => t.startsWith('private.'))).toEqual(['private.active_days', 'private.ai_turn_charges', 'private.backup_node_health', 'private.backup_purge_queue', 'private.billing_alerts_sent', 'private.billing_job', 'private.channel_refunds', 'private.deep_quota_refunds', 'private.device_wipes', 'private.feedback_images', 'private.feedback_threads', 'private.internal_accounts', 'private.order_checks', 'private.rate_limit_counters'])
  })
})
