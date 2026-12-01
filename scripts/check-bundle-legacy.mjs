/**
 * 生产包 Supabase 遗留指纹检查（Supabase 退役路线图 P0-1，见 docs/SUPABASE_RETIREMENT.md）
 *
 * 扫 dist/assets/*.js，按指纹统计「出现次数」与「命中 chunk 数」，并与基线
 * scripts/bundle-legacy-baseline.json 比较：
 *   - 任一指纹出现次数 **超过** 基线 → 退出码 1（防止退役过程中回潮）；
 *   - 低于基线 → 提示下调基线（退役每推进一步，基线只降不升）；
 *   - 同时打印 JS 总体积与 gzip 体积，作为包体收益对照。
 *
 * 为什么按出现次数而不按 chunk 数判：分包策略变化会让同一段代码换 chunk 甚至拆成两份，
 * chunk 数抖动大；字面量出现次数只随源码增删变化。
 *
 * 用法：
 *   node scripts/check-bundle-legacy.mjs                 # 先 npm run build
 *   node scripts/check-bundle-legacy.mjs --update        # 用当前产物重写基线（只在确认下降后用）
 *   node scripts/check-bundle-legacy.mjs --dir other/dist
 */
import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { gzipSync } from 'node:zlib'

const args = process.argv.slice(2)
const UPDATE = args.includes('--update')
const dirIdx = args.indexOf('--dir')
const DIST = resolve(dirIdx >= 0 ? args[dirIdx + 1] : 'dist')
const ASSETS = join(DIST, 'assets')
const BASELINE_FILE = resolve('scripts/bundle-legacy-baseline.json')

/** 指纹：名称 → 正则（全局匹配计次）。改动指纹定义需同步重写基线。 */
const FINGERPRINTS = {
  // Supabase 项目域名（含 Storage 旧图片前缀、Edge Function 端点）
  'supabase-host': /[a-z0-9]{20}\.supabase\.co/g,
  // anon key：JWT payload 以 {"iss":"supabase" 开头的 base64 片段
  'supabase-anon-key': /eyJpc3MiOiJzdXBhYmFzZSI/g,
  // Supabase Edge Function 路径
  'edge-functions-v1': /\/functions\/v1\//g,
  // lib/supabase.ts 的 null client
  'null-client': /Supabase 未配置/g,
  // supabase-js 自身（已被构建期常量摇掉，必须保持 0）
  'supabase-js-internals': /postgrest|GoTrue|realtime\/v1|@supabase\//g,
}

if (!existsSync(ASSETS)) {
  console.error(`✖ 找不到 ${ASSETS}，请先 npm run build`)
  process.exit(2)
}

const files = readdirSync(ASSETS).filter((f) => f.endsWith('.js'))
const result = {}
for (const name of Object.keys(FINGERPRINTS)) result[name] = { count: 0, chunks: [] }

let rawBytes = 0
let gzipBytes = 0
for (const f of files) {
  const p = join(ASSETS, f)
  const buf = readFileSync(p)
  rawBytes += statSync(p).size
  gzipBytes += gzipSync(buf).length
  const text = buf.toString('utf8')
  for (const [name, re] of Object.entries(FINGERPRINTS)) {
    const n = (text.match(re) || []).length
    if (n > 0) {
      result[name].count += n
      // 去掉内容哈希，输出更稳定、便于肉眼比对
      result[name].chunks.push(f.replace(/-[A-Za-z0-9_-]{8}\.js$/, '.js'))
    }
  }
}

const kb = (n) => (n / 1024).toFixed(1) + ' KB'
console.log(`扫描 ${files.length} 个 JS chunk：总计 ${kb(rawBytes)}，gzip ${kb(gzipBytes)}`)

const baseline = existsSync(BASELINE_FILE) ? JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) : null
let failed = false
let canLower = false
for (const [name, { count, chunks }] of Object.entries(result)) {
  const base = baseline?.fingerprints?.[name]
  let mark = ''
  if (typeof base === 'number') {
    if (count > base) { mark = `  ✖ 超过基线 ${base}`; failed = true }
    else if (count < base) { mark = `  ↓ 低于基线 ${base}`; canLower = true }
  }
  console.log(`  ${name.padEnd(22)} ${String(count).padStart(3)} 次  [${chunks.join(', ') || '-'}]${mark}`)
}

if (UPDATE) {
  const out = {
    _note: '由 scripts/check-bundle-legacy.mjs --update 生成；退役推进中只降不升，见 docs/SUPABASE_RETIREMENT.md',
    fingerprints: Object.fromEntries(Object.entries(result).map(([k, v]) => [k, v.count])),
    size: { jsBytes: rawBytes, jsGzipBytes: gzipBytes, chunks: files.length },
  }
  writeFileSync(BASELINE_FILE, JSON.stringify(out, null, 2) + '\n', 'utf8')
  console.log(`✔ 已写入基线 ${BASELINE_FILE}`)
  process.exit(0)
}

if (!baseline) {
  console.log('（无基线文件，仅报告；用 --update 生成）')
} else if (failed) {
  console.error('✖ Supabase 遗留指纹回潮：上面标 ✖ 的项比基线多。新代码不要再引入 Supabase 分支/端点。')
  process.exit(1)
} else if (canLower) {
  console.log('提示：有指纹低于基线，确认是退役推进所致后运行 --update 下调基线。')
}
