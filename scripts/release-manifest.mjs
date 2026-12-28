#!/usr/bin/env node
/**
 * 发布兼容性清单（只读：不部署、不连数据库、不改仓库）
 *
 * 站点、云函数、数据库、后台、扩展是各自发布的，版本号对得上不代表全都发了。
 * 本脚本从「基准提交 → 当前工作区」的改动推出这次要发哪些东西、按什么顺序、发完怎么验、怎么退；
 * 改了共享源时列出全部消费它的函数（含间接依赖），漏发任何一个都会指出来。
 *
 *   node scripts/release-manifest.mjs                       基准取线上站点版本（读 /version.json）
 *   node scripts/release-manifest.mjs --base <提交>          指定基准
 *   ... --out outputs/release.md                            另存一份
 *   ... --status outputs/release.json --mark fn:pay=已执行    记录进度，多项用逗号隔开（只写这个状态文件）
 *   ... --status outputs/release.json --check               有未完成项或阻断问题时退出码 1
 *
 * 状态只有四种：不涉及 / 待发布 / 已执行 / 已验证。记录时带内容指纹，之后代码再变会自动退回「待发布」。
 *
 * ⚠️ 云函数和数据库的线上版本无法从站点版本得知。基准之前若有漏发，本清单看不出来；
 *    拿不准时把 --base 指到更早、确认全部发过的提交。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildSync } from 'esbuild'
import { JOBS, renderFnAsset } from './fn-asset-jobs.mjs'

const PROD = 'https://ulink.ren'
const MIGRATION = /^cloudbase\/migrations\/[^/]+\.sql$/
const FN_FILE = /^cloudbase\/functions\/([^/]+)\//
const SITE = /^(src\/(?!__tests__\/)|public\/|build\/|[^/]+\.html$|vite\.config\.ts$|package(-lock)?\.json$|\.env\.production$)/
/** 进得了仓库但不随任何一端发布 */
const NOT_SHIPPED = /^(src\/__tests__\/|e2e\/|docs\/|promo\/|scripts\/|cloudbase\/tests\/|\.github\/|\.workbuddy\/|\.githooks\/|[^/]+\.md$|(eslint|playwright|vitest)[^/]*$|tsconfig[^/]*$|\.git[^/]*$)/
export const STATUSES = ['待发布', '已执行', '已验证']

const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12)
const lf = (s) => s.replace(/\r\n/g, '\n')

/** 共享源 → 消费它的函数。inputs 取自 esbuild 实际打包结果，间接依赖也算 */
export function sharedConsumers(root = process.cwd(), jobs = JOBS) {
  const consumers = new Map()
  const stale = []
  for (const job of jobs) {
    const { code, inputs } = renderFnAsset(job, root)
    const fn = FN_FILE.exec(job.to)[1]
    for (const f of inputs) consumers.set(f, (consumers.get(f) || new Set()).add(fn))
    const out = resolve(root, job.to)
    if (!existsSync(out) || lf(readFileSync(out, 'utf8')) !== code) stale.push(job.to)
  }
  return { consumers, stale }
}

