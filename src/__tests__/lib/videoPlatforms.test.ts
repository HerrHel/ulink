/**
 * videoPlatforms.test.ts — 视频平台域名单一真源的域名判定
 *
 * 真源：src/config/videoPlatforms.json
 */
import { describe, it, expect } from 'vitest'
import {
  VIDEO_PLATFORM_HOSTS,
  VIDEO_SHORT_LINK_HOSTS,
  VIDEO_RESOLVER_SHORT_LINK_HOSTS,
  VIDEO_BROWSER_FIRST_HOSTS,
  isVideoPlatformUrl,
  isVideoShortLink,
  containsVideoPlatformUrl,
  hostOf,
} from '../../lib/ai/videoPlatforms.js'
import platformConfig from '../../config/videoPlatforms.json'

const HOST_RE = /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/

describe('videoPlatforms — JSON 结构与单一真源', () => {
  it('四个域名清单均非空、全小写且无协议/路径污染', () => {
    for (const list of [VIDEO_PLATFORM_HOSTS, VIDEO_SHORT_LINK_HOSTS, VIDEO_RESOLVER_SHORT_LINK_HOSTS, VIDEO_BROWSER_FIRST_HOSTS]) {
      expect(Array.isArray(list)).toBe(true)
      expect(list.length).toBeGreaterThan(0)
      for (const host of list) {
        expect(host).toBe(host.toLowerCase())
        expect(host).toMatch(HOST_RE)
        expect(host).not.toContain('/')
        expect(host).not.toContain(':')
      }
    }
  })

  it('短链域与浏览器优先域都是从平台主域可覆盖的（子域或同域）', () => {
    const coveredByPlatform = (host: string): boolean =>
      VIDEO_PLATFORM_HOSTS.some((h) => host === h || host.endsWith('.' + h))
    for (const host of VIDEO_SHORT_LINK_HOSTS) expect(coveredByPlatform(host)).toBe(true)
    for (const host of VIDEO_BROWSER_FIRST_HOSTS) expect(coveredByPlatform(host)).toBe(true)
  })

  it('导出的常量与 JSON 真源逐项一致', () => {
    expect([...VIDEO_PLATFORM_HOSTS]).toEqual(platformConfig.videoHosts)
    expect([...VIDEO_SHORT_LINK_HOSTS]).toEqual(platformConfig.videoShortLinkHosts)
    expect([...VIDEO_RESOLVER_SHORT_LINK_HOSTS]).toEqual(platformConfig.resolverShortLinkHosts)
    expect([...VIDEO_BROWSER_FIRST_HOSTS]).toEqual(platformConfig.browserFirstHosts)
  })
})

describe('videoPlatforms — 域名判定', () => {
  it('hostOf：去 www 前缀并小写；非法 URL 返回空串', () => {
    expect(hostOf('https://WWW.Bilibili.com/video/BV1')).toBe('bilibili.com')
    expect(hostOf('https://v.douyin.com/abc/')).toBe('v.douyin.com')
    expect(hostOf('not-a-url')).toBe('')
  })

  it('isVideoPlatformUrl：主站/子域/短链全部命中，普通站点与近名仿冒不误判', () => {
    expect(isVideoPlatformUrl('https://www.bilibili.com/video/BV1xx411c7mD')).toBe(true)
    expect(isVideoPlatformUrl('https://m.bilibili.com/video/BV1')).toBe(true)
    expect(isVideoPlatformUrl('https://b23.tv/fuBzhYU')).toBe(true)
    expect(isVideoPlatformUrl('https://v.douyin.com/EMhJLA__J9g/')).toBe(true)
    expect(isVideoPlatformUrl('https://www.tiktok.com/@user/video/7123456789')).toBe(true)
    expect(isVideoPlatformUrl('https://vm.tiktok.com/ZMabcdef/')).toBe(true)
    expect(isVideoPlatformUrl('https://www.xiaohongshu.com/explore/64f123')).toBe(true)
    expect(isVideoPlatformUrl('https://xhslink.com/a1b2c3')).toBe(true)
    expect(isVideoPlatformUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(true)
    expect(isVideoPlatformUrl('https://youtu.be/dQw4w9WgXcQ')).toBe(true)
    // 仿冒域 / 站点外链 / 非 URL
    expect(isVideoPlatformUrl('https://evil-b23.tv.example.com/x')).toBe(false)
    expect(isVideoPlatformUrl('https://bilibili.com.evil.example/x')).toBe(false)
    expect(isVideoPlatformUrl('https://example.com/page')).toBe(false)
    expect(isVideoPlatformUrl('not-a-url')).toBe(false)
    expect(isVideoPlatformUrl('')).toBe(false)
  })

  it('isVideoShortLink：只命中分享短链域，主站与仿冒不命中', () => {
    expect(isVideoShortLink('https://b23.tv/fuBzhYU')).toBe(true)
    expect(isVideoShortLink('https://v.douyin.com/abc/')).toBe(true)
    expect(isVideoShortLink('https://vm.tiktok.com/ZMabcdef/')).toBe(true)
    expect(isVideoShortLink('https://www.bilibili.com/video/BV1')).toBe(false)
    expect(isVideoShortLink('https://evil-b23.tv.example.com/x')).toBe(false)
    expect(isVideoShortLink('not-a-url')).toBe(false)
  })

  it('containsVideoPlatformUrl：从自由文本抽链接（含裸域名）判定，无链接句子不误判', () => {
    expect(containsVideoPlatformUrl('https://www.bilibili.com/video/BV1xx411c7mD')).toBe(true)
    expect(containsVideoPlatformUrl('【10月最新教程】 https://b23.tv/fuBzhYU总结视频内出现的网站')).toBe(true)
    expect(containsVideoPlatformUrl('看这个 v.douyin.com/iRNBho6/ 挺好')).toBe(true)
    expect(containsVideoPlatformUrl('B站短链 b23.tv/fuBzhYU 帮我看看')).toBe(true)
    expect(containsVideoPlatformUrl('https://example.com/page')).toBe(false)
    expect(containsVideoPlatformUrl('bilibili上有哪些学编程的视频')).toBe(false)
    expect(containsVideoPlatformUrl('帮我找一些做原型设计的工具')).toBe(false)
    expect(containsVideoPlatformUrl('')).toBe(false)
  })
})
