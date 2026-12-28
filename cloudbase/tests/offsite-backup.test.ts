/**
 * 本机备份脚本（docs/BACKUP.md）：原样对本机 PGlite 跑一遍，存放目录在临时目录里。
 */
import { createHash } from 'node:crypto'
import { statusSql } from '../../scripts/backup-node.mjs'
import type { PGlite } from '@electric-sql/pglite'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeUser, openDb, su } from './harness'

const SCRIPT = resolve(__dirname, '../../scripts/pull-offsite-backup.mjs')
const RESTORE = resolve(__dirname, '../../scripts/restore-db-backup.mjs')
const U = 'drill-user'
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

let dropHeartbeat = false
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
        const primary = sql.startsWith('INSERT INTO private.backup_node_health') && sql.includes("'primary'")
        if (primary && dropHeartbeat) {
          res.end(JSON.stringify({ data: { Rows: null, AffectedRows: 0 } }))
          return
        }
        const out = await db.exec(sql, { rowMode: 'array' })
        const rows = (out.at(-1)?.rows ?? []) as unknown[][]
        // 与 tcb --json 一致：每行是 JSON 数组字符串，json 列以文本返回
        const Rows = rows.map((r) => JSON.stringify(r.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : v))))
        res.end(JSON.stringify({ data: primary ? { Rows: null, AffectedRows: rows.length } : { Rows } }))
      } catch (e) {
        res.statusCode = 500
        res.end(`ERROR: ${(e as Error).message}`)
      }
    })
  })
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r) })

  await makeUser(db, U)
  await su(db, `INSERT INTO bookmarks (user_id, id, title, url, password) VALUES ($1, 'b1', '秘密标题', 'https://a.example', '""'::jsonb)`, [U])
  await su(db, `SELECT fn_create_db_backup(30)`)
})
afterAll(async () => {
  await new Promise((r) => { server.close(r) })
  await db?.close()
  rmSync(home, { recursive: true, force: true })
})

const pull = (passphrase: string, ...args: string[]) => script(SCRIPT, passphrase, ...args)
const restoreAll = (...args: string[]) => script(RESTORE, '', ...args)

