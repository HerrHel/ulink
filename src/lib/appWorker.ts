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

if (!controlled) void navigator.serviceWorker.ready.then(cacheEntry).catch(() => { /* 后续在线导航仍走 NetworkFirst */ })
registerSW({
  immediate: true,
  // 禁止 workbox-window 的 activated 回调跳过上面的编辑及写盘检查。
  onNeedReload() {},
  onRegisteredSW(_url, registration) {
    if (!registration) return
    const check = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) void registration.update().catch(() => {})
    }
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    window.addEventListener('online', check)
    setInterval(check, Number(import.meta.env.VITE_SW_UPDATE_INTERVAL) || 30 * 60 * 1000)
  },
})
