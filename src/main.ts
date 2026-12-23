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
import { installChunkLoadRecovery } from './lib/chunkLoadRecovery.js'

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
    if ('serviceWorker' in navigator) void import('./lib/appWorker.js').catch(() => {})
  }
}
