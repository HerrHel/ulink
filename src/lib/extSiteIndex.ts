/**
 * extSiteIndex.ts — 扩展工具栏「存过这个网站」提示用的网站索引（扩展 2.1.1）
 *
 * 侧边栏里的与链把已收藏书签的主机名做成哈希推给扩展，扩展存在本地；打开网页时扩展把当前主机
 * （及上级域名）按同样规则哈希后查表，命中就在工具栏图标上显示「•」。
 * 只传哈希不传网址：扩展本地存储里看不出用户收藏了哪些网站。
 * 规则须与扩展 panel-bridge.js 的 siteIndexInput / background.js 的 siteHash 一致：
 * SHA-256('ulink-site:' + 主机名) 取前 8 字节，16 位小写十六进制。
 */
import { siteHost } from './siteRecall.js'

/** 最多推这么多个网站（与扩展 SITE_INDEX_MAX 一致） */
export const SITE_INDEX_MAX = 20000

export function siteIndexInput(host: string): string {
  return 'ulink-site:' + host
}

export async function siteIndexHash(host: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(siteIndexInput(host)))
  return Array.from(new Uint8Array(buf).slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** 已收藏书签的主机名（去重、去 www.，跳过已删除与非 http(s)） */
export function savedSiteHosts(bookmarks: ReadonlyArray<{ url: string; deletedAt?: number | null }>): string[] {
  const hosts = new Set<string>()
  for (const b of bookmarks) {
    if (b.deletedAt || hosts.size >= SITE_INDEX_MAX) continue
    const h = siteHost(b.url)
    if (h) hosts.add(h)
  }
  return [...hosts]
}

export async function buildSiteIndex(bookmarks: ReadonlyArray<{ url: string; deletedAt?: number | null }>): Promise<string[]> {
  const hosts = savedSiteHosts(bookmarks)
  return Promise.all(hosts.map(siteIndexHash))
}
