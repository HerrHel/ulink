#!/usr/bin/env node
/**
 * 与链本地管理页：只监听 127.0.0.1，不部署、不进构建产物。
 *
 *   npm run admin               # 连线上数据库
 *   npm run admin -- --demo     # 本地临时库 + 假数据，不联网
 *   可选：--no-open 不自动开浏览器；--port 4599
 *
 * 防护：每次启动生成随机口令（放在网址 # 之后，不会发给服务器日志）；
 * 校验 Host 防 DNS 重绑定、校验 Origin 防其他网页偷偷调用；页面 CSP 禁止外部资源。
 */
import http from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openCloud, openDemo } from './db.mjs'
import { InputError, PAGE_SIZE, explain, opResult, reads, writes } from './queries.mjs'

const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}
const HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
}

function sameToken(a, b) {
  const x = Buffer.from(String(a || ''))
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > 8192) throw new InputError('请求内容过大')
    chunks.push(c)
  }
  let body
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new InputError('请求内容不是有效 JSON') }
  if (!body || typeof body !== 'object') throw new InputError('请求内容不对')
  return body
}

export function createAdminServer(db, token) {
  const send = (res, code, data) => {
    res.writeHead(code, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(data))
  }
  const read = async (sql) => {
    const text = await db.run(sql)
    return text === null ? null : JSON.parse(text)
  }

  const server = http.createServer(async (req, res) => {
    try {
      const origin = `http://127.0.0.1:${server.address().port}`
      if (`http://${req.headers.host}` !== origin) return send(res, 403, { error: '只能用 127.0.0.1 访问' })
      const url = new URL(req.url, origin)

      if (!url.pathname.startsWith('/api/')) {
        const file = FILES[url.pathname]
        if (!file || req.method !== 'GET') return send(res, 404, { error: '没有这个页面' })
        res.writeHead(200, { ...HEADERS, 'Content-Type': file[1] })
        return res.end(readFileSync(resolve(import.meta.dirname, 'public', file[0])))
      }

      if (!sameToken(req.headers['x-admin-token'], token)) {
        return send(res, 401, { error: '口令无效，请用启动时终端里显示的网址重新打开' })
      }
      const name = url.pathname.slice('/api/'.length)

      if (req.method === 'GET' && name === 'meta') return send(res, 200, { mode: db.mode, label: db.label })
      if (req.method === 'GET' && Object.hasOwn(reads, name)) {
        const data = await read(reads[name](Object.fromEntries(url.searchParams)))
        if (name === 'user' && !data) return send(res, 404, { error: '找不到这个用户' })
        // 多取一条用来判断有没有下一页
        const paged = Array.isArray(data) && data.length > PAGE_SIZE
        return send(res, 200, { data: paged ? data.slice(0, PAGE_SIZE) : data, more: paged })
      }
      if (req.method === 'POST' && Object.hasOwn(writes, name)) {
        if (req.headers.origin !== origin) return send(res, 403, { error: '来源不对' })
        const { opId, ...input } = await readBody(req)
        await db.run(writes[name](input, opId))
        const done = await read(opResult(opId))
        if (!done) return send(res, 500, { error: '没有查到操作记录，请刷新后核对是否生效' })
        return send(res, 200, { data: done })
      }
      return send(res, 404, { error: '没有这个接口' })
    } catch (e) {
      if (e instanceof InputError) return send(res, 400, { error: e.message })
      const known = explain(e.message)
      if (known) return send(res, 409, { error: known })
      console.error('✖', e.code || '', e.message)
      return send(res, 502, { error: e.message })
    }
  })
  return server
}

async function main() {
  const args = process.argv.slice(2)
  const demo = args.includes('--demo')
  const p = args.indexOf('--port')
  const port = p >= 0 ? Number(args[p + 1]) : 4599
  if (demo) console.log('正在准备演示数据…')
  const db = demo ? await openDemo() : openCloud()
  // 演示模式只有假数据，用固定口令便于自动化检查
  const token = demo ? 'demo' : randomBytes(24).toString('base64url')
  const server = createAdminServer(db, token)
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `✖ 端口 ${port} 已被占用：管理页可能已经开着，或用 --port 换一个` : `✖ ${e.message}`)
    process.exit(1)
  })
  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${server.address().port}/#${token}`
    console.log(`\n与链管理页（${db.label}）：${url}\n网址里含本次口令，请勿外传。按 Ctrl+C 关闭。`)
    if (args.includes('--no-open')) return
    const [cmd, argv] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]]
    spawn(cmd, argv, { stdio: 'ignore', detached: true }).on('error', () => {}).unref()
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`✖ ${e.message}`); process.exit(1) })
}