/** 去掉注释再找会让旧版前端 / 函数出错的语句 */
export function breakingSql(sql) {
  const body = sql.replace(/--.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
  return [
    [/\bDROP\s+TABLE\b/i, '删表'],
    [/\bDROP\s+COLUMN\b/i, '删列'],
    [/\bDROP\s+FUNCTION\b/i, '删函数'],
    [/\bRENAME\s+(COLUMN|TO)\b/i, '改名'],
    [/\bALTER\s+(COLUMN\s+)?\w+\s+(SET\s+DATA\s+)?TYPE\b/i, '改列类型'],
    [/\bSET\s+NOT\s+NULL\b/i, '改为必填'],
  ].filter(([re]) => re.test(body)).map(([, name]) => name)
}

/**
 * 纯函数：改动列表 → 清单。
 * changes: [{ path, status: 'A' | 'M' | 'D' }]；io 提供读文件与算指纹，便于测试替换。
 */
export function buildManifest({ changes, consumers, stale = [], probeInputs = new Set(), base, io }) {
  const items = new Map()
  const issues = []
  const notes = []
  const unknown = []
  const add = (id, make, why) => {
    if (!items.has(id)) items.set(id, { id, status: '待发布', why: [], ...make() })
    if (why && !items.get(id).why.includes(why)) items.get(id).why.push(why)
  }
  const fnItem = (fn) => () => ({
    order: 2, kind: '云函数', name: fn, hash: io.fnHash(fn),
    run: `node scripts/deploy-cloudbase-fn.mjs ${fn}`,
    verify: SMOKE[fn] || '调用一次真实接口，确认响应头 x-cloudbase-upstream-status-code 为 200',
    rollback: `在 ${short(base)} 的独立 worktree 里（放入 .env.local）重新部署 ${fn}。不要只检出函数目录：部署脚本会用当前共享源覆盖派生文件`,
  })

  for (const { path, status } of changes) {
    let hit = false
    if (MIGRATION.test(path)) {
      hit = true
      const name = path.split('/').pop()
      if (status !== 'A') {
        issues.push(`${name} 在基准里已存在，却被${status === 'D' ? '删除' : '修改'}。已执行过的迁移不能改，请另写一份修复`)
      }
      if (status !== 'D') {
        const sql = io.read(path)
        const breaking = breakingSql(sql)
        const bytes = Buffer.byteLength(sql, 'utf8')
        add(`db:${name}`, () => ({
          order: 1, kind: '数据库', name, hash: sha(lf(sql)),
          run: `node scripts/apply-cloudbase-migration.mjs ${path}`,
          verify: '先在本地跑 npm run test:db；执行后查线上的列、函数定义和授权是否与文件一致',
          rollback: '保留新增的列和函数，写一份新迁移向前修复',
        }), status === 'A' ? '新增迁移' : '迁移被修改')
        if (breaking.length) notes.push(`${name} 含${breaking.join('、')}：旧页面、旧扩展和旧函数还在用时会出错，确认它们都已升级再执行`)
        if (bytes > 10 * 1024) issues.push(`${name} 有 ${bytes} 字节，超过单批 10KB，执行脚本会拒绝，请拆分`)
      }
    }
    const own = FN_FILE.exec(path)
    if (own) {
      hit = true
      if (io.fnExists(own[1])) add(`fn:${own[1]}`, fnItem(own[1]), path)
      else notes.push(`函数 ${own[1]} 已从仓库删除，线上的函数和路由要在控制台手动处理`)
    }
    for (const fn of consumers.get(path) || []) { hit = true; add(`fn:${fn}`, fnItem(fn), `共享源 ${path}`) }
    if (/^cloudbase\/_shared\//.test(path) && !hit) {
      hit = true
      if (status === 'D') notes.push(`共享源 ${path} 已删除，确认没有线上函数仍靠它`)
      else notes.push(`共享源 ${path} 没有任何函数使用，检查 scripts/fn-asset-jobs.mjs 是否漏登记`)
    }
    if (probeInputs.has(path) || /^probe-pages\/(functions|dist)\//.test(path)) {
      hit = true
      add('probe', () => ({
        order: 2, kind: '海外探针', name: 'ulink-probe', hash: io.treeHash('probe-pages/functions'),
        run: '见 probe-pages/README.md', verify: '按 README 的示例地址各请求一次', rollback: `在 ${short(base)} 的 worktree 里重新部署`,
      }), path)
    }
    if (SITE.test(path)) {
      hit = true
      add('site', () => ({
        order: 3, kind: '静态网站', name: 'ulink.ren', hash: io.siteHash(),
        run: '合入 main，由 CI 测试全绿后发布（不要手动上传）',
        verify: 'npm run check:prod；再用旧页面不刷新操作一次，确认新函数兼容旧前端',
        rollback: `重跑 ${short(base)} 那次成功的 CI（gh run rerun <run id>，30 天内有效），或在 main 上 git revert`,
      }), path)
    }
    if (/^admin-web\/(?!dist\/)/.test(path) || path === 'scripts/admin/build-web.mjs') {
      hit = true
      add('admin', () => ({
        order: 3, kind: '管理后台', name: 'admin.ulink.ren', hash: io.treeHash('admin-web'),
        run: '按 docs/ADMIN_CONSOLE.md「部署步骤」发布', verify: '登录一次，看概览和用户详情', rollback: `用 ${short(base)} 重新生成页面并发布`,
      }), path)
    }
    if (/^extension\//.test(path)) {
      hit = true
      add('ext', () => {
        const [was, now] = io.extVersions()
        if (was === now) issues.push(`扩展文件有改动但版本号仍是 ${now}，商店会拒收同版本`)
        return {
          order: 4, kind: '浏览器扩展', name: `${was || '无'} → ${now}`, hash: io.treeHash('extension'),
          run: 'npm run ext:pack 后提交商店审核', verify: '旧版扩展打开新版页面、新版扩展打开新版页面各保存一次书签', rollback: '商店只能提交更高版本号，页面要继续兼容上一版扩展',
        }
      }, path)
    }
    if (/^cloudbase\/email-templates\//.test(path)) {
      hit = true
      add('mail', () => ({
        order: 2, kind: '邮件模板', name: '登录 / 验证邮件', hash: io.treeHash('cloudbase/email-templates'),
        run: 'node scripts/apply-cloudbase-email-templates.mjs', verify: '发一封测试邮件', rollback: `用 ${short(base)} 的模板重新应用`,
      }), path)
    }
    if (!hit && !NOT_SHIPPED.test(path)) unknown.push(path)
  }
  for (const f of stale) issues.push(`${f} 与真源不一致，先运行 node scripts/build-fn-assets.mjs`)
  const list = [...items.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  return { base, items: list, issues, notes, unknown }
}

/** 合入进度记录：指纹变了说明发布后又改过，退回待发布 */
export function applyStatus(manifest, record = {}) {
  for (const it of manifest.items) {
    const r = record[it.id]
    if (!r) continue
    if (r.hash === it.hash) { it.status = r.status; it.at = r.at } else manifest.notes.push(`${it.kind} ${it.name} 标记${r.status}之后又有改动，需要重新发布`)
  }
  return manifest
}

/** 漏发检查：同一个共享源的消费者有的发了、有的没发 */
export function missedConsumers(manifest) {
  const bySource = new Map()
  for (const it of manifest.items) {
    for (const w of it.why) if (w.startsWith('共享源 ')) bySource.set(w, [...(bySource.get(w) || []), it])
  }
  return [...bySource].flatMap(([src, its]) => {
    const missed = its.filter((i) => i.status === '待发布').map((i) => i.name)
    return missed.length && missed.length < its.length ? [`${src} 的消费者只发了一部分，漏了：${missed.join('、')}`] : []
  })
}

const short = (s) => String(s || '').slice(0, 8)

const SMOKE = {
  pay: '用测试账号创建一笔订单但不支付，确认能拿到二维码；再查一次交易明细',
  'share-ssr': 'npm run check:prod；打开一个公开分享和一个带密码的分享',
  'kb-api': '不带令牌应回 401，带有效令牌搜索应回 200，吊销后应回 401（docs/OPEN_API.md）',
  'admin-console': '登录后台，看概览和用户详情',
  'mimo-chat': '登录后提问一次，确认流式输出和次数扣减',
  maintenance: '手动触发一次，确认当天 db_backup 有新行；等 10 分钟，确认 private.billing_job.ran_at 有更新',
}
const SURFACES = ['数据库', '云函数', '海外探针', '邮件模板', '静态网站', '管理后台', '浏览器扩展']

export function toMarkdown(m, head) {
  const out = [`# 发布清单 ${short(m.base)} → ${head}`, '']
  const missed = missedConsumers(m)
  const list = (title, rows) => { if (rows.length) out.push(`## ${title}`, '', ...rows.map((r) => `- ${r}`), '') }
  list('必须先解决', [...m.issues, ...missed])
  list('需要留意', m.notes)
  list('没有归类的改动（请人工判断要不要发）', m.unknown)
  out.push('## 总览', '', '| 发布对象 | 状态 |', '|---|---|')
  for (const s of SURFACES) {
    const its = m.items.filter((i) => i.kind === s)
    const counts = STATUSES.map((st) => [st, its.filter((i) => i.status === st).length]).filter(([, n]) => n)
    out.push(`| ${s} | ${its.length ? counts.map(([st, n]) => `${st} ${n}`).join('，') : '不涉及'} |`)
  }
  out.push('')
  if (m.items.length) out.push('按下面的顺序发布，前一项验证通过再发下一项。', '')
  m.items.forEach((it, i) => {
    const why = it.why.length > 4 ? [...it.why.slice(0, 4), `等 ${it.why.length} 处`] : it.why
    out.push(`### ${i + 1}. ${it.kind} ${it.name}　${it.status}${it.at ? `（${it.at}）` : ''}`, '',
      `- 编号 \`${it.id}\`，内容指纹 \`${it.hash}\``, `- 原因：${why.join('；')}`,
      `- 发布：${it.run}`, `- 验证：${it.verify}`, `- 回退：${it.rollback}`, '')
  })
  return out.join('\n')
}

// ── 命令行 ──────────────────────────────────────────────
const git = (...a) => execFileSync('git', ['-c', 'core.quotepath=off', '-c', 'core.safecrlf=false', ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

function changesSince(base) {
  const rows = git('diff', '--name-status', '--no-renames', '-z', base).split('\0')
  const list = []
  for (let i = 0; i + 1 < rows.length; i += 2) list.push({ status: rows[i][0] === 'T' ? 'M' : rows[i][0], path: rows[i + 1] })
  const seen = new Set(list.map((c) => c.path))
  for (const p of git('ls-files', '--others', '--exclude-standard', '-z').split('\0')) if (p && !seen.has(p)) list.push({ status: 'A', path: p })
  return list
}

/** 指纹只看会发布的文件：已跟踪 + 未忽略的新文件，换行统一成 LF */
function hashFiles(paths, keep = () => true) {
  const files = git('ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...paths).split('\0')
  const h = createHash('sha256')
  for (const f of [...new Set(files)].filter((x) => x && keep(x) && existsSync(x)).sort()) h.update(f).update('\0').update(readFileSync(f, 'latin1').replace(/\r\n/g, '\n')).update('\0')
  return h.digest('hex').slice(0, 12)
}

async function resolveBase(arg) {
  if (arg) return git('rev-parse', '--verify', '--end-of-options', `${arg}^{commit}`).trim()
  const res = await fetch(`${PROD}/version.json?t=${Date.now()}`, { signal: AbortSignal.timeout(15000) })
  const commit = res.ok ? (await res.json()).commit : null
  if (typeof commit !== 'string' || !/^[0-9a-f]{7,40}$/i.test(commit)) throw new Error('读不到线上版本，请用 --base 指定基准提交')
  try { return git('rev-parse', '--verify', `${commit}^{commit}`).trim() } catch { throw new Error(`本地没有线上提交 ${short(commit)}，先 git fetch`) }
}

async function main(argv) {
  const opt = (n) => { const i = argv.indexOf(n); return i < 0 ? undefined : argv[i + 1] }
  const base = await resolveBase(opt('--base'))
  const { consumers, stale } = sharedConsumers()
  const probe = buildSync({ entryPoints: ['functions/api/check-link.ts', 'functions/api/read-page.ts'], outdir: 'probe-out', bundle: true, write: false, metafile: true, format: 'esm', logLevel: 'silent' })
  const manifest = buildManifest({
    changes: changesSince(base), consumers, stale, base,
    probeInputs: new Set(Object.keys(probe.metafile.inputs)),
    io: {
      read: (p) => readFileSync(p, 'utf8'),
      fnExists: (fn) => existsSync(`cloudbase/functions/${fn}`) && readdirSync(`cloudbase/functions/${fn}`).includes('index.js'),
      fnHash: (fn) => hashFiles([`cloudbase/functions/${fn}`]),
      treeHash: (dir) => hashFiles([dir]),
      siteHash: () => hashFiles(['.'], (f) => SITE.test(f)),
      extVersions: () => {
        let was = null
        try { was = JSON.parse(git('show', `${base}:extension/manifest.json`)).version } catch { /* 基准里还没有扩展 */ }
        return [was, JSON.parse(readFileSync('extension/manifest.json', 'utf8')).version]
      },
    },
  })

  const statusFile = opt('--status')
  const record = statusFile && existsSync(statusFile) ? JSON.parse(readFileSync(statusFile, 'utf8')) : {}
  const mark = opt('--mark')
  if (mark) {
    if (!statusFile) throw new Error('--mark 要和 --status <文件> 一起用')
    for (const one of mark.split(',')) {
      const [id, st] = one.split('=')
      const item = manifest.items.find((i) => i.id === id)
      if (!item) throw new Error(`清单里没有 ${id}`)
      if (!STATUSES.includes(st)) throw new Error(`状态只能是 ${STATUSES.join(' / ')}`)
      record[id] = { status: st, hash: item.hash, at: new Date().toLocaleString('zh-CN', { hour12: false }) }
    }
    writeFileSync(statusFile, `${JSON.stringify(record, null, 2)}\n`)
  }
  applyStatus(manifest, record)
  const dirty = git('status', '--porcelain').trim() ? '（含未提交改动）' : ''
  const md = toMarkdown(manifest, `${short(git('rev-parse', 'HEAD'))}${dirty}`)
  if (opt('--out')) writeFileSync(opt('--out'), md)
  console.log(md)
  if (!argv.includes('--check')) return 0
  return manifest.issues.length || manifest.unknown.length || manifest.items.some((i) => i.status === '待发布') ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c }, (e) => { console.error(`✖ ${e.message}`); process.exitCode = 2 })
}
