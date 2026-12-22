/**
 * cloudbase — CloudBase（腾讯云开发）客户端边界
 *
 * 设计要点：
 * 1. **SDK 懒加载**（2026-12-22）：SDK 约占首屏脚本三分之一，只在 `cloudbaseSdk.ts` 里引入，
 *    由本文件首次用到时动态加载。**首屏模块不要静态引用 `cloudbaseSdk.ts` 或 @cloudbase/***。
 *    `getCbDb()` 仍是同步的：SDK 未就绪时先记下链式调用，await 时再加载并原样执行。
 * 2. **未配置降级**：未提供 envId / publishable key 时返回 null client，形状与真实
 *    客户端一致（builder 可无限链式调用、await 得 `{data:null,error}`），调用方无需
 *    null 判断。
 * 3. **唯一后端**：2026-11-29（Supabase 退役 P3-f，docs/SUPABASE_RETIREMENT.md）起删除
 *    `VITE_BACKEND` 开关与 isCloudBaseBackend()，CloudBase 是唯一后端，不再有 Supabase 分支。
 *
 * CloudBase PG 与 Supabase 的关键差异（均对目标环境实测确认）：
 * - `auth.uid()` 返回 **text**（JWT `sub`），不是 uuid → owner 列一律 TEXT
 * - `app.rdb()` 是 postgrest 风格，但方法名与 supabase-js 不同：
 *   `.where()→.match()`、`.orderBy()→.order()`、`.offset()→.range()`
 * - 计数走 `select('*', { count: 'exact' })`，不是 `.count()`
 */
import { CB_SDK_LOAD_FAILED } from './cbCredentials.js'
import { loadOptionalChunk } from './chunkLoadRecovery.js'

const envId = import.meta.env.VITE_CLOUDBASE_ENV_ID as string | undefined
const publishableKey = import.meta.env.VITE_PUBLISHABLE_KEY as string | undefined

/** 是否已配置 CloudBase（envId + publishable key 均存在） */
export const isCloudBaseConfigured = Boolean(envId && publishableKey)

/**
 * HTTP 云函数完整 URL（供 fetch 直调——SSE 流式等场景不能走 invokeCbFunction）：`<base>/<name>`。
 * 未配置返回空串，调用方按「未配置」降级。
 * （Supabase 退役 P3-a：原 Supabase `<url>/functions/v1/<name>` 分支已删除。）
 */
export function edgeFnUrl(name: string): string {
  const base = getCbFnBase()
  return base ? `${base}/${name}` : ''
}

// ── 最小结构化类型：只声明本项目用到的表面，避免依赖 SDK 内部类型 ──

export interface RdbError {
  message: string
  code?: string
}

export interface RdbResult<T = unknown> {
  data: T | null
  error: RdbError | null
  count?: number | null
}

/** 查询构造器：链接式 + thenable */
export interface RdbBuilder<T = unknown> extends PromiseLike<RdbResult<T>> {
  select(columns?: string, opts?: { count?: 'exact'; head?: boolean }): RdbBuilder<T>
  insert(values: unknown): RdbBuilder<T>
  upsert(values: unknown, opts?: { onConflict?: string }): RdbBuilder<T>
  update(values: unknown, opts?: { count?: 'exact' }): RdbBuilder<T>
  delete(): RdbBuilder<T>
  eq(column: string, value: unknown): RdbBuilder<T>
  neq(column: string, value: unknown): RdbBuilder<T>
  gt(column: string, value: unknown): RdbBuilder<T>
  gte(column: string, value: unknown): RdbBuilder<T>
  lt(column: string, value: unknown): RdbBuilder<T>
  lte(column: string, value: unknown): RdbBuilder<T>
  like(column: string, pattern: string): RdbBuilder<T>
  ilike(column: string, pattern: string): RdbBuilder<T>
  in(column: string, values: unknown[]): RdbBuilder<T>
  is(column: string, value: unknown): RdbBuilder<T>
  not(column: string, operator: string, value: unknown): RdbBuilder<T>
  or(filter: string): RdbBuilder<T>
  match(conditions: Record<string, unknown>): RdbBuilder<T>
  order(column: string, opts?: { ascending?: boolean }): RdbBuilder<T>
  limit(count: number): RdbBuilder<T>
  range(from: number, to: number): RdbBuilder<T>
  single(): RdbBuilder<T>
  maybeSingle(): RdbBuilder<T>
}

/** PG 数据端口 */
export interface RdbClient {
  from<T = unknown>(table: string): RdbBuilder<T>
  rpc<T = unknown>(name: string, args?: Record<string, unknown>): RdbBuilder<T>
}

