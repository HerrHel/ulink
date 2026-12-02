/**
 * QUAL-03 / RE-10 / RE-11：死链判定与软删排除
 *
 * 本轮重构后：Edge 回 evidence API（fetch_outcome + http_status），客户端独占属性
 * 写入并用 LinkVerdict 枚举决策（drop confidence）。mock 返回用 fetch_outcome。
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { CAT_UNCATEGORIZED } from '../../config/constants.js'

const invokeMock = vi.hoisted(() => vi.fn())

// #20 双形态：CloudBase 形态下 SUT 走 invokeCbFunction（返回同构的 { data, error }），
// 这里让它也指向同一个 invokeMock —— 两种后端都命中同一份桩，判定用例在两边同样成立。
vi.mock('../../lib/cloudbase.js', async (importOriginal) => {
  const mod = await importOriginal<Record<string, any>>()
  return { ...mod, invokeCbFunction: invokeMock }
})

// 死链检测只对登录用户开放：默认按已登录跑（令牌可在用例里置空验证未登录分支）
const tokenState = vi.hoisted(() => ({ value: 'test-token' as string | null }))
vi.mock('../../lib/authDriver.js', async (importOriginal) => {
  const mod = await importOriginal<Record<string, unknown>>()
  return { ...mod, getApiToken: async () => tokenState.value }
})

vi.mock('../../stores/app.js', () => ({
  saveAppData: vi.fn(),
  debouncedSaveAppData: vi.fn(),
}))

import { useDeadLinkChecker, setDetectionPerspective } from '../../composables/domain/useDeadLinkChecker.js'
import { useDataStore } from '../../stores/data.js'

function seedBm(ds: ReturnType<typeof useDataStore>, partial: Record<string, unknown> = {}) {
  const bm = {
    id: 'bm-1',
    title: 't',
    url: 'https://example.com',
    username: '',
    password: '',
    notes: '',
    icon: '',
    categoryId: CAT_UNCATEGORIZED,
    parentId: null,
    order: 0,
    useCount: 0,
    attributes: {},
    isExpanded: false,
    createdAt: 1,
    updatedAt: 2,
    ...partial,
  }
  ds.addBookmark(bm as any)
  return bm.id as string
}

/**
 * 假 Image：jsdom 不加载图片，favicon 正面证据用它模拟。
 * imageMode = 'error'（默认，加载失败）/ 'load'（加载成功）/ 'hang'（永不回调，验证超时）
 */
const imageState = vi.hoisted(() => ({ mode: 'error' as 'error' | 'load' | 'hang', srcs: [] as string[] }))
class FakeImage {
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  referrerPolicy = ''
  naturalWidth = 16
  width = 16
  private _src = ''
  get src() {
    return this._src
  }
  set src(v: string) {
    this._src = v
    if (!v) return
    imageState.srcs.push(v)
    if (imageState.mode === 'hang') return
    setTimeout(() => (imageState.mode === 'load' ? this.onload?.() : this.onerror?.()), 0)
  }
}

/** Edge evidence mock 构造器（可附带服务端海外复核） */
function edge(fo: string, http_status = 0, overseas?: Record<string, unknown>) {
  return { data: { fetch_outcome: fo, http_status, ...(overseas ? { overseas } : {}) }, error: null }
}

const fetchSpy = vi.fn(async () => new Response(null, { status: 200 }))

beforeEach(() => {
  setActivePinia(createPinia())
  tokenState.value = 'test-token'
  invokeMock.mockReset()
  imageState.mode = 'error'
  imageState.srcs = []
  vi.stubGlobal('Image', FakeImage)
  // 浏览器不再直连任何书签 URL：一旦有 fetch 就是回归（下面的用例会断言 fetchSpy 未被调用）
  fetchSpy.mockClear()
  vi.stubGlobal('fetch', fetchSpy)
  useDeadLinkChecker()._resetDeadLinkCache()
  // 视角固定为境内，避免测试机时区（CI 为 UTC）影响结论；境外视角在专门的用例里切换
  setDetectionPerspective('cn')
})

