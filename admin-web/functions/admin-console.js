/**
 * 后台接口转发（Cloudflare Pages Function）：admin.ulink.ren/admin-console → CloudBase 云函数。
 *
 * ulink.ren 的网关会去掉跨域响应头，浏览器不能直连；经这里转发后页面与接口同源，
 * 登录 Cookie 只落在 admin.ulink.ren，主站完全接触不到。
 * 这里不做鉴权、不存任何密钥：来源、登录与确认全部由云函数校验，Origin 原样带过去。
 */
const UPSTREAM = 'https://ulink.ren/admin-console'

export async function forward(request, upstream = UPSTREAM) {
  const out = (status, body, extra = []) => new Response(body, {
    status,
    headers: [['Content-Type', 'application/json; charset=utf-8'], ['Cache-Control', 'no-store'], ['X-Content-Type-Options', 'nosniff'], ['X-Robots-Tag', 'noindex'], ...extra],
  })
  if (request.method !== 'POST') return out(405, '{"error":"不支持的请求"}')
  const headers = { 'Content-Type': 'application/json' }
  for (const k of ['Origin', 'Cookie']) if (request.headers.get(k)) headers[k] = request.headers.get(k)
  try {
    const body = await request.text()
    const res = await fetch(upstream, { method: 'POST', headers, body, redirect: 'manual' })
    return out(res.status, await res.text(), res.headers.getSetCookie().map((v) => ['Set-Cookie', v]))
  } catch {
    return out(502, '{"error":"连不上服务器，请稍后再试"}')
  }
}

export const onRequest = ({ request }) => forward(request)
