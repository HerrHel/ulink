/**
 * chunkLoadRecovery — 「旧 HTML 指向已清理的构建产物」导致白屏时的自愈。
 *
 * 场景：导航请求走 NetworkFirst，离线/弱网时回退到缓存里的旧 HTML；那份 HTML 引用的
 * `assets/app-<旧hash>.js` 已被新构建清理（部署只保留当前版本 + `--safe` 备份），
 * 于是脚本 404 → 页面白屏，用户只能手动清缓存。
 *
 * 处理：监听资源加载失败（capture 阶段，资源错误不冒泡）与 Vite 的
 * `vite:preloadError`；确认是本站 `/assets/` 产物后，只清对应的资源并整页刷新一次。
 * 60 秒内只自愈一次，避免「资源真的缺失 → 无限刷新」把页面刷成死循环。
 *
 * 依赖注入是为了能在单测里跑：不碰真实 location / caches / sessionStorage。
 */

const GUARD_KEY = 'ulink_chunk_recovery_at'
const GUARD_MS = 60_000
/** 只认本站构建产物：/assets/<name>-<hash>.js|css */
const ASSET_RE = /\/assets\/[^/]+\.(?:js|css)(?:$|\?)/

/** 可选分包的产物名：<link modulepreload> 的失败事件可能晚于 import() 落定，只靠计数拦不住 */
const OPTIONAL_ASSET_RE = /\/assets\/(?:cloudbaseSdk|syncTraffic)-[^/]+\.js(?:$|\?)/

let _optionalLoads = 0

/** 是否正在加载「失败也不该整页刷新」的分包 */
export function isOptionalChunkLoading(): boolean {
  return _optionalLoads > 0
}

/**
 * 加载可选分包：失败时只 reject 给调用方，不触发整页刷新自愈。
 * 用于启动后在后台加载的云开发 SDK——弱网下载失败时用户可能正在编辑，
 * 刷新会丢内容，而书签本身不依赖它（调用方自行重试）。
 */
export async function loadOptionalChunk<T>(load: () => Promise<T>): Promise<T> {
  _optionalLoads++
  try {
    const mod = await load()
    // vite:preloadError 被 preventDefault 时，import() 会以 undefined 兑现而不是抛错
    if (!mod) throw new Error('Failed to fetch dynamically imported module')
    return mod
  } finally {
    _optionalLoads--
  }
}

/**
 * 浏览器会记住加载失败的模块，同一地址再 import() 直接失败、不发请求，所以失败过之后要换一个带参数的地址。
 * 原地址取自 Vite 预加载时插入的 <link>；没有其他依赖的分包不会插 <link>，改从上次的报错信息里取（Chromium、Firefox 会带上）。
 * 都没有时返回空串，由调用方按原地址再试。
 */
