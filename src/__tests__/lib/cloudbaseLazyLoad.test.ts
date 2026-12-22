/**
 * 云开发 SDK 懒加载（2026-12-22）：加载失败不能被当成「未登录」，恢复后要能接回登录态。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { CB_SDK_LOAD_FAILED } from '../../lib/cbCredentials.js'

const sdk = vi.hoisted(() => ({ fail: true, loads: 0, app: {} as Record<string, unknown> }))

// 在加载入口处模拟分包拿不到，不碰真实 SDK
vi.mock('../../lib/chunkLoadRecovery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/chunkLoadRecovery.js')>()),
  loadOptionalChunk: async () => {
    sdk.loads++
    if (sdk.fail) throw new TypeError('Failed to fetch dynamically imported module')
    return { createCbApp: () => sdk.app }
  },
}))

async function setup() {
  vi.resetModules()
  const cb = await import('../../lib/cloudbase.js')
  const { createCloudBaseAuthDriver } = await import('../../lib/authDriver.js')
  return { cb, driver: createCloudBaseAuthDriver() }
}

const settle = async <T>(p: Promise<T>): Promise<T> => {
  await vi.advanceTimersByTimeAsync(5000)
  return p
}

describe('云开发 SDK 懒加载', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    sdk.fail = true
    sdk.loads = 0
    sdk.app = {}
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('加载失败会重试，最终返回可识别的错误而不是「无会话」', async () => {
    const { driver } = await setup()
    const r = await settle(driver.getSession())
    expect(sdk.loads).toBe(3)
    expect(r.session).toBeNull()
    expect(r.error?.code).toBe(CB_SDK_LOAD_FAILED)
  })

  it('断网时不空等重试', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const { driver } = await setup()
    await driver.getSession()
    expect(sdk.loads).toBe(1)
  })

  it('数据查询在加载失败时归类为网络问题，不会误判登录失效', async () => {
    const { cb } = await setup()
    const { classifySyncError } = await import('../../composables/domain/syncCircuit.js')
    const r = await settle(Promise.resolve(cb.getCbDb().from('bookmarks').select('*').eq('id', '1')))
    expect(r.data).toBeNull()
    expect(classifySyncError(r.error!.message)).toBe('network')
  })

  it('先失败后成功：登录变化订阅在 SDK 就绪时补上，且只订阅一次', async () => {
    const onAuthStateChange = vi.fn()
    const session = { access_token: 'at', user: { id: 'u1' } }
    sdk.app = { auth: { onAuthStateChange, getSession: async () => ({ data: { session }, error: null }) } }
    const { driver } = await setup()
    await settle(driver.getSession())
    const seen = vi.fn()
    driver.onAuthStateChange(seen)
    expect(onAuthStateChange).not.toHaveBeenCalled()

    sdk.fail = false
    const r = await driver.getSession()
    expect(r.session?.user.id).toBe('u1')
    expect(onAuthStateChange).toHaveBeenCalledTimes(1)
    onAuthStateChange.mock.calls[0][0]('SIGNED_OUT', null)
    expect(seen).toHaveBeenCalledWith(null)
  })

  it('SDK 没加载到时退出登录要报错，不能假装已清掉云端凭证', async () => {
    const { driver } = await setup()
    const r = await settle(driver.signOut())
    expect(r.error).toBeTruthy()
  })

  it('并发调用只加载一次，持有的数据端口就绪后直连真实客户端', async () => {
    sdk.fail = false
    const real = { from: vi.fn(() => Promise.resolve({ data: 1, error: null })), rpc: vi.fn(() => Promise.resolve({ data: 2, error: null })) }
    sdk.app = { rdb: () => real }
    const { cb } = await setup()
    const db = cb.getCbDb()
    const [a, b] = await Promise.all([db.from('t'), db.rpc('f', { x: 1 })])
    expect([a.data, b.data]).toEqual([1, 2])
    expect(sdk.loads).toBe(1)
    expect(real.rpc).toHaveBeenCalledWith('f', { x: 1 })
    expect(db.from('t')).toBe(real.from.mock.results[1].value)
  })
})

describe('登录状态：SDK 加载失败后的恢复', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('标记登录态未知、不去刷新凭证，定时重试后接回会话', async () => {
    vi.resetModules()
    const { createPinia, setActivePinia } = await import('pinia')
    setActivePinia(createPinia())
    const { __setAuthDriverForTest } = await import('../../lib/authDriver.js')
    const { useAuthStore } = await import('../../stores/auth.js')
    const { registerAuthRecoverListeners, SDK_RETRY_MS } = await import('../../composables/useAppLifecycle.js')
    let ok = false
    const driver = {
      getSession: vi.fn(async () => ok
        ? { session: { access_token: 'a', user: { id: 'u1', user_metadata: {} } }, error: null }
        : { session: null, error: { message: 'x', code: CB_SDK_LOAD_FAILED } }),
      refreshSession: vi.fn(),
      onAuthStateChange: vi.fn(),
    }
    __setAuthDriverForTest(driver as never)
    const auth = useAuthStore()
    await auth.init()
    expect(auth.sdkUnavailable).toBe(true)
    expect(auth.loading).toBe(false)
    expect(driver.refreshSession).not.toHaveBeenCalled()

    const bootstrap = vi.fn(async () => {})
    const off = registerAuthRecoverListeners({
      auth, ui: { shareMode: null }, bootstrapSignedInSession: bootstrap, subscribeRealtime: vi.fn(),
    })
    await vi.advanceTimersByTimeAsync(SDK_RETRY_MS + 10) // 第一次重试仍失败 → 继续排下一次
    expect(auth.isLoggedIn).toBe(false)
    ok = true
    await vi.advanceTimersByTimeAsync(SDK_RETRY_MS + 10)
    expect(auth.isLoggedIn).toBe(true)
    expect(bootstrap).toHaveBeenCalledTimes(1)
    const n = driver.getSession.mock.calls.length
    await vi.advanceTimersByTimeAsync(SDK_RETRY_MS * 3) // 恢复后不再轮询
    expect(driver.getSession.mock.calls.length).toBe(n)
    off()
    __setAuthDriverForTest(null)
  })
})
