/**
 * pinned-request — 连接固定到「刚校验过的 IP」的 GET 请求（仅 Node）
 *
 * 先查 DNS 判断是不是公网、再用 fetch(域名) 访问，fetch 会重新解析一次：对方把域名的
 * 第二次解析改成 127.0.0.1 / 169.254.169.254，就能让服务器访问自己的内网。这里不再解析，
 * 直接连校验过的 IP；证书校验、SNI 与 Host 仍用原域名。不跟随重定向，由调用方逐跳校验。
 *
 * check-link 只要状态码，用的是同思路的 pinned-fetch.js；这里要读正文，返回标准 Response。
 */
const NO_BODY = new Set([204, 205, 304])

export async function requestPinned(
  url: URL,
  addresses: string[],
  opts: { headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<Response> {
  const [http, https, net, zlib, stream] = await Promise.all([
    import('node:http'), import('node:https'), import('node:net'), import('node:zlib'), import('node:stream'),
  ])
  const address = addresses.find((a) => net.isIP(a) === 4) ?? addresses.find((a) => net.isIP(a) === 6)
  if (!address) throw new Error('pinned address missing')
  const family = net.isIP(address)
  const secure = url.protocol === 'https:'
  const host = url.hostname.replace(/^\[|\]$/g, '')

  return new Promise<Response>((resolve, reject) => {
    const req = (secure ? https : http).request({
      hostname: host,
      ...(secure && !net.isIP(host) ? { servername: host } : {}),
      // node 默认不带 ALPN，百度等站点会把「浏览器 UA + 没有 ALPN」当机器人直接断开
      ...(secure ? { ALPNProtocols: ['http/1.1'] } : {}),
      port: Number(url.port) || (secure ? 443 : 80),
      path: url.pathname + url.search,
      method: 'GET',
      agent: false,
      headers: { 'Accept-Encoding': 'gzip, deflate, br', ...opts.headers, Host: url.host },
      signal: opts.signal,
      lookup: (_name, o, cb) => {
        if (o && o.all) (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address, family }])
        else cb(null, address, family)
      },
    }, (res) => {
      const status = res.statusCode ?? 0
      const headers = new Headers()
      for (let i = 0; i < res.rawHeaders.length; i += 2) {
        try { headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]) } catch { /* 不合法的头丢掉 */ }
      }
      if (status < 200 || status > 599 || NO_BODY.has(status)) {
        res.resume()
        if (NO_BODY.has(status)) resolve(new Response(null, { status, headers }))
        else reject(new Error('bad upstream status'))
        return
      }
      const enc = String(res.headers['content-encoding'] || '').trim().toLowerCase()
      const decoder = enc === 'gzip' || enc === 'x-gzip' ? zlib.createGunzip()
        : enc === 'deflate' ? zlib.createInflate()
          : enc === 'br' ? zlib.createBrotliDecompress() : null
      // pipeline 负责把任一端的出错 / 取消传给另一端；错误由读取正文的一方收到
      const body = decoder ? stream.pipeline(res, decoder, () => {}) : res
      resolve(new Response(stream.Readable.toWeb(body as import('node:stream').Readable) as unknown as ReadableStream, { status, headers }))
    })
    req.on('error', reject)
    req.end()
  })
}
