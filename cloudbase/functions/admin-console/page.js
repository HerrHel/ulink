/** 把 public/ 三个文件拼成单个页面；内联脚本 / 样式用哈希放行，其余一律禁止 */
const { createHash } = require('crypto')
const { readFileSync } = require('fs')
const { join } = require('path')

const load = (f) => readFileSync(join(__dirname, 'public', f), 'utf8').replace(/\r\n/g, '\n')
const css = load('style.css')
const js = load('app.js')
const html = load('index.html').replace('/*STYLE*/', () => css).replace('/*SCRIPT*/', () => js)
const hash = (s) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`

exports.renderPage = () => html
exports.SECURITY_HEADERS = {
  'Content-Security-Policy': `default-src 'none'; script-src ${hash(js)}; style-src ${hash(css)}; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  // 后台与主站同域：断开与主站窗口的互相引用，主站脚本无法操作已登录的后台页
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Cache-Control': 'no-store',
}
