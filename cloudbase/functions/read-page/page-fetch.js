/**
 * page-fetch — 抓取用户给的公开网页（跟随跳转，限大小、限时间）
 *
 * SSRF 防护：每一跳都重新校验 URL 形状与 DNS，并把连接固定到校验过的 IP
 * （否则二次解析可能指向内网）。不带 Cookie，不带任何本服务凭据。
 */
const http = require('node:http')
const https = require('node:https')
const net = require('node:net')
const zlib = require('node:zlib')
const dns = require('node:dns').promises
const { validateUrlShape, isTargetDnsSafeSyncResults } = require('./ssrf-guard.js')

const MAX_REDIRECTS = 5
const MAX_BYTES = 2 * 1024 * 1024
const USER_AGENT = 'Mozilla/5.0 (compatible; ulink-reader/1.0; +https://ulink.ren)'
const TEXT_TYPES = /^(text\/(html|plain|markdown)|application\/xhtml\+xml)/i

/** 读取失败；message 直接给用户看，status 是目标站的状态码（有的话） */
class PageError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'PageError'
    this.status = status
  }
}

/** 解析出可连接的公网 IP；内网 / 解析不到一律拒绝 */
async function resolvePublic(hostname, resolver = dns) {
  const host = hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(host)) return host // 内网字面量已被 validateUrlShape 拦下
  const [v4, v6] = await Promise.all([
    resolver.resolve4(host).catch(() => []),
    resolver.resolve6(host).catch(() => []),
  ])
  if (!isTargetDnsSafeSyncResults(host, [...v4, ...v6])) throw new PageError('网址无法访问')
  return v4[0] || v6[0]
}

/** DNS 查询本身不认 signal，这里让它跟着整体超时一起结束 */
function withSignal(promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/** 单次请求（不跟随跳转）。2xx 的文本内容读进内存，超过上限就截断 */
function requestOnce(url, address, signal) {
  const mod = url.protocol === 'https:' ? https : http
  const family = net.isIP(address)
  return new Promise((resolve, reject) => {
    let partial = null
    const req = mod.request(url, {
      signal,
      agent: false,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Accept-Encoding': 'gzip, deflate, br',
      },
      lookup: (_host, opts, cb) => (opts && opts.all ? cb(null, [{ address, family }]) : cb(null, address, family)),
    }, (res) => {
      const status = res.statusCode || 0
      const type = String(res.headers['content-type'] || '')
      const done = (body) => resolve({ status, type, location: res.headers.location || '', body })
      if (status < 200 || status >= 300) {
        res.destroy()
        return done(Buffer.alloc(0))
      }
      if (type && !TEXT_TYPES.test(type)) {
        res.destroy()
        return reject(new PageError('这个链接不是网页，无法读取正文'))
      }
      const encoding = String(res.headers['content-encoding'] || '').toLowerCase()
      const unzip = encoding === 'br' ? zlib.createBrotliDecompress()
        : encoding === 'gzip' || encoding === 'deflate' ? zlib.createUnzip()
          : null
      const stream = unzip ? res.pipe(unzip) : res
      const chunks = []
      let size = 0
      // 大页面传到一半超时 / 断开：已收到的部分照样用（标题、描述都在开头）
      const fail = (e) => (size ? done(Buffer.concat(chunks)) : reject(e))
      stream.on('data', (chunk) => {
        chunks.push(chunk)
        size += chunk.length
        if (size >= MAX_BYTES) {
          done(Buffer.concat(chunks).subarray(0, MAX_BYTES))
          res.destroy()
          if (unzip) unzip.destroy()
        }
      })
      stream.on('end', () => done(Buffer.concat(chunks)))
      stream.on('error', fail)
      res.on('error', fail)
      partial = fail
    })
    req.on('error', (e) => (partial ? partial(e) : reject(e)))
    req.end()
  })
}

/** 返回 { url, type, body }。signal 控制整个过程（含跳转）的超时 */
async function fetchPage(rawUrl, { signal, resolver, request = requestOnce } = {}) {
  let url = validateUrlShape(rawUrl)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const address = await withSignal(resolvePublic(url.hostname, resolver), signal)
    const res = await request(url, address, signal)
    if (res.status >= 300 && res.status < 400 && res.location) {
      try {
        url = validateUrlShape(new URL(res.location, url).href)
      } catch {
        throw new PageError('页面跳转到了无法访问的地址')
      }
      continue
    }
    if (res.status < 200 || res.status >= 300) throw new PageError('页面读取失败 (HTTP ' + res.status + ')', res.status)
    return { url: url.href, type: res.type, body: res.body }
  }
  throw new PageError('页面跳转次数过多')
}

module.exports = { fetchPage, requestOnce, resolvePublic, PageError, MAX_BYTES }
