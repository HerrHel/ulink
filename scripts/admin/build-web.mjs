#!/usr/bin/env node
/**
 * 线上后台页面（admin-web/）→ admin-web/dist：单个 HTML + EdgeOne Makers 的 edgeone.json（响应头）与转发函数。
 *   node scripts/admin/build-web.mjs
 * 内联脚本 / 样式用哈希放行，其余一律禁止；页面里没有任何密钥。上线步骤见 docs/ADMIN_CONSOLE.md。
 */
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const DIR = resolve(import.meta.dirname, '../../admin-web')
const load = (f) => readFileSync(resolve(DIR, f), 'utf8').replace(/\r\n/g, '\n')
const TOKENS = resolve(import.meta.dirname, '../../src/styles/tokens.css')

/** 主站默认主题的颜色 / 圆角 / 字号变量；深色那组改为跟随系统，页面不用为此多跑一段脚本 */
export function siteTokens() {
  const css = readFileSync(TOKENS, 'utf8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\n\s*\n/g, '\n')
  const block = (selector) => {
    const at = css.indexOf(`\n${selector}{`)
    if (at < 0) throw new Error(`主站 tokens.css 里找不到 ${selector}`)
    return css.slice(css.indexOf('{', at), css.indexOf('\n}', at) + 2)
  }
  return `:root${block(':root,[data-theme="light"]')}\n@media (prefers-color-scheme: dark) { :root${block('[data-theme="dark"]')} }\n`
}
const hash = (s) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`

export function buildPage() {
  const css = siteTokens() + load('style.css')
  const js = load('app.js')
  return {
    html: load('index.html').replace('/*STYLE*/', () => css).replace('/*SCRIPT*/', () => js),
    headers: {
      'Content-Security-Policy': `default-src 'none'; script-src ${hash(js)}; style-src ${hash(css)}; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'Strict-Transport-Security': 'max-age=31536000',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)',
      // 不能用 no-referrer：那会让 POST 的 Origin 变成 null，被接口拒绝
      'Referrer-Policy': 'strict-origin',
      'X-Robots-Tag': 'noindex, nofollow',
      'Cache-Control': 'no-store',
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { html, headers } = buildPage()
  const out = resolve(DIR, 'dist')
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out)
  writeFileSync(resolve(out, 'index.html'), html)
  cpSync(resolve(DIR, 'edge-functions'), resolve(out, 'edge-functions'), { recursive: true })
  cpSync(resolve(DIR, 'middleware.js'), resolve(out, 'middleware.js'))
  const list = Object.entries(headers).map(([key, value]) => ({ key, value }))
  writeFileSync(resolve(out, 'edgeone.json'), JSON.stringify({ headers: [{ source: '/*', headers: list }] }, null, 2))
  writeFileSync(resolve(out, 'package.json'), '{"name":"ulink-admin","private":true,"type":"module"}\n')
  console.log('已生成 admin-web/dist')
}
