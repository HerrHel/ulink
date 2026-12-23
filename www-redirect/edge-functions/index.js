/**
 * www.ulink.ren → ulink.ren（EdgeOne Makers 边缘函数，项目 ulink-www）。
 * 云开发个人版只能绑一个域名，www 单独放这里做 301。
 * 不用 edgeone.json 的 redirects：实测首页会跳到字面量「/:splat」，且会丢掉查询参数。
 */
export function onRequest({ request }) {
  const { pathname, search } = new URL(request.url)
  return new Response(null, { status: 301, headers: { Location: `https://ulink.ren${pathname}${search}`, 'Cache-Control': 'public, max-age=3600' } })
}