export function retryChunkUrl(name: string, lastError?: unknown): string {
  if (typeof document === 'undefined') return ''
  const href = document.querySelector<HTMLLinkElement>(`link[href*="/assets/${name}-"]`)?.href
    || (String((lastError as Error | null)?.message ?? '').match(/https?:\/\/[^\s"']+\.js/g) ?? [])
      .find((u) => u.startsWith(`${location.origin}/`) && u.includes(`/assets/${name}-`))
  return href ? `${href.split('?')[0]}?retry=${Date.now()}` : ''
}

export interface ChunkRecoveryDeps {
  /** 事件挂载目标（默认全局 window；测试可注入假对象，null 表示无宿主） */
  window?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null
  now?: () => number
  reload?: () => void
  /** 只清已定位到的失效分包，未知地址保留缓存。 */
  clearCaches?: (url?: string) => Promise<void>
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
  /** 诊断输出（默认 console.warn） */
  warn?: (message: string) => void
  /** 同源判定（默认按 location.origin）；测试可注入 */
  sameOrigin?: (url: string) => boolean
}

let _reloadHolds = 0

/** 有没有刷新就会丢的后台工作（AI 正在处理附件 / 上传 / 生成 / 执行操作） */
export function isReloadHeld(): boolean {
  return _reloadHolds > 0
}

/** 在 run 结束（成功、失败、中止都算）之前，推迟新版本刷新与自愈刷新 */
export async function holdReload<T>(run: () => Promise<T>): Promise<T> {
  _reloadHolds++
  try {
    return await run()
  } finally {
    _reloadHolds--
  }
}

export function hasActiveEdit(): boolean {
  if (typeof document === 'undefined') return false
  // 已挂上、还没发出的 AI 附件只在内存里，刷新就没了
  if (document.querySelector('.modal-mask.open') || document.querySelector('.chat-attached-chip,.ai-attach-pill')) return true
  const el = document.activeElement as HTMLElement | null
  if (el?.isContentEditable || el?.matches('input:not([type]),input[type=text],input[type=url],input[type=email],input[type=password],input[type=search],textarea')) return true
  return Array.from(document.querySelectorAll<HTMLTextAreaElement>('.chat-textarea,.ai-minimal-textarea')).some(t => t.value.length > 0)
}

/** 默认同源判定：只认本站产物，第三方 CDN 恰好带 /assets/ 段也不能触发自愈 */
function defaultSameOrigin(url: string): boolean {
  try {
    if (typeof location === 'undefined') return false
    return new URL(url, location.href).origin === location.origin
  } catch { return false }
}

/** 预缓存键可能带 Workbox revision，只匹配同源、同路径的失败文件。 */
async function clearWorkboxAsset(url?: string): Promise<void> {
  if (!url || !defaultSameOrigin(url) || typeof caches === 'undefined') return
  const asset = new URL(url, location.href)
  if (!/^\/assets\/[^/]+\.(js|css)$/.test(asset.pathname)) return
  const names = await caches.keys()
  await Promise.all(names.filter(n => n.startsWith('workbox-precache-')).map(async name => {
    const cache = await caches.open(name)
    await cache.delete(asset.href, { ignoreSearch: true })
  }))
}

function safeSessionStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}

/**
 * 安装自愈监听，返回卸载函数。
 * @returns 取消监听的 disposer（便于测试与热重载清理）
 */
export function installChunkLoadRecovery(deps: ChunkRecoveryDeps = {}): () => void {
  const host = deps.window === undefined
    ? (typeof window === 'undefined' ? null : window)
    : deps.window
  if (!host) return () => {}

  const now = deps.now ?? (() => Date.now())
  const storage = deps.storage === undefined ? safeSessionStorage() : deps.storage
  const warn = deps.warn ?? ((m: string) => console.warn(m))
  const clearCaches = deps.clearCaches ?? clearWorkboxAsset
  const sameOrigin = deps.sameOrigin ?? defaultSameOrigin
  const reload = deps.reload ?? (() => { if (typeof window !== 'undefined') window.location.reload() })

  let recovering = false

  let waiting: ReturnType<typeof setTimeout> | undefined

  function recover(reason: string, url?: string): void {
    // AI 处理期间先记下，结束后再走一遍下面的检查；直接放弃的话，坏掉的分包要等下次出错才会自愈
    if (isReloadHeld()) {
      waiting ??= setTimeout(() => { waiting = undefined; recover(reason, url) }, 1500)
      return
    }
    // 离线时无法重新下载静态资源，不能把仍可用的离线应用一起清掉。
    if ((typeof navigator !== 'undefined' && navigator.onLine === false) || hasActiveEdit()) return
    if (recovering) return
    recovering = true
    // 60s 内只救一次：资源真缺失时反复刷新会把页面锁死在刷新循环里
    const last = Number(storage?.getItem(GUARD_KEY) || 0)
    if (Number.isFinite(last) && now() - last < GUARD_MS) {
      warn(`[chunkRecovery] 已在 ${GUARD_MS / 1000}s 内自愈过，跳过（${reason}）`)
      recovering = false
      return
    }
    try {
      storage?.setItem(GUARD_KEY, String(now()))
    } catch { /* 隐私模式写不进去也不影响自愈 */ }
    warn(`[chunkRecovery] 检测到旧构建产物加载失败，清理缓存后刷新：${reason}`)
    void clearCaches(url)
      .catch(() => { /* 清缓存失败仍尝试刷新 */ })
      .then(() => {
        if (!hasActiveEdit() && !isReloadHeld() && navigator.onLine !== false) reload()
        // 真实场景这里页面已经卸载；只有「刷新被浏览器拦住 / 单测」时才会继续往下走，
        // 此时放开重入标记，交给上面的 60s 时间窗兜底防循环。
        recovering = false
      })
  }

  // 资源加载失败（SCRIPT/LINK）不冒泡，必须 capture
  const onError = (event: Event): void => {
    const target = event.target as (HTMLElement & { src?: string; href?: string }) | null
    const tag = target?.tagName
    if (tag !== 'SCRIPT' && tag !== 'LINK') return
    const url = String(target?.src || target?.href || '')
    if (OPTIONAL_ASSET_RE.test(url)) return
    // 必须先判同源：第三方 CDN 的 `.../assets/x.js` 加载失败不该清空本站离线缓存
    if (!ASSET_RE.test(url) || !sameOrigin(url)) return
    recover(`${tag} ${url}`, url)
  }

  // Vite 动态 import 预加载失败专用事件：occurrence 时 chunk 已经拿不到
  const onPreloadError = (event: Event): void => {
    if (isOptionalChunkLoading()) return
    const payload = (event as Event & { payload?: { message?: string } }).payload
    const url = payload?.message?.match(/https?:\/\/[^\s"'<>]+/i)?.[0]
    if (url && (!ASSET_RE.test(url) || OPTIONAL_ASSET_RE.test(url) || !sameOrigin(url))) return
    event.preventDefault?.()
    recover('vite:preloadError', url)
  }

  host.addEventListener('error', onError as EventListener, true)
  host.addEventListener('vite:preloadError', onPreloadError as EventListener)

  return () => {
    clearTimeout(waiting)
    host.removeEventListener('error', onError as EventListener, true)
    host.removeEventListener('vite:preloadError', onPreloadError as EventListener)
  }
}
