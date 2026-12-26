#!/usr/bin/env node
/**
 * 发布第一步：把 dist/assets 预先压缩后上传到静态托管，并经线上网关核对。
 *
 * 为什么要自己压：ulink.ren 直连云开发网关，网关不压缩响应；平台的自动压缩只随「边缘加速」提供，
 * 要标准版套餐。源站文件自带 Content-Encoding 时网关原样放行，所以在上传前压好即可。
 * ⚠️ 只能用 Brotli：网关会把 gzip 文件先解开再发出（2026-12-26 实测），等于没压。
 * 网关不会按浏览器能力切换格式，不支持 Brotli 的客户端会打不开；构建目标本来就只支持
 * Chrome 111 / Safari 16.4 及以上（Vite 默认），它们都支持。
 *
 * assets/ 下的文件名都带内容哈希，内容变了名字就变，因此同时设一年的强缓存。
 * HTML / sw.js / version.json 不在此列，仍由 `tcb hosting deploy` 原样上传，更新才能及时生效。
 *
 * 每次都重传当前版本的全部文件，不跳过未变化的：prune-hosting-assets.mjs 靠「最后修改时间」
 * 判断哪些旧文件没人用了。
 *
 * 任何一步失败都以非零退出，此时入口文件还没上传，线上保持旧版本。
 *
 * 用法（由 ci.yml 的 deploy 调用）：
 *   CLOUDBASE_APIKEY=… ENV_ID=… node scripts/upload-hosting-assets.mjs
 *   node scripts/upload-hosting-assets.mjs --dry-run     # 只压缩并统计，不联网
 * 可选环境变量：DIST_DIR（默认 dist）、SITE_ORIGIN（默认 https://ulink.ren）
 */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { brotliCompressSync, constants } from 'node:zlib'

const CACHE_CONTROL = 'public, max-age=31536000, immutable'
/** 扩展名 → 类型与是否压缩；遇到没登记的类型直接报错，避免悄悄用错 Content-Type */
const TYPES = {
  '.js': { type: 'application/javascript', compress: true },
  '.css': { type: 'text/css', compress: true },
  '.svg': { type: 'image/svg+xml', compress: true },
  '.json': { type: 'application/json', compress: true },
  '.woff2': { type: 'font/woff2', compress: false },
  '.png': { type: 'image/png', compress: false },
  '.webp': { type: 'image/webp', compress: false },
  '.jpg': { type: 'image/jpeg', compress: false },
}
/** Rolldown / Vite 产物名：xxx-<8 位哈希>.ext */
const HASHED_NAME = /-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/
const UPLOAD_CONCURRENCY = 8
const VERIFY_LARGEST = 5

const digest = (algo, buf) => createHash(algo).update(buf).digest('hex')

/** 读出一个资源并算好上传所需的内容与响应头 */
export function prepareAsset(path, raw) {
  const spec = TYPES[extname(path)]
  if (!spec) throw new Error(`未登记的资源类型：${path}，请在 TYPES 中补充`)
  if (!HASHED_NAME.test(path)) throw new Error(`文件名不带内容哈希，不能设长期缓存：${path}`)
  let body = raw
  let encoding
  if (spec.compress) {
    const br = brotliCompressSync(raw, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 11,
        [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
        [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    })
    // 极小的文件压完可能更大，那就原样传
    if (br.length < raw.length) {
      body = br
      encoding = 'br'
    }
  }
  return { path, body, encoding, contentType: spec.type, rawBytes: raw.length, rawSha: digest('sha256', raw) }
}

export function collectAssets(distDir) {
  const dir = join(distDir, 'assets')
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const file = join(e.parentPath ?? e.path, e.name)
      return prepareAsset(relative(distDir, file).split(sep).join('/'), readFileSync(file))
    })
}

