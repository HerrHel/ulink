#!/usr/bin/env node
/**
 * pull-offsite-backup —— 把最新一份数据库备份拉到本机，加密保存（docs/BACKUP.md）
 *
 *   node scripts/pull-offsite-backup.mjs --init               # 只做一次：设口令、生成密钥对
 *   node scripts/pull-offsite-backup.mjs                      # 拉最新一份（已有则跳过），清理超过 30 天的
 *   node scripts/pull-offsite-backup.mjs --schedule           # 建 Windows 计划任务，每天 10:00 拉一次
 *   node scripts/pull-offsite-backup.mjs --decrypt <文件> --out <明文.json>
 *
 * 存放目录默认 %USERPROFILE%\ulink-backups，可用 ULINK_BACKUP_DIR 改。
 * 加密用公钥，所以每天自动运行时本机不需要保存口令；解密要 private.pem 加口令。
 * 备份里是全部用户的数据：目录不要放进代码仓库，明文用完即删。
 * 只依赖 Node 内置模块：计划任务运行的是复制到存放目录里的这一个文件。
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { constants, createCipheriv, createDecipheriv, createHash, generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'

const KEEP_DAYS = 30
// 本机最新一份超过这么多天就弹窗
const STALE_DAYS = 3
// 云端接口一次返回不了整份备份（9MB 实测报错），按字符分段取
const CHUNK = Number(process.env.ULINK_BACKUP_CHUNK) || 1000000
const MAGIC = Buffer.from('ULBK1')
const SELF = fileURLToPath(import.meta.url)
const DIR = resolve(process.env.ULINK_BACKUP_DIR || join(homedir(), 'ulink-backups'))
const PUBLIC_KEY = join(DIR, 'public.pem')
const PRIVATE_KEY = join(DIR, 'private.pem')
const TCB = process.env.TCB_BIN || resolve(homedir(), '.workbuddy/binaries/node/cli-connector-packages/tcb')
const ENV_ID = process.env.VITE_CLOUDBASE_ENV_ID || 'ulink-d1g5srvjo54b1886a'

const args = process.argv.slice(2)
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null)
const fail = (msg) => { throw new Error(msg) }

function log(msg) {
  console.log(msg)
  if (existsSync(DIR)) appendFileSync(join(DIR, 'pull.log'), `${new Date().toISOString()} ${msg}\n`)
}

/** 口令：不回显；环境变量只给测试用 */
async function askPassphrase(prompt) {
  if (process.env.ULINK_BACKUP_PASSPHRASE) return process.env.ULINK_BACKUP_PASSPHRASE
  if (!process.stdin.isTTY) fail('需要在终端里手动运行，才能输入口令')
  process.stdout.write(prompt)
  process.stdin.setRawMode(true)
  process.stdin.setEncoding('utf8')
  let out = ''
  return new Promise((done) => {
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') process.exit(130)
        if (ch === '\r' || ch === '\n') {
          process.stdin.off('data', onData)
          process.stdin.setRawMode(false)
          process.stdin.pause()
          process.stdout.write('\n')
          done(out)
          return
        }
        out = ch === '\b' || ch === '\u007f' ? out.slice(0, -1) : out + ch
      }
    }
    process.stdin.on('data', onData)
    process.stdin.resume()
  })
}

async function init() {
  if (existsSync(PRIVATE_KEY)) fail(`${PRIVATE_KEY} 已存在。换密钥前先把旧密钥和旧备份另存，再删掉它`)
  const passphrase = await askPassphrase('设一个备份口令（至少 12 个字符，记进密码管理器）：')
  if (passphrase.length < 12) fail('口令至少 12 个字符')
  if (await askPassphrase('再输一次：') !== passphrase) fail('两次输入不一致')
  mkdirSync(DIR, { recursive: true })
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 3072,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase },
  })
  writeFileSync(PRIVATE_KEY, privateKey)
  writeFileSync(PUBLIC_KEY, publicKey)
  log(`密钥已生成在 ${DIR}。private.pem 另外复制一份到别处：丢了它或忘了口令，备份就打不开`)
}

const oaep = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }

function encrypt(text, publicKey) {
  const key = randomBytes(32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(gzipSync(text)), cipher.final()])
  const wrapped = publicEncrypt({ key: publicKey, ...oaep }, key)
  const len = Buffer.alloc(2)
  len.writeUInt16BE(wrapped.length)
  return Buffer.concat([MAGIC, len, wrapped, iv, cipher.getAuthTag(), body])
}

