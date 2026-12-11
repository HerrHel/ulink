/**
 * extension/panel-bridge.js 2.1.1：从浏览器书签导入 + 划词保存 / 已收藏网站提示
 * 锁死：书签树展开规则、网站索引校验、两端哈希输入一致、与主站协议互通。
 */
import { describe, it, expect } from 'vitest'
import { webcrypto } from 'node:crypto'
import {
  APP_ORIGIN,
  BOOKMARK_IMPORT_MAX,
  flattenBookmarkTree,
  parseAppMessage,
  parseSiteIndex,
  siteIndexInput,
  siteLookupHosts,
  toAppMessage,
} from '../../../extension/panel-bridge.js'
import { buildOutboundMessage, parseInboundMessage, BROWSER_BOOKMARK_MAX } from '../../lib/extPanel'
import { siteIndexHash, siteIndexInput as appSiteIndexInput, SITE_INDEX_MAX } from '../../lib/extSiteIndex'
import { SITE_INDEX_MAX as EXT_SITE_INDEX_MAX } from '../../../extension/panel-bridge.js'

/** Chrome / Edge 的书签树形状：总根 → 书签栏 / 其他书签 / 移动设备书签 → 用户文件夹 */
const TREE = [{
  id: '0', title: '',
  children: [
    {
      id: '1', title: '书签栏',
      children: [
        { id: '10', title: '首页', url: 'https://a.com/', dateAdded: 1700000000000 },
        {
          id: '11', title: '工作',
          children: [
            { id: '110', title: 'GitHub', url: 'https://github.com/' },
            { id: '111', title: '深层', children: [{ id: '1110', title: 'Docs', url: 'https://docs.x.com/a' }] },
            { id: '112', title: '小书签', url: 'javascript:alert(1)' },
          ],
        },
      ],
    },
    { id: '2', title: '其他书签', children: [{ id: '20', title: '', url: 'http://b.org/x' }] },
    { id: '3', title: '移动设备书签', children: [] },
  ],
}]

describe('flattenBookmarkTree', () => {
  it('第一层文件夹作为 folder；更深的层级归到第一层；根容器下为空；跳过非 http(s)', () => {
    const r = flattenBookmarkTree(TREE)
    expect(r.total).toBe(4)
    expect(r.items).toEqual([
      { title: '首页', url: 'https://a.com/', folder: '', addedAt: 1700000000000 },
      { title: 'GitHub', url: 'https://github.com/', folder: '工作', addedAt: 0 },
      { title: 'Docs', url: 'https://docs.x.com/a', folder: '工作', addedAt: 0 },
      { title: '', url: 'http://b.org/x', folder: '', addedAt: 0 },
    ])
  })

  it('超过上限时截断，total 仍是真实条数；畸形输入不抛错', () => {
    const r = flattenBookmarkTree(TREE, 2)
    expect(r.items).toHaveLength(2)
    expect(r.total).toBe(4)
    expect(flattenBookmarkTree(null)).toEqual({ items: [], total: 0 })
    expect(flattenBookmarkTree([{ children: 'x' }])).toEqual({ items: [], total: 0 })
    expect(BOOKMARK_IMPORT_MAX).toBe(BROWSER_BOOKMARK_MAX)
  })
})

describe('网站索引', () => {
  it('parseSiteIndex：只收 16 位小写十六进制、去重；非数组为 null', () => {
    expect(parseSiteIndex(['0123456789abcdef', '0123456789abcdef', 'ABCDEF0123456789', 'x', 3])).toEqual(['0123456789abcdef'])
    expect(parseSiteIndex('nope')).toBeNull()
    expect(EXT_SITE_INDEX_MAX).toBe(SITE_INDEX_MAX)
  })

  it('siteLookupHosts：本身和各级上级域名（至少两段）', () => {
    expect(siteLookupHosts('a.docs.github.com')).toEqual(['a.docs.github.com', 'docs.github.com', 'github.com'])
    expect(siteLookupHosts('localhost')).toEqual([])
    expect(siteLookupHosts('')).toEqual([])
  })

  it('两端哈希输入一致，主站算出的哈希能被扩展的校验接受', async () => {
    expect(siteIndexInput('github.com')).toBe(appSiteIndexInput('github.com'))
    const h = await siteIndexHash('github.com')
    expect(parseSiteIndex([h])).toEqual([h])
    // 与 background.js 的算法（SHA-256 取前 8 字节）一致
    const buf = await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(siteIndexInput('github.com')))
    expect(Buffer.from(buf).subarray(0, 8).toString('hex')).toBe(h)
  })
})

describe('2.1.1 与主站协议互通', () => {
  it('主站发出的 bookmarks-request / assist-* / site-index，扩展能识别', () => {
    for (const type of ['bookmarks-request', 'assist-enable', 'assist-disable', 'assist-unhide'] as const) {
      expect(parseAppMessage(APP_ORIGIN, buildOutboundMessage({ type }), APP_ORIGIN)).toEqual({ type })
    }
    const hashes = ['0123456789abcdef']
    expect(parseAppMessage(APP_ORIGIN, buildOutboundMessage({ type: 'site-index', hashes }), APP_ORIGIN)).toEqual({ type: 'site-index', hashes })
    expect(parseAppMessage(APP_ORIGIN, { ...buildOutboundMessage({ type: 'site-index', hashes }), hashes: 'x' }, APP_ORIGIN)).toBeNull()
    expect(parseAppMessage('https://evil.example', buildOutboundMessage({ type: 'bookmarks-request' }), APP_ORIGIN)).toBeNull()
  })

  it('扩展发出的 browser-bookmarks / assist，主站能解析', () => {
    const r = flattenBookmarkTree(TREE)
    expect(parseInboundMessage(toAppMessage('browser-bookmarks', { ok: true, items: r.items, total: r.total })))
      .toEqual({ type: 'browser-bookmarks', ok: true, items: r.items, total: 4 })
    expect(parseInboundMessage(toAppMessage('browser-bookmarks', { ok: false, reason: 'denied' })))
      .toEqual({ type: 'browser-bookmarks', ok: false, reason: 'denied' })
    expect(parseInboundMessage(toAppMessage('browser-bookmarks', { ok: false, reason: '???' })))
      .toEqual({ type: 'browser-bookmarks', ok: false, reason: 'error' })
    expect(parseInboundMessage(toAppMessage('assist', { on: true, source: 'dialog' }))).toEqual({ type: 'assist', on: true, source: 'dialog' })
    expect(parseInboundMessage(toAppMessage('assist', { on: 'yes', source: 'dialog' }))).toBeNull()
  })

  it('主站逐条校验浏览器书签：丢掉非 http(s)、截断标题', () => {
    const msg = parseInboundMessage(toAppMessage('browser-bookmarks', {
      ok: true,
      total: 1,
      items: [
        { title: 'x'.repeat(500), url: 'https://ok.com', folder: 'f', addedAt: -5 },
        { title: 'bad', url: 'javascript:alert(1)', folder: '', addedAt: 0 },
        null,
      ],
    }))
    expect(msg).toMatchObject({ type: 'browser-bookmarks', ok: true, total: 1 })
    const items = (msg as { items: Array<{ title: string; url: string; addedAt: number }> }).items
    expect(items).toHaveLength(1)
    expect(items[0].title).toHaveLength(300)
    expect(items[0].url).toBe('https://ok.com/')
    expect(items[0].addedAt).toBe(0)
  })
})
