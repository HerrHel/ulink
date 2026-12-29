import { registerSW } from 'virtual:pwa-register'
import { flushSaveAppData } from '../stores/app.js'
import { whenDataReady } from './dataReady.js'
import { hasActiveEdit } from './chunkLoadRecovery.js'

// 首次访问尚未受 SW 控制，NetworkFirst 看不到这次导航。只补当前构建的公开入口，
// 不保存分享页、查询参数、重定向、用户渲染后的 DOM 或错误页面。
async function cacheEntry() {
  const path = location.pathname
  if (!['/', '/app', '/app.html', '/index.html'].includes(path)) return
  const cache = await caches.open('pages-cache')
  const response = await fetch(path, { credentials: 'omit', redirect: 'error', cache: 'no-cache' })
  if (response.status >= 500 || response.status === 408) throw Error('入口暂不可用')
  const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src^="/assets/app-"]')
  if (!entry || response.status !== 200 || !response.headers.get('content-type')?.includes('text/html')) return
  if (/private|no-store/i.test(response.headers.get('cache-control') || '')) return
  if ((await response.clone().text()).includes(new URL(entry.src).pathname)) await cache.put(path, response)
}

let controlled = !!navigator.serviceWorker.controller
let refreshing = false
async function refreshWhenSafe() {
  await whenDataReady()
  if (hasActiveEdit() || !navigator.onLine) {
    window.setTimeout(() => { void refreshWhenSafe().catch(() => {}) }, 1500)
    return
  }
  if (await flushSaveAppData() && !hasActiveEdit() && navigator.onLine) location.reload()
}

navigator.serviceWorker.addEventListener('controllerchange', () => {
  if (!controlled) {
    controlled = true
    return
  }
  if (refreshing) return
  refreshing = true
  void refreshWhenSafe().catch(() => { /* 保存失败时保留当前页面 */ })
})

// 首装时恰好断网，恢复后补一次公开入口。预缓存仍交给 Workbox，避免重复拉取全部分包。
if (!controlled) void navigator.serviceWorker.ready.then(() => {
  let busy = false
  let done = false
  let attempts = 0
  const retry = async () => {
    if (done || busy || !navigator.onLine || document.visibilityState !== 'visible') return
    busy = true
    try {
      await cacheEntry()
      done = true
    } catch {
      // 短暂断流只自动补一次，之后等下一次回到前台或联网。
      if (++attempts === 1) window.setTimeout(retry, 5000)
    } finally {
      busy = false
      if (done) {
        window.removeEventListener('online', retry)
        document.removeEventListener('visibilitychange', retry)
      }
    }
  }
  window.addEventListener('online', retry)
  document.addEventListener('visibilitychange', retry)
  void retry()
}).catch(() => {})
registerSW({
  immediate: true,
  // 禁止 workbox-window 的 activated 回调跳过上面的编辑及写盘检查。
  onNeedReload() {},
  onRegisteredSW(_url, registration) {
    if (!registration) return
    // 切回手机浏览器时 focus、visibilitychange、online 可能接连触发。
    let pending = false
    let next = 0
    const check = () => {
      if (pending || document.visibilityState !== 'visible' || !navigator.onLine || performance.now() < next) return
      pending = true
      void registration.update().then(() => {
        next = performance.now() + 60_000
      }, () => {
        next = performance.now() + 5000
      }).finally(() => { pending = false })
    }
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    window.addEventListener('online', check)
    setInterval(check, Number(import.meta.env.VITE_SW_UPDATE_INTERVAL) || 30 * 60 * 1000)
  },
})