function createNullResult(): RdbResult<never> {
  return { data: null, error: { message: 'CloudBase 未配置' }, count: null }
}

/** 与 supabase.ts 同策略：Proxy 伪装任意链式调用，await 得统一空结果 */
function createNullBuilder(): RdbBuilder<never> {
  const builder: unknown = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: RdbResult<never>) => void) => resolve(createNullResult())
        }
        return () => builder
      },
    },
  )
  return builder as RdbBuilder<never>
}

const nullDb: RdbClient = {
  from: () => createNullBuilder(),
  rpc: () => createNullBuilder(),
}

interface CbApp {
  rdb?: () => RdbClient
  auth?: unknown
  storage?: { from?: (bucket: string) => unknown }
}

/** 单次加载内的重试间隔；断网时不重试，直接交给联网恢复后的下一次调用 */
const LOAD_RETRY_DELAYS_MS = [800, 2500]

let _app: CbApp | null = null
let _db: RdbClient | null = null
let _loading: Promise<CbApp> | null = null
let _readyCallbacks: Array<() => void> = []

type SdkModule = typeof import('./cloudbaseSdk.js')

let _importFailed = false

/**
 * 浏览器会记住加载失败的模块，同一地址再 import() 直接失败、不发请求，
 * 所以失败过之后要换一个带参数的地址。地址取自 Vite 预加载时插入的 <link>；
 * SDK 必须是单个分包（见 build/manualChunks.ts），否则它的静态依赖仍会命中失败记录。
 */
async function importSdkOnce(): Promise<SdkModule> {
  const href = _importFailed && typeof document !== 'undefined'
    ? document.querySelector<HTMLLinkElement>('link[href*="/assets/cloudbaseSdk-"]')?.href
    : ''
  try {
    return await loadOptionalChunk<SdkModule>(() => href
      ? import(/* @vite-ignore */ `${href.split('?')[0]}?retry=${Date.now()}`)
      : import('./cloudbaseSdk.js'))
  } catch (e) {
    _importFailed = true
    throw e
  }
}

async function importSdk(): Promise<SdkModule> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await importSdkOnce()
    } catch (e) {
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false
      if (offline || attempt >= LOAD_RETRY_DELAYS_MS.length) {
        console.warn('[cloudbase] SDK 加载失败', e)
        throw new Error('网络异常，云服务组件加载失败，请稍后重试')
      }
      await new Promise((r) => setTimeout(r, LOAD_RETRY_DELAYS_MS[attempt]))
    }
  }
}

/** 加载 SDK 并初始化（并发单飞）；失败时 reject 且不缓存，下次调用重新加载 */
function loadApp(): Promise<CbApp> {
  if (_app) return Promise.resolve(_app)
  if (!_loading) {
    _loading = importSdk()
      .then((sdk) => {
        _app = sdk.createCbApp(envId as string, publishableKey as string) as CbApp
        const callbacks = _readyCallbacks
        _readyCallbacks = []
        for (const cb of callbacks) {
          try { cb() } catch (e) { console.warn('[cloudbase] 就绪回调出错', e) }
        }
        return _app
      })
      .finally(() => { _loading = null })
  }
  return _loading
}

/** SDK 就绪后执行：已就绪则立即同步执行；加载失败的话保留到之后某次加载成功 */
export function onCbReady(cb: () => void): void {
  if (!isCloudBaseConfigured) return
  if (_app) cb()
  else _readyCallbacks.push(cb)
}

function realDb(app: CbApp): RdbClient {
  // SDK 的 rdb() 不在早期版本上存在（v3 才有）；缺失时降级为 null client 而非崩溃
  if (!_db) _db = typeof app.rdb === 'function' ? app.rdb() : nullDb
  return _db
}

/** SDK 未就绪时的查询构造器：记下链式调用，await 时加载 SDK 再按原顺序执行 */
function createDeferredBuilder<T>(start: (db: RdbClient) => RdbBuilder<T>): RdbBuilder<T> {
  const calls: Array<[string, unknown[]]> = []
  const run = async (): Promise<RdbResult<T>> => {
    let app: CbApp
    try {
      app = await loadApp()
    } catch {
      // 文案含 network error：同步熔断按「网络问题」归类，不会当成登录失效或服务端拒绝
      return { data: null, error: { message: 'network error: 云服务组件加载失败', code: CB_SDK_LOAD_FAILED }, count: null }
    }
    let q = start(realDb(app)) as unknown as Record<string, (...a: unknown[]) => unknown>
    for (const [name, args] of calls) q = q[name](...args) as typeof q
    return await (q as unknown as RdbBuilder<T>)
  }
  const builder: unknown = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined
      if (prop === 'then') {
        return (ok?: (v: RdbResult<T>) => unknown, fail?: (e: unknown) => unknown) => run().then(ok, fail)
      }
      return (...args: unknown[]) => {
        calls.push([prop, args])
        return builder
      }
    },
  })
  return builder as RdbBuilder<T>
}

