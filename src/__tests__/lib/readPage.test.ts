/**
 * read-page 云函数：直接抓取网页的 SSRF 防护与正文提取。
 */
import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { fetchPage } = require('../../../cloudbase/functions/read-page/page-fetch.js')
const { pageToText } = require('../../../cloudbase/functions/read-page/page-text.js')

const dnsTo = (ip: string) => ({ resolve4: async () => [ip], resolve6: async () => [] })
const reply = (over: Record<string, unknown> = {}) => ({ status: 200, type: 'text/html', location: '', body: Buffer.from('<p>ok</p>'), ...over })
const page = (html: string | Buffer, type = 'text/html') => ({ url: 'https://a.example/', type, body: Buffer.from(html) })

describe('抓取防护', () => {
  it('连接固定到校验过的公网 IP', async () => {
    const request = vi.fn(async () => reply())
    await fetchPage('https://a.example/x', { resolver: dnsTo('93.184.216.34'), request })
    expect((request.mock.calls[0] as unknown[])[1]).toBe('93.184.216.34')
  })

  it.each(['http://127.0.0.1/', 'http://169.254.169.254/latest', 'ftp://a.example/', 'https://a.example:8080/', 'https://u:p@a.example/'])('拒绝 %s', async url => {
    const request = vi.fn()
    await expect(fetchPage(url, { resolver: dnsTo('93.184.216.34'), request })).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
  })

  it('域名解析到内网时拒绝', async () => {
    const request = vi.fn()
    await expect(fetchPage('https://evil.example/', { resolver: dnsTo('10.0.0.1'), request })).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
  })

  it('每一跳跳转都重新校验', async () => {
    const request = vi.fn(async () => reply({ status: 302, location: 'http://127.0.0.1/admin' }))
    await expect(fetchPage('https://a.example/', { resolver: dnsTo('93.184.216.34'), request })).rejects.toThrow('无法访问')
    expect(request).toHaveBeenCalledOnce()
  })

  it('DNS 迟迟不返回也受整体超时约束', async () => {
    const hang = () => new Promise<string[]>(() => {})
    const run = fetchPage('https://a.example/', { resolver: { resolve4: hang, resolve6: hang }, signal: AbortSignal.timeout(50), request: vi.fn() })
    await expect(run).rejects.toThrow(/timeout/i)
  })

  it('跟随正常跳转；错误状态与跳转过多时报错', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(reply({ status: 301, location: '/new' }))
      .mockResolvedValueOnce(reply())
    expect((await fetchPage('https://a.example/', { resolver: dnsTo('93.184.216.34'), request })).url).toBe('https://a.example/new')
    await expect(fetchPage('https://a.example/', { resolver: dnsTo('93.184.216.34'), request: async () => reply({ status: 412 }) })).rejects.toThrow('412')
    await expect(fetchPage('https://a.example/', { resolver: dnsTo('93.184.216.34'), request: async () => reply({ status: 302, location: '/loop' }) })).rejects.toThrow('次数过多')
  })
})

describe('传输中断', () => {
  it('超时时用已收到的部分；一个字节都没收到才算失败', async () => {
    const http = require('node:http')
    const { requestOnce } = require('../../../cloudbase/functions/read-page/page-fetch.js')
    const server = http.createServer((req: { url: string }, res: { writeHead: (s: number, h: object) => void; write: (t: string) => void }) => {
      if (req.url === '/half') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.write('<title>半页</title>') }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const at = (path: string) => new URL(`http://127.0.0.1:${server.address().port}${path}`)
    try {
      const half = await requestOnce(at('/half'), '127.0.0.1', AbortSignal.timeout(300))
      expect(half.body.toString()).toBe('<title>半页</title>')
      await expect(requestOnce(at('/none'), '127.0.0.1', AbortSignal.timeout(100))).rejects.toThrow()
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
})

describe('正文提取', () => {
  it('取标题、描述与正文，丢掉脚本和导航', () => {
    const text = pageToText(page('<html><head><title>站点 &amp; 名</title><meta name="description" content="一句介绍"><style>.a{}</style></head><body><nav>菜单</nav><script>var x="<p>假</p>"</script><h1>大标题</h1><p>第一段 1 < 2</p><!-- 注释 --><footer>页脚</footer></body></html>'))
    expect(text).toContain('Title: 站点 & 名')
    expect(text).toContain('Description: 一句介绍')
    expect(text).toContain('大标题\n第一段 1 < 2')
    for (const gone of ['菜单', '假', '注释', '页脚', '.a{}']) expect(text).not.toContain(gone)
  })

  it('「İ」转小写会变长，不能让闭合标签的位置错开', () => {
    const i = 'İ'.repeat(60)
    const text = pageToText(page(`<TITLE>${i}Haber</TITLE><p>${i}</p><script>x()</SCRIPT><p>正文甲</p><nav>菜单</nav><p>正文乙</p>`))
    expect(text).toContain(`Title: ${i}Haber\n`)
    expect(text).toContain(`${i}\n正文甲\n正文乙`)
    for (const gone of ['x()', '菜单', '<']) expect(text).not.toContain(gone)
  })

  it('按页面声明的 GBK 解码', () => {
    const gbk = Buffer.concat([Buffer.from('<meta charset="gbk"><p>'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('</p>')])
    expect(pageToText(page(gbk))).toContain('中文')
  })

  it('按调用方上限截断，忽略无效上限', () => {
    const long = page('x'.repeat(40000), 'text/plain')
    expect(pageToText(long, 100)).toHaveLength(100)
    for (const bad of [undefined, -1, 1000000, '100']) expect(pageToText(long, bad)).toHaveLength(30000)
  })

  it('没有可读内容时返回空串', () => {
    expect(pageToText(page('<html><body><script>app()</script></body></html>'))).toBe('')
  })

  it('大量不闭合标签也能很快处理完', () => {
    const started = Date.now()
    for (const bad of ['<script', '<a ', '<!--', '<']) pageToText(page(bad.repeat(200_000)))
    expect(Date.now() - started).toBeLessThan(3000)
  })
})
