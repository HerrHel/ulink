/** http 一律转 https（EdgeOne 自定义域名默认不强制）；固定跳到后台首页，不带原路径 */
export function middleware({ request, next }) {
  const https = new URL(request.url).protocol === 'https:' || request.headers.get('X-Forwarded-Proto') === 'https'
  return https ? next() : new Response(null, { status: 301, headers: { Location: 'https://admin.ulink.ren/', 'Cache-Control': 'no-store' } })
}
