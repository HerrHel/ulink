// jsdom 无 IndexedDB，Dexie 打开库即抛 MissingAPIError，产生大量未处理拒绝噪音。
// fake-indexeddb/auto 注入内存版 indexedDB（须先于任何 Dexie 使用加载），
// 让直接走真实 storage.js 的测试拿到可持久的假库，不再报错。
import 'fake-indexeddb/auto'
import { setActivePinia, createPinia, getActivePinia } from 'pinia'
import { vi, beforeEach, afterEach, afterAll } from 'vitest'
import { __resetSyncCircuit } from '../composables/domain/syncCircuit.js'

// 导入前有预览弹窗：单测默认直接确认（测预览本身的用例自行 vi.unmock）
vi.mock('../stores/importPreview.js', () => ({
  previewRequest: { value: null },
  secretRequest: { value: null },
  askImportSecret: vi.fn(async () => 'cancel'),
  askImportPreview: vi.fn(async (req: { describe: (m: string) => { signature: string } }) =>
    ({ folderMode: 'folders', restore: [], signature: req.describe('folders').signature })),
}))

const localStorageMock = (() => {
  let store: Record<string, string> = {}
  return {
    getItem: vi.fn((key: string) => store[key] || null),
    setItem: vi.fn((key: string, value: string) => { store[key] = value.toString() }),
    removeItem: vi.fn((key: string) => { delete store[key] }),
    clear: vi.fn(() => { store = {} }),
    get length() { return Object.keys(store).length },
    key: vi.fn((index: number) => Object.keys(store)[index] || null),
  }
})()

Object.defineProperty(window, 'localStorage', { value: localStorageMock })

// 双语：测试环境锁定 zh-CN（产品为中文优先；jsdom 默认 navigator.language=en-US，会让
// i18n 默认走 en-US，导致大量断言 zh 字串的用例失败）。必须在 i18n 模块首次导入前
// 把 lv_locale 写进 localStorage；i18n.detect() 启动时即读到 zh-CN。
localStorageMock.setItem('lv_locale', 'zh-CN')

beforeEach(async () => {
  setActivePinia(createPinia())
  // 熔断器是模块级单例（非 Pinia），必须随每个用例复位，防失败场景跨用例污染门控
  __resetSyncCircuit()
  localStorageMock.clear()
  // 账号分仓的「本实例归属」是模块级缓存：localStorage 每例清空后必须一起复位，
  // 否则上一例登录过的账号会让本例的写入围栏 / 同步总闸误判为「已换号」。
  // 必须动态 import：静态导入会经 dataOwner → storage.ts 抢先加载真实 Dexie，
  // 让 storage-branches 等用 vi.mock('dexie') 的测试文件拿不到假 Dexie。
  ;(await import('../lib/dataOwner.js')).__resetDataOwnerForTest()
  // clear() 不会重置 i18n 模块已缓存的 locale ref（模块级常量），但保险起见重新钉一下，
  // 防止某些测试调 setLocale('en-US') 后下一个测试默认跑到了 en。
  localStorageMock.setItem('lv_locale', 'zh-CN')
  vi.clearAllMocks()
})

// 上一例留下的防抖保存（300ms）若跨到下一例才触发，旧 store 的 action 会把「当前 Pinia」切回旧实例，
// 下一例在 await 之后再取 store 就拿到旧数据（慢机器上偶发红）。用例结束即取消。
// 直接从 Pinia 注册表取，不 import data store（理由同上：不能抢先加载真实 Dexie）。
afterEach(() => {
  const stores = (getActivePinia() as unknown as { _s?: Map<string, { _saveTimer?: ReturnType<typeof setTimeout> | null }> } | undefined)?._s
  const data = stores?.get('data')
  if (!data?._saveTimer) return
  clearTimeout(data._saveTimer)
  data._saveTimer = null
})

// 同步的历史快照等旁路写入不等待结果，且要先懒加载云开发 SDK，失败日志可能在整个文件跑完后才输出，
// 撞上 vitest 清理 worker 就会「用例全绿却 exit 1」（Closing rpc while "onUserConsoleLog" was pending）。
// 本钩子最先注册、最后执行：文件结束后的日志不再输出；未处理异常不受影响，照常判红。
afterAll(() => {
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) console[m] = () => {}
})

export { localStorageMock }

// ── 单测禁止真实外呼（2026-11-30 CI unit (2) 偶发 exit 1 的根因）──
// 未 mock 的代码路径（如 syncPush 里 fire-and-forget 的 _saveHistory、my_entitlement、
// CloudBase SDK 启动时探测 metadata.tencentyun.com）会拿假 envId 真去请求腾讯云网关。
// 响应何时回来取决于 CI 到腾讯云的网络延迟；若落在测试文件跑完之后，回调里的
// console.warn 会在 vitest 清理 worker RPC 时仍挂着 → 「EnvironmentTeardownError:
// Closing rpc while "onUserConsoleLog" was pending」被计为未处理错误，用例全绿却 exit 1。
// 这里把非回环地址的 fetch 一律立即按「网络不可达」拒绝：失败路径在当前用例的
// 微任务内收尾，不再有跨越文件边界的真实 I/O。回环地址放行（share-ssr 等用例自起本地服务）。
// 需要网络行为的用例照旧 vi.stubGlobal('fetch', …) 覆盖；unstubAllGlobals 后恢复为本闸门。
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const _realFetch = globalThis.fetch
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  let host = ''
  try { host = new URL(raw).hostname } catch { /* 相对地址等：交给原生 fetch 按原样报错 */ }
  if (host && !LOOPBACK_HOSTS.has(host)) {
    return Promise.reject(new TypeError(`fetch failed: 单测禁止真实外呼（${host}），请 mock 该请求`))
  }
  return _realFetch(input, init)
}) as typeof fetch

// 英文包改为按需动态加载（首屏瘦身）：测试里大量同步 setLocale('en-US') 后立即断言 t()，
// 这里预载一次，保持「切语言即生效」的同步语义。
// ⚠️ 必须动态 import 且放在上面钉 lv_locale=zh-CN 之后：静态 import 会被提升到文件顶部，
// 让 i18n.detect() 先于钉语言执行——CI（Linux + UTC + jsdom en-US）会因此判成英文，
// 而本机中国时区仍判中文，本地全绿、CI 大面积红（2026-11-17 231bd2b4 踩过）。
const { loadLocale } = await import('../i18n/index.js')
await loadLocale('en-US')