function unseal(data, privateKey, passphrase) {
  if (!data.subarray(0, 5).equals(MAGIC)) fail('不是本脚本生成的备份文件')
  const n = data.readUInt16BE(5)
  let key
  try {
    key = privateDecrypt({ key: privateKey, passphrase, ...oaep }, data.subarray(7, 7 + n))
  } catch {
    fail('口令不对，或 private.pem 与这份备份不配套')
  }
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(7 + n, 19 + n))
  decipher.setAuthTag(data.subarray(19 + n, 35 + n))
  return gunzipSync(Buffer.concat([decipher.update(data.subarray(35 + n)), decipher.final()]))
}

async function readBackup(file) {
  const passphrase = await askPassphrase('备份口令：')
  return unseal(readFileSync(file), readFileSync(PRIVATE_KEY), passphrase)
}

async function decrypt(file, out) {
  if (!out) fail('用 --out 指定明文写到哪里')
  writeFileSync(out, await readBackup(file))
  console.log(`已解密到 ${out}（含全部用户数据，用完删掉）`)
}

/** 业务数据只读。仅节点心跳允许用单行写入回执代替结果集。 */
function query(sql, { heartbeat = false, observe = false, timing } = {}) {
  const directJs = [
    resolve(homedir(), '.workbuddy/binaries/node/cli-connector-packages/node_modules/@cloudbase/cli/bin/tcb'),
    resolve(homedir(), 'AppData/Roaming/npm/node_modules/@cloudbase/cli/bin/tcb'),
  ].find(f => existsSync(f))
  const exe = directJs ? process.execPath : 'bash'
  const argv = [directJs || TCB, 'db', 'execute', '--json', '--sql', sql, '-e', ENV_ID]
  const NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} --dns-result-order=ipv4first`.trim()
  for (let n = 1; ; n++) {
    try {
      const out = execFileSync(exe, argv, { encoding: 'utf8', stdio: 'pipe', timeout: observe ? 30000 : 75000, windowsHide: true, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, NODE_OPTIONS, MSYS_NO_PATHCONV: '1' } })
      const { Rows: rows, AffectedRows, ExecutionTimeMs } = JSON.parse(out.slice(out.indexOf('{'))).data
      if (timing) timing.ms = Number(ExecutionTimeMs)
      if (heartbeat && !rows?.length) return AffectedRows === 1 ? 'ok' : null
      if (!rows) fail('查询返回格式异常')
      const row = rows[0]
      return row ? (typeof row === 'string' ? JSON.parse(row) : row)[0] : null
    } catch {
      if (observe || n >= (args.includes('--node-preflight') ? 2 : 5)) fail('查询重试失败，请核对 CLI 登录状态与网络')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000 * n)
    }
  }
}

const fileFor = (day) => join(DIR, `db-${day}.ulbk`)

/** 分段下载当天备份原文，拼好后与库里的 MD5 核对（下载中途备份被改动也能发现） */
function download(day) {
  const from = `FROM (SELECT payload::text AS t FROM public.db_backup WHERE day = '${day}') s`
  const meta = JSON.parse(query(`SELECT jsonb_build_object('chars', length(t), 'md5', md5(t))::text ${from}`))
  let text = ''
  if (!Number.isSafeInteger(CHUNK) || CHUNK <= 0) fail('分段字符数无效')
  for (let at = 1; at <= meta.chars; at += CHUNK) {
    text += query(`SELECT substr(t, ${at}, ${CHUNK}) ${from}`)
    if (args.includes('--drill-latest')) console.log(`已拉取 ${Math.min(at - 1 + CHUNK, meta.chars)}/${meta.chars} 字符`)
  }
  if (createHash('md5').update(text).digest('hex') !== meta.md5) fail('下载内容与云端不一致，未保存')
  return text
}

/** 按备份日期删掉超过保留期的（注销账号的数据不能在本机留得比云端久），最新一份总是留着 */
function prune() {
  const files = readdirSync(DIR).filter((f) => /^db-\d{4}-\d{2}-\d{2}\.ulbk$/.test(f)).sort()
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString().slice(0, 10)
  for (const f of files.slice(0, -1)) if (f.slice(3, 13) < cutoff) unlinkSync(join(DIR, f))
}

function pull() {
  if (!existsSync(PUBLIC_KEY)) fail('还没有密钥，先在终端运行 --init')
  const day = query('SELECT day::text FROM public.db_backup ORDER BY day DESC LIMIT 1')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) fail('云端没有任何备份')
  if (Date.now() - Date.parse(day) > 3 * 86400000) log(`注意：云端最新备份停在 ${day}，检查 maintenance 定时任务`)
  if (existsSync(fileFor(day))) {
    log(`${day} 已经拉过`)
  } else {
    const raw = download(day)
    const payload = JSON.parse(raw)
    const bad = Object.entries(payload.row_counts || {}).filter(([t, n]) => payload.tables?.[t]?.length !== n)
    if (!payload.tables?.bookmarks || bad.length) fail(`下载到的备份不完整，未保存：${bad.map(([t]) => t).join(', ')}`)
    const tmp = `${fileFor(day)}.tmp`
    writeFileSync(tmp, encrypt(raw, readFileSync(PUBLIC_KEY)))
    renameSync(tmp, fileFor(day))
    log(`已保存 ${fileFor(day)}`)
  }
  prune()
}

/** 失败或云端停更时本机就没有新备份；只写日志没人看，弹窗提醒（1 小时后自动关） */
function warnIfStale() {
  const days = existsSync(DIR) ? readdirSync(DIR).map((f) => /^db-(\d{4}-\d{2}-\d{2})\.ulbk$/.exec(f)?.[1]).filter(Boolean).sort() : []
  const newest = days.at(-1)
  if (newest && Date.now() - Date.parse(newest) <= STALE_DAYS * 86400000) return
  const msg = `与链本机备份超过 ${STALE_DAYS} 天没有更新（最新：${newest || '无'}）。查看 ${join(DIR, 'pull.log')}`
  log(`提醒：${msg}`)
  if (process.platform !== 'win32' || process.env.ULINK_BACKUP_NO_POPUP) return
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$null = (New-Object -ComObject WScript.Shell).Popup('${msg.replace(/'/g, "''")}', 3600, 'ulink', 48)`], { stdio: 'ignore' })
  } catch (e) {
    log(`弹窗失败：${e.message}`)
  }
}