function script(path: string, passphrase: string, ...args: string[]) {
  return new Promise<{ code: number | null; out: string }>((done) => {
    const p = spawn(process.execPath, [path, ...args], {
      cwd: home,
      env: { ...process.env, USERPROFILE: home, HOME: home, TCB_BIN: join(home, 'none'), VITE_CLOUDBASE_ENV_ID: 'drill-local', ULINK_BACKUP_DIR: join(home, args.includes('secondary') ? 'replica' : 'backups'), ULINK_BACKUP_PASSPHRASE: passphrase, ULINK_BACKUP_CHUNK: '200', ULINK_BACKUP_NO_POPUP: '1', DRILL_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    })
    let out = ''
    p.stdout.on('data', (c) => { out += c })
    p.stderr.on('data', (c) => { out += c })
    p.on('close', (code) => done({ code, out }))
  })
}

describe('本机备份', () => {
  const PASS = 'drill-only-' + 'passphrase'
  const dir = () => join(home, 'backups')
  const backups = () => readdirSync(dir()).filter((f) => f.endsWith('.ulbk')).sort()

  it('没有密钥时拒绝拉取；口令太短不生成', async () => {
    expect((await pull(PASS)).code).toBe(1)
    expect((await pull('short', '--init')).code).toBe(1)
  })

  it('拉下来的文件是密文，用口令能还原出备份内容', async () => {
    expect((await pull(PASS, '--init')).code).toBe(0)
    const r = await pull('')
    expect(r.out).toContain('已保存')
    const file = join(dir(), backups()[0])
    expect(readFileSync(file).includes('秘密标题')).toBe(false)
    const out = join(home, 'plain.json')
    expect((await pull('wrong-passphrase-x', '--decrypt', file, '--out', out)).code).toBe(1)
    expect((await pull(PASS, '--decrypt', file, '--out', out)).code).toBe(0)
    expect(JSON.parse(readFileSync(out, 'utf8')).tables.bookmarks[0].title).toBe('秘密标题')
  })

  it('加密文件和新下载的快照均可在隔离库恢复，不写出明文', async () => {
    const file = join(dir(), backups()[0])
    const before = readdirSync(dir()).sort()
    const r = await pull(PASS, '--drill-file', file)
    expect(r.out).toContain('文件恢复演练')
    expect(r.out).not.toContain('秘密标题')
    expect(r.code).toBe(0)
    expect((await pull('wrong-passphrase-x', '--drill-file', file)).code).toBe(1)
    const latest = await pull('', '--drill-latest')
    expect(latest.out).toContain('最新快照恢复演练')
    expect(latest.code).toBe(0)
    expect(readdirSync(dir()).sort()).toEqual(before)
  }, 120000)

  it('同一天不重复下载，超过 30 天的删掉', async () => {
    writeFileSync(join(dir(), 'db-2000-01-01.ulbk'), 'old')
    expect((await pull('')).out).toContain('已经拉过')
    expect(backups()).toHaveLength(1)
    expect(backups()[0]).not.toContain('2000')
  })

  it('日内差量覆盖新增、更新、删除，重跑只保留当天一份且能离线回放', async () => {
    const file = join(dir(), backups()[0])
    await su(db, "UPDATE bookmarks SET title='新的秘密标题' WHERE id='b1'")
    await su(db, "INSERT INTO bookmarks(user_id,id,title) VALUES ($1,'b2','第二条')", [U])
    const r = await pull('', '--checkpoint')
    expect(r.out).toContain('差量已保存')
    const delta = join(dir(), backups().find(n => n.startsWith('delta-'))!)
    expect(readFileSync(delta).includes('新的秘密标题')).toBe(false)
    expect((await pull(PASS, '--drill-file', file, '--delta-file', delta)).code).toBe(0)
    await su(db, "DELETE FROM bookmarks WHERE id='b2'")
    expect((await pull('', '--checkpoint')).code).toBe(0)
    expect(backups().filter(n => n.startsWith('delta-'))).toHaveLength(1)
    const verified = await pull('', '--drill-latest', '--with-delta')
    expect(verified.out).toContain('日备份和差量恢复成功')
  }, 120000)

  it('节点失联、错钥、密文损坏和同日基线变更可识别，重试后恢复', async () => {
    const pin = createHash('sha256').update(readFileSync(join(dir(),'public.pem'))).digest('hex')
    const node = ['--node','primary','--pin',pin]
    const state = async () => Object.values((await su(db, statusSql))[0])[0]
    expect(await state()).toBe('NODE_STALE')
    expect((await pull('', '--checkpoint', '--node','primary','--pin','wrong')).code).toBe(1)
    dropHeartbeat = true
    try {
      expect((await pull('', '--checkpoint', ...node)).out).toContain('心跳未确认')
    } finally { dropHeartbeat = false }
    expect((await pull('', '--checkpoint', ...node)).code).toBe(0)
    expect(await state()).toBe('NODE_STALE')
    expect((await pull('', '--drill-latest','--with-delta', ...node)).code).toBe(0)
    expect(await state()).toBe('NODE_OK')
    const file = join(dir(), backups()[0])
    writeFileSync(file,'broken')
    expect((await pull('', '--node-status')).code).toBe(1)
    expect((await pull('', '--checkpoint', ...node)).code).toBe(0)
    expect((await pull('', '--node-status')).code).toBe(0)
    await su(db, "UPDATE private.backup_node_health SET checkpoint_at=now()-interval '61 minutes'")
    expect(await state()).toBe('NODE_STALE')
    const old = readFileSync(file)
    await su(db, "UPDATE db_backup SET payload=payload || jsonb_build_object('revision',1)")
    expect((await pull('', '--checkpoint', ...node)).code).toBe(0)
    expect(readFileSync(file).equals(old)).toBe(false)
    expect((await pull(PASS,'--drill-file',file,'--delta-file',join(dir(),backups()[1]))).code).toBe(0)
    expect(await state()).toBe('NODE_OK')
  }, 120000)

  it('独立节点仅有公钥，失联可从主节点区分，归档可在原密钥端恢复', async () => {
    const replica = join(home,'replica')
    mkdirSync(replica)
    const pub = readFileSync(join(dir(),'public.pem'))
    writeFileSync(join(replica,'public.pem'),pub)
    const args = ['--node','secondary','--pin',createHash('sha256').update(pub).digest('hex')]
    const state = async () => (await su(db,statusSql))[0].status
    expect((await pull('', '--checkpoint', ...args)).code).toBe(0)
    expect(await state()).toBe('NODE_STALE')
    expect((await pull('', '--drill-latest','--with-delta', ...args)).code).toBe(0)
    expect(await state()).toBe('NODE_OK')
    expect(existsSync(join(replica,'private.pem'))).toBe(false)
    const [full,delta] = readdirSync(replica).filter(f=>f.endsWith('.ulbk')).sort().map(f=>join(replica,f))
    expect((await pull(PASS,'--drill-file',full,'--delta-file',delta)).code).toBe(0)
    await su(db,"UPDATE private.backup_node_health SET drill_at=now()-interval '9 days' WHERE node='secondary'")
    expect(await state()).toBe('NODE_STALE')
  }, 120000)

  it('库里数据和备份都没了：导入本机备份后整库恢复', async () => {
    const plain = join(home, 'plain.json')
    await su(db, 'DELETE FROM db_backup')
    await su(db, 'DELETE FROM bookmarks')
    const broken = join(home, 'broken.json')
    const snapshot = JSON.parse(readFileSync(plain, 'utf8'))
    delete snapshot.row_counts.bookmarks
    writeFileSync(broken, JSON.stringify(snapshot))
    expect((await restoreAll('--import', broken, '--yes')).out).toContain('未声明行数 bookmarks')
    delete snapshot.tables.bookmarks
    writeFileSync(broken, JSON.stringify(snapshot))
    expect((await restoreAll('--import', broken, '--yes')).out).toContain('缺表 bookmarks')
    expect(await su(db, 'SELECT day FROM db_backup')).toEqual([])
    expect((await restoreAll('--import', plain)).code).toBe(1)
    const imported = await restoreAll('--import', plain, '--yes')
    expect(imported.out).toContain('已导入')
    expect((await restoreAll('--import', plain, '--yes')).out).toContain('不覆盖')
    const day = imported.out.match(/--day (\d{4}-\d{2}-\d{2})/)![1]
    const done = await restoreAll('--day', day, '--apply', '--yes')
    expect(done.code, done.out).toBe(0)
    expect(await su(db, 'SELECT title FROM bookmarks WHERE user_id = $1', [U])).toEqual([{ title: '秘密标题' }])
  })

  it('下载到残缺内容时不保存，且提醒没有新备份', async () => {
    await su(db, `UPDATE db_backup SET day = day - 1`)
    for (const name of backups()) rmSync(join(dir(), name))
    await su(db, `UPDATE db_backup SET payload = jsonb_set(payload, '{row_counts,bookmarks}', '9')`)
    const r = await pull('')
    expect(r.code).toBe(1)
    expect(r.out).toContain('提醒')
    expect(backups()).toEqual([])
  })
})
