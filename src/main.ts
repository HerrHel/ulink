import './lib/polyfills.js' // 必须最先导入：给旧浏览器补方法
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import './styles/main.css'
import App from './App.vue'
import { vueErrorHandler, unhandledRejectionHandler } from './lib/errorReporter.js'
import { installCspTelemetry } from './lib/cspTelemetry.js'
import { t, tN, ensureLocaleReady } from './i18n/index.js'
import { dismissBootShellWhenReady, removeBootShell } from './lib/bootShell.js'
import { loadWebFonts } from './lib/webFonts.js'
import { installChunkLoadRecovery, isOptionalChunkLoading } from './lib/chunkLoadRecovery.js'

// #50：旧缓存 HTML 指向已清理的 hashed asset 时，脚本 404 会白屏。
// 在最早时机挂上自愈监听：清 Workspace 缓存 + 整页刷新一次（60s 内只救一次）。
installChunkLoadRecovery()
// 主脚本已跑起来：app.html 里的首屏自救脚本交班给上面的监听
;(window as Window & { __lvBooted?: () => void }).__lvBooted?.()
loadWebFonts()

const pinia = createPinia()
const app = createApp(App)
app.use(pinia)
app.config.globalProperties.$t = t
app.config.globalProperties.$tN = tN

// Debug: catch rendering errors & prevent total white-screen
app.config.errorHandler = (err, instance, info) => {
  vueErrorHandler(err, instance, info)
  removeBootShell() // 出错也要撤骨架，别把错误提示盖在下面
  // 尝试渲染到根节点，避免完全白屏
  const root = document.getElementById('app')
  if (root && !root.querySelector('.lv-panel, .error-boundary-fallback')) {
    // SEC-06：用 textContent 构建，禁止把 err.message 拼进 innerHTML（防错误路径 HTML 注入）
    root.textContent = ''
    const wrap = document.createElement('div')
    wrap.style.cssText = 'padding:40px;text-align:center;font-family:sans-serif'
    const h2 = document.createElement('h2')
    h2.textContent = t('errors.crashTitle')
    const p = document.createElement('p')
    p.style.color = '#888'
    p.textContent = err instanceof Error ? err.message : t('errors.unknown')
    const btn = document.createElement('button')
    btn.id = 'lv-reload-btn'
    btn.type = 'button'
    btn.style.cssText = 'margin-top:16px;padding:8px 24px'
    btn.textContent = t('common.retry')
    btn.addEventListener('click', () => location.reload())
    wrap.append(h2, p, btn)
    root.appendChild(wrap)
  }
}

// 全局未捕获 Promise 错误
if (typeof window !== 'undefined') {
  window.addEventListener('unhandledrejection', unhandledRejectionHandler)
  // CSP 违规遥测：connect-src 已收窄为白名单，漏掉的主机经错误上报暴露（不带路径，见 cspTelemetry.ts）
  installCspTelemetry()
}

// Mount Vue app：先等当前语言字典就绪（英文包按需加载；中文用户立即 resolve），加载失败也照常挂载（按中文回退）
void ensureLocaleReady().finally(() => {
  app.mount('#app')
  dismissBootShellWhenReady()
})

// D3-001：PWA autoUpdate 仅 SW skipWaiting 不够——客户端必须 register 并在新 SW 激活后整页刷新，
// 否则旧标签懒加载异步 chunk 会 404（hash 已变）。
// Vite 专门提供 vite:preloadError 监听器应对动态 import 报错
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (event) => {
    if (isOptionalChunkLoading()) return // 后台加载的可选分包：由调用方重试，不刷新页面
    // preventDefault 阻止 Vite 默认抛错；同时用一次性的会话级守卫防「chunk 持续 404 →
    // reload → 再 404」的白屏刷新死循环。
    event.preventDefault()
    try {
      const key = 'lv_preload_reloaded_at'
      const last = Number(sessionStorage.getItem(key) || 0)
      if (last && Date.now() - last < 60000) {
        console.error('Vite preload error persists, skip reload to avoid loop:', event)
        return
      }
      sessionStorage.setItem(key, String(Date.now()))
    } catch { /* 隐私模式无 sessionStorage：仍执行一次刷新 */ }
    console.warn('Vite preload error, reloading...', event)
    window.location.reload()
  })
}