function schedule() {
  if (process.platform !== 'win32') fail('--schedule 只支持 Windows')
  if (!existsSync(PUBLIC_KEY)) fail('先运行 --init')
  const copy = join(DIR, 'pull-offsite-backup.mjs')
  if (resolve(copy) !== resolve(SELF)) copyFileSync(SELF, copy)
  const q = (s) => `'${s.replace(/'/g, "''")}'`
  // StartWhenAvailable：到点时电脑没开，开机后补跑
  const ps = `$ErrorActionPreference = 'Stop'
$a = New-ScheduledTaskAction -Execute ${q(process.execPath)} -Argument ${q(`"${copy}"`)}
$t = New-ScheduledTaskTrigger -Daily -At 10:00
$s = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'ulink-offsite-backup' -Action $a -Trigger $t -Settings $s -Force | Out-Null`
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit', env: { ...process.env } })
  log('已建计划任务 ulink-offsite-backup（每天 10:00；取消：Unregister-ScheduledTask ulink-offsite-backup）')
}

try {
  const repo = resolve(SELF, '..', '..')
  if (existsSync(join(repo, '.git')) && (DIR + sep).startsWith(repo + sep)) fail('存放目录不能放在代码仓库里')
  const node = value('--node')
  if (node === 'secondary' && existsSync(PRIVATE_KEY)) fail('独立节点不得保存私钥')
  if (args.includes('--node') && (!['primary','secondary'].includes(node) ||
    (await import('./backup-node.mjs')).digestFile(PUBLIC_KEY) !== value('--pin'))) fail('节点或备份公钥不匹配')
  if (args.includes('--node-preflight')) {
    if (query("SELECT 'connected' FROM public.db_backup ORDER BY day DESC LIMIT 1") !== 'connected')
      fail('未找到可用的日备份')
    console.log('已连接备份源')
  }
  else if (args.includes('--node-status')) {
    const { checkFiles } = await import('./backup-node.mjs')
    console.log('节点文件通过核验', checkFiles(DIR))
  }
  else if (args.includes('--init')) await init()
  else if (args.includes('--schedule')) schedule()
  else if (args.includes('--health')) {
    const { healthSql } = await import('./continuity.mjs')
    const h = JSON.parse(query(healthSql))
    console.log(h)
    for (const accounts of [1000, 10000, 100000]) {
      if (h.accounts > 0) console.log({ accounts, syncMiB: Math.ceil(h.sync_bytes * accounts / h.accounts / 1048576),
        dailySnapshotMiB: Math.ceil(h.backup_bytes * accounts / h.accounts / 1048576) })
    }
    if (h.parents || h.categories || h.duplicates || h.malformed || h.members) fail('存在待核实的数据引用')
  } else if (args.includes('--checkpoint')) {
    const { checkpointSql } = await import('./checkpoint.mjs')
    const day = query('SELECT day::text FROM public.db_backup ORDER BY day DESC LIMIT 1')
    const sql = checkpointSql(day)
    if (!Number.isFinite(Date.parse(day)) || Date.now() - Date.parse(day) > 48 * 3600000) fail('日备份过旧')
    const { validBase, checkFiles, publish, digestFile, heartbeat } = await import('./backup-node.mjs')
    const timing = {}
    const delta = query(sql, { timing })
    const parsed = JSON.parse(delta)
    if (parsed?.day !== day || !parsed.base || Object.keys(parsed.parts).length !== 9) fail('差量清单不完整')
    // 注销或同日重建会改写云端日快照。重新下载并绑定摘要，拒绝把不同基线的文件配对。
    const full = fileFor(day)
    if (!validBase(DIR, day, parsed.base)) {
      const raw = download(day)
      if (createHash('md5').update(raw).digest('hex') !== parsed.base) fail('日备份已变化，等待下一轮')
      const { tables, row_counts: counts } = JSON.parse(raw)
      const { ORDER } = await import('./backup-tables.mjs')
      if (ORDER.some(t => !Array.isArray(tables?.[t]) || tables[t].length !== counts?.[t])) fail('基线清单不完整')
      publish(full, encrypt(raw, readFileSync(PUBLIC_KEY)))
    }
    const path = join(DIR, 'delta-' + day + '.ulbk')
    publish(path, encrypt(delta, readFileSync(PUBLIC_KEY)))
    publish(join(DIR,'checkpoint.json'), JSON.stringify({ day, time: parsed.time, base: parsed.base,
      key: digestFile(PUBLIC_KEY), full: digestFile(full), delta: digestFile(path) }))
    checkFiles(DIR)
    prune()
    if (node) heartbeat(query, node, day)
    for (const name of readdirSync(DIR).filter(f => /^delta-\d{4}-\d{2}-\d{2}\.ulbk$/.test(f))) {
      if (name.slice(6, 16) < new Date(Date.now() - KEEP_DAYS * 86400000).toISOString().slice(0, 10)) unlinkSync(join(DIR, name))
    }
    log('差量已保存 ' + day + ' ' + parsed.time)
    // 备份已落盘且心跳已确认。监测异常单独记录，不干扰恢复链路。
    if (node === 'primary') {
      try {
        const { observeSync } = await import('./sync-observer.mjs')
        observeSync(DIR, query, timing.ms, log)
      } catch { log('同步性能采样失败，请检查本机统计文件与只读权限') }
    }
  } else if (args.includes('--drill-file') || args.includes('--drill-latest')) {
    const { drill } = await import('./offsite-drill.mjs')
    if (args.includes('--drill-file')) {
      const raw = (await readBackup(value('--drill-file'))).toString()
      const delta = value('--delta-file') ? (await readBackup(value('--delta-file'))).toString() : undefined
      console.log('文件恢复演练', await drill(raw, delta))
    } else {
      const day = query('SELECT day::text FROM public.db_backup ORDER BY day DESC LIMIT 1')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail('备份日期无效')
      const raw = download(day)
      const pair = generateKeyPairSync('rsa', { modulusLength: 3072 })
      const recovered = unseal(encrypt(raw, pair.publicKey), pair.privateKey).toString()
      if (recovered !== raw) fail('加密往返不一致')
      const summary = await drill(recovered)
      console.log('最新快照恢复演练（临时密钥）', day, summary)
      if (args.includes('--with-delta')) {
        const { checkpointSql } = await import('./checkpoint.mjs')
        const delta = query(checkpointSql(day))
        const verified = await drill(recovered, unseal(encrypt(delta, pair.publicKey), pair.privateKey).toString())
        if (node) (await import('./backup-node.mjs')).heartbeat(query, node, day, true)
        log('日备份和差量恢复成功 ' + day + ' ' + JSON.stringify(verified))
      }
    }
  }
  else if (args.includes('--decrypt')) await decrypt(value('--decrypt'), value('--out'))
  else if (args.length) fail(`不认识的参数：${args.join(' ')}`)
  else {
    try { pull() } catch (e) {
      log(`✖ ${e.message}`)
      process.exitCode = 1
    }
    warnIfStale()
  }
} catch (e) {
  log(`✖ ${e instanceof SyntaxError ? '响应格式错误' : e.message}`)
  process.exitCode = 1
}
