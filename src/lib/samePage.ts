import { isThreePartCipher } from '../crypto.js'

/** 只用于统计来源、不改变页面的参数；ref / from / source 可能有实际含义，不算 */
const TRACKING = /^(utm_.*|spm|fbclid|gclid|msclkid|yclid|igshid|mc_cid|mc_eid|vd_source)$/i
/** 页内定位（#top、文字高亮）；带 / ! = 的多半是单页应用的不同页面，保留 */
const PLAIN_ANCHOR = /^#(:~:.*|[^/!=]*)$/

/**
 * 「同一页」比对键：只抹掉协议、www、末尾斜杠、普通锚点和跟踪参数。
 * 路径（含大小写）、端口、其他参数、#/ 路由不同都是不同页面。无法比对（空、密文、解析失败）返回 ''。
 * 只用来提示或跳过新增，不能用来自动删除、合并已有书签（同步去重另有更严的口径，见 syncDedup.ts）。
 */
export function samePageKey(url: string | null | undefined): string {
  const raw = String(url ?? '').trim()
  if (!raw || isThreePartCipher(raw)) return ''
  let u: URL
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`)
  } catch {
    return ''
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return u.href
  const query = new URLSearchParams([...u.searchParams].filter(([k]) => !TRACKING.test(k))).toString()
  return u.host.replace(/^www\./, '') + u.pathname.replace(/\/+$/, '')
    + (query && `?${query}`) + (PLAIN_ANCHOR.test(u.hash) ? '' : u.hash)
}