afterEach(() => {
  setDetectionPerspective(null)
  vi.unstubAllGlobals()
})

describe('checkUrl 集成（2026-12-01 P3：服务端证据 + favicon + 检测视角）', () => {
  it('非 http → verdict=dead，不调云函数', async () => {
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('ftp://x')
    expect(r.verdict).toBe('dead')
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('上海 200 → alive；不加载 favicon、不发任何 fetch', async () => {
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://ok.example')
    expect(r.verdict).toBe('alive')
    expect(r.persist).toBe(true)
    expect(imageState.srcs).toHaveLength(0)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('上海 404 → dead（不等 favicon）', async () => {
    invokeMock.mockResolvedValue(edge('ok', 404))
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://gone.example/page')
    expect(r.verdict).toBe('dead')
    expect(r.status).toBe(404)
    expect(imageState.srcs).toHaveLength(0)
  })

  it('上海连不上 + favicon 加载成功 → alive；favicon 地址取站点根、不带路径', async () => {
    invokeMock.mockResolvedValue(edge('connect_error'))
    imageState.mode = 'load'
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://site.example/deep/path?q=1')
    expect(r.verdict).toBe('alive')
    expect(imageState.srcs).toEqual(['https://site.example/favicon.ico'])
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('上海连不上 + 海外 200：境内视角 gfw，境外视角 alive', async () => {
    invokeMock.mockResolvedValue(edge('connect_error', 0, { outcome: 'alive', status: 200 }))
    const { checkUrl } = useDeadLinkChecker()
    expect((await checkUrl('https://x.example')).verdict).toBe('gfw')
    setDetectionPerspective('global')
    expect((await checkUrl('https://x.example')).verdict).toBe('alive')
  })

  it('境外视角 + 上海连不上 + 海外不可用 + favicon 失败 → inconclusive(no_overseas)，不落标', async () => {
    setDetectionPerspective('global')
    invokeMock.mockResolvedValue(edge('connect_error', 0, { outcome: 'unavailable', status: 0 }))
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://x.example')
    expect(r.verdict).toBe('inconclusive')
    expect(r.reason).toBe('no_overseas')
  })

  it('境内视角 + 上海连不上 + 无海外结论 → dead(connect_err)', async () => {
    invokeMock.mockResolvedValue(edge('connect_error'))
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://x.example')
    expect(r.verdict).toBe('dead')
    expect(r.reason).toBe('connect_err')
  })

  it('favicon 永不回调时按超时处理（不卡住检测）', async () => {
    vi.useFakeTimers()
    try {
      invokeMock.mockResolvedValue(edge('timeout'))
      imageState.mode = 'hang'
      const { checkUrl } = useDeadLinkChecker()
      const p = checkUrl('https://slow.example')
      await vi.advanceTimersByTimeAsync(5000)
      const r = await p
      expect(r.verdict).toBe('inconclusive')
      expect(r.reason).toBe('timeout')
    } finally {
      vi.useRealTimers()
    }
  })

  it('ssrf_reject / redirect_denied → inconclusive(ssrf)', async () => {
    const { checkUrl } = useDeadLinkChecker()
    invokeMock.mockResolvedValue(edge('ssrf_reject'))
    expect((await checkUrl('https://ssrf.example')).reason).toBe('ssrf')
    invokeMock.mockResolvedValue(edge('redirect_denied'))
    expect((await checkUrl('https://redir.example')).reason).toBe('ssrf')
  })

  it('check-link 网络失败 → offline；429 重试后仍 429 / 503 → service_busy', async () => {
    const { checkUrl } = useDeadLinkChecker()
    invokeMock.mockResolvedValue({ error: { message: 'Failed to fetch' } })
    expect((await checkUrl('https://a.example')).reason).toBe('offline')
    invokeMock.mockResolvedValue({ error: { message: 'http_503', code: '503' }, data: null })
    expect((await checkUrl('https://b.example')).reason).toBe('service_busy')
  })

  it('本机离线：不调云函数，直接 inconclusive(offline)', async () => {
    const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    try {
      const { checkUrl } = useDeadLinkChecker()
      const r = await checkUrl('https://x.example')
      expect(r.reason).toBe('offline')
      expect(invokeMock).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('检测视角：默认按时区 + 语言推断；手动设置持久化，传 null 恢复自动', () => {
    setDetectionPerspective('global')
    expect(localStorage.getItem('lv_deadLinkPerspective')).toBe('global')
    const dl = useDeadLinkChecker()
    expect(dl.detectionPerspective.value).toBe('global')
    expect(dl.perspectiveIsManual.value).toBe(true)
    setDetectionPerspective(null)
    expect(localStorage.getItem('lv_deadLinkPerspective')).toBeNull()
    expect(dl.perspectiveIsManual.value).toBe(false)
  })
})

describe('checkAll / isDead（RE-11 + attributes）', () => {
  it('checkAll 跳过软删与 dead-link-ignored', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'alive', url: 'https://a.com' })
    seedBm(ds, { id: 'soft', url: 'https://b.com', deletedAt: Date.now() })
    seedBm(ds, { id: 'ignored', url: 'https://c.com', attributes: { 'dead-link-ignored': true } })

    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkAll, progress } = useDeadLinkChecker()
    await checkAll(10, 0)

    expect(progress.value.total).toBe(1)
    // 双形态取参：Supabase 是 invoke('check-link', { body: { url } })，
    // CloudBase 是 invokeCbFunction('check-link', { url }, ...) —— payload 直接在第 2 参。
    const urls = invokeMock.mock.calls.map((c: unknown[]) => {
      const arg = c[1] as { body?: { url?: string }; url?: string } | undefined
      return arg?.body?.url ?? arg?.url
    })
    expect(urls.every((u: string | undefined) => u === 'https://a.com' || u === undefined || !u)).toBe(true)
    expect(invokeMock.mock.calls.length).toBeGreaterThanOrEqual(1)
  })

  it('checkOne dead → 写 dead-link attribute；isDead=true', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'bm-dead', url: 'https://dead.example' })
    invokeMock.mockResolvedValue(edge('ok', 404))

    const { checkOne, isDead, isBlocked } = useDeadLinkChecker()
    await checkOne('bm-dead')

    expect(ds.bookmarkMap['bm-dead']?.attributes?.['dead-link']).toBe(true)
    expect(isDead('bm-dead')).toBe(true)
    expect(isBlocked('bm-dead')).toBe(false)
  })

  it('checkOne gfw → 写 gfw-blocked（境内视角：上海连不上 + 海外 200）', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'bm-gfw', url: 'https://gfw.example' })
    invokeMock.mockResolvedValue(edge('connect_error', 0, { outcome: 'alive', status: 200 }))

    const { checkOne, isBlocked, isDead } = useDeadLinkChecker()
    await checkOne('bm-gfw')

    expect(ds.bookmarkMap['bm-gfw']?.attributes?.['gfw-blocked']).toBe(true)
    expect(isBlocked('bm-gfw')).toBe(true)
    expect(isDead('bm-gfw')).toBe(false)
  })

  it('checkOne inconclusive → 不落标也不抹旧标', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'bm-inc', url: 'https://inc.example', attributes: { 'dead-link': true } })
    // 境内视角 + 上海超时 → inconclusive(timeout)
    invokeMock.mockResolvedValue(edge('timeout'))

    const { checkOne, isUnconfirmed } = useDeadLinkChecker()
    await checkOne('bm-inc')

    expect(isUnconfirmed('bm-inc')).toBe(true)
    // 旧 dead-link 标保留（inconclusive 不抹）
    expect(ds.bookmarkMap['bm-inc']?.attributes?.['dead-link']).toBe(true)
  })

  it('deadCount 不计软删书签', async () => {
    const ds = useDataStore()
    seedBm(ds, {
      id: 'gone',
      url: 'https://x.com',
      deletedAt: Date.now(),
      attributes: { 'dead-link': true },
    })
    const { deadCount } = useDeadLinkChecker()
    expect(deadCount.value).toBe(0)
  })

  it('checkAll 多 batch + 同 origin 分组：progress.done 收敛到 total，不漏成员', async () => {
    const ds = useDataStore()
    // 3 个不同 origin，其中一个 origin 带 2 个 more others → 代表数 3，总书签 5
    seedBm(ds, { id: 'rep-a', url: 'https://a.com/1' })
    seedBm(ds, { id: 'a-other-1', url: 'https://a.com/2' })
    seedBm(ds, { id: 'a-other-2', url: 'https://a.com/3' })
    seedBm(ds, { id: 'rep-b', url: 'https://b.com/1' })
    seedBm(ds, { id: 'rep-c', url: 'https://c.com/1' })

    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkAll, progress } = useDeadLinkChecker()
    // batchSize=1 强制 3 个代表分 3 个 batch，触发累计 others 路径
    await checkAll(1, 0)

    expect(progress.value.total).toBe(5)
    expect(progress.value.done).toBe(5)
  })
})

