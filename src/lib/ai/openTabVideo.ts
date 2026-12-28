/**
 * openTabVideo — 侧边栏里，用扩展推来的当前标签页信息兜底读视频页
 *
 * B站等平台会拦截云服务器，服务端读不到；但用户自己打开的视频页上标题和网页简介是现成的。
 * 扩展打开侧边栏时本来就把它们推给主站（stores/extPanel），这里只在链接指向同一个视频时取用。
 */
import { useExtPanelStore } from '../../stores/extPanel.js'
import { samePageKey } from '../samePage.js'

export interface OpenTabVideo {
  url: string
  title: string
  description: string
}

/** 同一个视频的比对键：B站看 BV/av 号与分 P，YouTube 看视频 ID；其他站点按「同一页」比对 */
export function videoKey(url: string): string {
  try {
    const u = new URL(url)
    const host = u.hostname.toLowerCase()
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
      const id = u.pathname.match(/\/video\/(BV[0-9A-Za-z]+|av\d+)/i)?.[1]
      if (id) return `bilibili:${id}:${u.searchParams.get('p') || '1'}`
    }
    if (host === 'youtu.be') return `youtube:${u.pathname.slice(1)}`
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      const id = u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|live)\/([\w-]+)/)?.[1]
      if (id) return `youtube:${id}`
    }
  } catch {
    return ''
  }
  return samePageKey(url)
}

/** 是否在扩展侧边栏里 */
export function inExtPanel(): boolean {
  return useExtPanelStore().active
}

/** 当前标签页正是这个视频时返回它的标题与简介，否则 null */
export function openTabVideo(targetUrl: string): OpenTabVideo | null {
  const { active, tab } = useExtPanelStore()
  if (!active || !tab?.title) return null
  const key = videoKey(targetUrl)
  if (!key || videoKey(tab.url) !== key) return null
  // B站网页简介末尾拼着一串推荐视频的标题，和本视频无关
  const description = tab.description.replace(/[,，]\s*相关视频[:：].*$/s, '')
  return { url: tab.url, title: tab.title, description }
}