if (import.meta.env.PROD) {
  // 解决遗留问题：老用户缓存在 herrhel.github.io 下的旧 SW 会因资源被重定向到新域名而引发更新失败死循环
  if (window.location.hostname === 'herrhel.github.io') {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistrations().then(regs => {
        for (const reg of regs) reg.unregister()
        window.location.href = 'https://ulink.ren' + window.location.pathname + window.location.search + window.location.hash
      })
    }
  } else {
    import('virtual:pwa-register').then(({ registerSW }) => {
    registerSW({
      immediate: true,
      onNeedRefresh() { /* autoUpdate 自动处理 skipWaiting */ },
      onOfflineReady() { /* no-op */ },
      onRegisteredSW(_swUrl, registration) {
        if (!registration) return

        // 视口激活、窗口获焦或网络恢复时主动检查新版本，避免停留在旧缓存
        const checkUpdate = () => {
          if (document.visibilityState === 'visible' && navigator.onLine) {
            registration.update().catch(() => {})
          }
        }
        window.addEventListener('focus', checkUpdate)
        document.addEventListener('visibilitychange', checkUpdate)
        window.addEventListener('online', checkUpdate)

        // 定期轮询检查新版本——浏览器默认最长 24h 才检查一次 SW 更新，
        // 这里改为 30 分钟主动调 update() 触发更新检测。
        //
        // 必须 catch：离线/休眠唤醒/弱网时 fetch sw.js 会失败，update() 返回 rejected
        // promise。漏 catch 就会变成 unhandledrejection，被 errorReporter 记为线上错误——
        // 线上 22 条「Failed to update a ServiceWorker」全是这条轮询的噪音（不是用户可见
        // 故障），把真错误淹没了。与上面 checkUpdate 的口径保持一致。
        const POLL_MS = Number(import.meta.env.VITE_SW_UPDATE_INTERVAL) || 30 * 60 * 1000
        setInterval(() => { registration.update().catch(() => {}) }, POLL_MS)
      },
    })

    // 新 SW 激活接管后强制整页刷新，确保所有 chunk 同代（hash 一致）。
    // 但首装激活（clients.claim）同样会触发 controllerchange——首装不存在旧 chunk
    // 不同代问题，强刷反而打断用户当前操作（曾把 e2e 打出 flaky）。
    // 故仅当「页面已受旧 SW 控制」被替换时才刷，首装跳过。
    let refreshing = false
    const hadController = !!navigator.serviceWorker.controller
    // 2026-11-14 审计 #50：SW 换代的无条件 reload 会丢掉用户正在编辑的输入。
    // 有活跃输入控件时延迟刷新（每秒检查一次，最多等 30s），既不打断编辑，
    // 也保证最终所有 chunk 同代。
    function hasUnsavedInput(): boolean {
      const el = document.activeElement as HTMLElement | null
      if (!el) return false
      if (el.tagName === 'TEXTAREA' || el.isContentEditable) {
        return Boolean((el as HTMLTextAreaElement).value || el.textContent?.trim())
      }
      if (el.tagName === 'INPUT') {
        const input = el as HTMLInputElement
        return ['text', 'search', 'password', 'email', 'url'].includes(input.type) && Boolean(input.value)
      }
      return false
    }
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (refreshing || !hadController) return
      refreshing = true
      if (!hasUnsavedInput()) {
        window.location.reload()
        return
      }
      const startedAt = Date.now()
      const timer = window.setInterval(() => {
        if (!hasUnsavedInput() || Date.now() - startedAt > 30_000) {
          window.clearInterval(timer)
          window.location.reload()
        }
      }, 1000)
    })
  }).catch(() => { /* virtual:pwa-register 在非 PWA 构建中可能不可用 */ })
  }
}
