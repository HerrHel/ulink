/**
 * e2e/helpers/stubExternalImages.ts — 把页面发往外部的图片请求就地桩掉
 *
 * 为什么需要：首页（/ 与 /app）首屏会渲染欢迎数据 / 新存书签的卡片，卡片图标走第三方
 * 图标源（FAVICON_PROVIDER_URL = api.xinac.net），另有 https://ulink.ren/share-cover.png 等
 * 外链图片。这些 <img> 在 window load 之前就插入文档，load 事件要等它们全部结束；
 * 而 page.goto 默认等的正是 load。外部图源延迟完全不受控（本机实测单个图标 15s+，
 * CI runner 在境外更慢），于是 goto 偶发超 30s —— 2026-12-01 landing.spec
 * 「扩展保存参数在 / 上由应用直接处理」在 prod e2e 连续两次因此 flaky 判红。
 *
 * 做法：非本机（localhost / 127.0.0.1）的 image 类请求一律就地回一个 1×1 透明 PNG，
 * 其余请求 fallback 给后注册的路由或网络，不影响各 spec 自己的 mock。
 * 用例不断言外部图标内容，桩掉后 load 只取决于本地产物，也做到零真实出站图片请求。
 */
import type { Page } from '@playwright/test'

// 1×1 透明 PNG
const TRANSPARENT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

export async function stubExternalImages(page: Page): Promise<void> {
  await page.route(
    (url) => (url.protocol === 'http:' || url.protocol === 'https:') && !LOCAL_HOSTS.has(url.hostname),
    async (route) => {
      if (route.request().resourceType() === 'image') {
        await route.fulfill({ status: 200, contentType: 'image/png', body: TRANSPARENT_PNG })
        return
      }
      await route.fallback()
    },
  )
}