/** 上线前要经网关核对的文件：首屏引用的全部 + 体积最大的几个 */
export function pickForVerify(assets, appHtml) {
  const first = new Set([...appHtml.matchAll(/(?:src|href)="\/?(assets\/[^"]+)"/g)].map((m) => m[1]))
  const largest = [...assets].sort((a, b) => b.rawBytes - a.rawBytes).slice(0, VERIFY_LARGEST)
  return [...new Set([...assets.filter((a) => first.has(a.path)), ...largest])]
}

/** 核对线上返回的一个文件，返回问题说明；没问题返回 null */
export function checkServed(asset, { status, encoding, cacheControl, body }) {
  if (status !== 200) return `HTTP ${status}`
  if ((encoding || undefined) !== asset.encoding) return `压缩格式应为 ${asset.encoding || '无'}，实际 ${encoding || '无'}`
  if (cacheControl !== CACHE_CONTROL) return `缓存头不符：${cacheControl || '无'}`
  if (digest('sha256', body) !== asset.rawSha) return '内容与本地产物不一致'
  return null
}

/** 限并发执行；任一失败即停止派发并抛出 */
export async function runPool(items, limit, worker) {
  const queue = items.values()
  let failed = false
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (const item of queue) {
        if (failed) return
        try {
          await worker(item)
        } catch (e) {
          failed = true
          throw e
        }
      }
    }),
  )
}

const kb = (n) => `${(n / 1024).toFixed(0)}KB`
const sum = (list, f) => list.reduce((n, a) => n + f(a), 0)

async function main() {
  const distDir = process.env.DIST_DIR || 'dist'
  const siteOrigin = (process.env.SITE_ORIGIN || 'https://ulink.ren').replace(/\/+$/, '')
  const assets = collectAssets(distDir)
  const toVerify = pickForVerify(assets, readFileSync(join(distDir, 'app.html'), 'utf8'))
  if (assets.length < 20 || toVerify.length <= VERIFY_LARGEST) {
    throw new Error(`产物异常：assets ${assets.length} 个，待核对 ${toVerify.length} 个`)
  }
  console.log(
    `assets ${assets.length} 个：${kb(sum(assets, (a) => a.rawBytes))} → ${kb(sum(assets, (a) => a.body.length))}，` +
      `上线前核对 ${toVerify.length} 个`,
  )
  if (process.argv.includes('--dry-run')) return

  const { CLOUDBASE_APIKEY: apiKey, ENV_ID: envId, TCB_REGION: region } = process.env
  if (!apiKey || !envId) throw new Error('缺少 CLOUDBASE_APIKEY 或 ENV_ID')
  // 用到才加载：--dry-run 与单测不需要云端 SDK
  const { openHostingBucket, withRetry } = await import('./hosting/client.mjs')
  const { base, call } = await openHostingBucket({ apiKey, envId, region })

  await runPool(assets, UPLOAD_CONCURRENCY, (a) =>
    withRetry(`上传 ${a.path}`, async () => {
      const res = await call('putObject', {
        Key: base ? `${base}/${a.path}` : a.path,
        Body: a.body,
        ContentLength: a.body.length,
        ContentType: a.contentType,
        CacheControl: CACHE_CONTROL,
        ...(a.encoding ? { ContentEncoding: a.encoding } : {}),
      })
      // 单次上传的 ETag 就是内容 MD5，借此确认没传坏
      const etag = String(res.ETag || '').replace(/"/g, '')
      if (etag !== digest('md5', a.body)) throw new Error(`ETag 不符（${etag || '无'}）`)
    }),
  )
  console.log('上传完成，开始经线上网关核对')

  await runPool(toVerify, UPLOAD_CONCURRENCY, (a) =>
    withRetry(`核对 ${a.path}`, async () => {
      // 带查询参数避开网关上可能残留的旧响应；fetch 会自动解压，body 是解压后的内容
      const res = await fetch(`${siteOrigin}/${a.path}?v=${Date.now()}`, {
        headers: { 'Accept-Encoding': 'br' },
        signal: AbortSignal.timeout(60_000),
      })
      const problem = checkServed(a, {
        status: res.status,
        encoding: res.headers.get('content-encoding'),
        cacheControl: res.headers.get('cache-control'),
        body: Buffer.from(await res.arrayBuffer()),
      })
      if (problem) throw new Error(problem)
    }),
  )
  console.log(`线上核对通过：${toVerify.length} 个文件的压缩、缓存头与内容都正确`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`::error::assets 上传或核对失败，线上保持原版本：${e?.message || e?.code || e}`)
    process.exitCode = 1
  })
}