describe('内网书签不参与检测（2026-11-30 P-1）', () => {
  it('checkUrl：内网地址直接 inconclusive(intranet)，不调云函数也不发直连', async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 200 }))
    vi.stubGlobal('fetch', fetchSpy)
    const { checkUrl } = useDeadLinkChecker()
    for (const u of ['http://192.168.1.1', 'http://nas.local:5000/', '10.0.0.8:8080', 'http://localhost:3000']) {
      const r = await checkUrl(u)
      expect(r.verdict).toBe('inconclusive')
      expect(r.reason).toBe('intranet')
      expect(r.persist).toBe(false)
    }
    expect(invokeMock).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('checkAll：内网书签不计入总数，且清掉旧逻辑误落的死链/被墙标', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'pub', url: 'https://a.com' })
    seedBm(ds, { id: 'router', url: 'http://192.168.1.1', attributes: { 'dead-link': true } })
    seedBm(ds, { id: 'nas', url: 'http://nas.local', attributes: { 'gfw-blocked': true, keep: true } })

    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkAll, progress } = useDeadLinkChecker()
    await checkAll(10, 0)

    expect(progress.value.total).toBe(1)
    expect(ds.bookmarkMap['router']?.attributes?.['dead-link']).toBeUndefined()
    expect(ds.bookmarkMap['nas']?.attributes?.['gfw-blocked']).toBeUndefined()
    expect(ds.bookmarkMap['nas']?.attributes?.keep).toBe(true)
  })

  it('checkOne：内网书签抹掉旧死链标', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'router', url: 'http://192.168.1.1', attributes: { 'dead-link': true } })
    const { checkOne, isDead } = useDeadLinkChecker()
    const r = await checkOne('router')
    expect(r?.reason).toBe('intranet')
    expect(ds.bookmarkMap['router']?.attributes?.['dead-link']).toBeUndefined()
    expect(isDead('router')).toBe(false)
    expect(invokeMock).not.toHaveBeenCalled()
  })
})

describe('死链检测只对登录用户开放（2026-12-01）', () => {
  it('未登录：checkUrl 不调云函数', async () => {
    tokenState.value = null
    const { checkUrl } = useDeadLinkChecker()
    await checkUrl('https://anon.example')
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('未登录：checkAll 直接返回，不检测也不改进度', async () => {
    tokenState.value = null
    const ds = useDataStore()
    seedBm(ds, { id: 'x', url: 'https://a.com' })
    const { checkAll, progress, checking } = useDeadLinkChecker()
    // progress 是模块级单例，前面的用例会留下值：断言本次调用没有改动它
    const before = { ...progress.value }
    await checkAll(10, 0)
    expect(invokeMock).not.toHaveBeenCalled()
    expect(progress.value).toEqual(before)
    expect(checking.value).toBe(false)
  })

  it('已登录：带 Authorization 令牌调用', async () => {
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkUrl } = useDeadLinkChecker()
    await checkUrl('https://login.example')
    expect(invokeMock.mock.calls[0][3]).toEqual({ token: 'test-token' })
  })
})
