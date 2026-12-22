#!/usr/bin/env node
/**
 * 线上后台页面（admin-web/）→ admin-web/dist：单个 HTML + Cloudflare Pages 的 _headers。
 *   node scripts/admin/build-web.mjs
 * 内联脚本 / 样式用哈希放行，其余一律禁止；页面里没有任何密钥。上线步骤见 docs/ADMIN_CONSOLE.md。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const DIR = resolve(import.meta.dirname, '../../admin-web')
const load = (f) => readFileSync(resolve(DIR, f), 'utf8').replace(/\r\n/g, '\n')
const hash = (s) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`

export function buildPage() {
  const css = load('style.css')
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
  writeFileSync(resolve(out, '_headers'), `/*\n${Object.entries(headers).map(([k, v]) => `  ${k}: ${v}`).join('\n')}\n`)
  console.log('已生成 admin-web/dist')
}