const lazyDb: RdbClient = {
  from: <T>(table: string) =>
    _app ? realDb(_app).from<T>(table) : createDeferredBuilder<T>((db) => db.from<T>(table)),
  rpc: <T>(name: string, args?: Record<string, unknown>) =>
    _app ? realDb(_app).rpc<T>(name, args) : createDeferredBuilder<T>((db) => db.rpc<T>(name, args)),
}

/** 取 PG 数据客户端（可长期持有）；未配置时返回 null client（永不抛错） */
export function getCbDb(): RdbClient {
  return isCloudBaseConfigured ? lazyDb : nullDb
}

/** 取已就绪的 Auth；未配置或 SDK 尚未加载时返回 null（先 `await ensureCbReady()`） */
export function getCbAuth(): unknown {
  return _app?.auth ?? null
}

/**
 * 等 SDK 就绪；未配置直接返回，加载失败 reject。
 * 故意不返回 auth：SDK 的 auth 是会拦截任意属性的代理，作为 Promise 结果会被探测 `then` 而报警告。
 */
export async function ensureCbReady(): Promise<void> {
  if (isCloudBaseConfigured) await loadApp()
}

/** 加载 SDK 并取 Storage bucket 句柄；未配置返回 null，加载失败 reject */
export async function getCbStorage(bucket: string): Promise<unknown> {
  if (!isCloudBaseConfigured) return null
  const storage = (await loadApp()).storage
  return typeof storage?.from === 'function' ? storage.from(bucket) : null
}

/**
 * HTTP 云函数的访问基址（形如 https://<env>.service.tcloudbase.com）。
 * 未配置时返回空串，调用方应据此降级而不是发无效请求。
 */
export function getCbFnBase(): string {
  return ((import.meta.env.VITE_CLOUDBASE_FN_BASE as string | undefined) || '').replace(/\/+$/, '')
}

/**
 * 调 HTTP 云函数（POST JSON）。返回形状刻意对齐 supabase.functions.invoke
 * 的 `{ error }`，让上层超时/重试逻辑可以不分支直接复用。
 */
export async function invokeCbFunction(
  name: string,
  body: unknown,
  signal?: AbortSignal,
  options?: {
    token?: string | null
    /** 额外请求头（如匿名通行证 X-Ulink-Pass，见 lib/abuseGate.ts）；不会覆盖 content-type / Authorization */
    headers?: Record<string, string>
  },
): Promise<{ error: { message: string; code?: string } | null; data?: unknown }> {
  const base = getCbFnBase()
  if (!base) return { error: { message: 'CloudBase 函数未配置' } }
  let timeoutCtrl: AbortController | null = null
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null
  let reqSignal = signal
  if (!reqSignal) {
    timeoutCtrl = new AbortController()
    timeoutTimer = setTimeout(() => timeoutCtrl?.abort(), 15000)
    reqSignal = timeoutCtrl.signal
  }
  try {
    const res = await fetch(`${base}/${name}`, {
      method: 'POST',
      headers: {
        ...(options?.headers || {}),
        'content-type': 'application/json',
        ...(options?.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      body: JSON.stringify(body ?? {}),
      signal: reqSignal,
    })
    // 非 2xx 也要读 body：死链检测对「安全拒绝」返回 400 + {fetch_outcome:'ssrf_reject'}，
    // 客户端要靠 body 里的 evidence 判定，不能只拿到一个 http_400。
    let data: unknown = null
    try {
      data = await res.json()
    } catch {
      /* 非 JSON 响应不阻断 */
    }
    if (!res.ok) return { error: { message: `http_${res.status}`, code: String(res.status) }, data }
    return { error: null, data }
  } catch (e) {
    return { error: { message: e instanceof Error ? e.message : 'network_error' } }
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer)
  }
}

/** 测试专用：清空惰性单例，便于在用例间切换配置 */
export function __resetCloudBaseForTest(): void {
  _app = null
  _db = null
  _loading = null
  _readyCallbacks = []
}
