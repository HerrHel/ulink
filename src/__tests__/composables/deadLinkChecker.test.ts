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

vi.mock('../../stores/app.js', () => ({
  saveAppData: vi.fn(),
  debouncedSaveAppData: vi.fn(),
}))

import { useDeadLinkChecker } from '../../composables/domain/useDeadLinkChecker.js'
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

/** 基线探针成功、目标书签 no-cors 失败（模拟 GFW / 本机不可达） */
function stubProbeOkTargetFail() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    // 只让「境内」探针成功：gstatic 本身是被墙的境外端点，同时被用作地区判定探针，
    // 让它可达会被判成「墙外」，与本桩「模拟墙内」的意图矛盾。
    if (/baidu/.test(String(url))) return new Response(null, { status: 200 })
    throw new Error('network fail')
  }))
}

/** 基线探针全部失败（模拟本机离线） */
function stubAllProbesFail() {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
}

/** Edge evidence mock 构造器 */
function edge(fo: string, http_status = 0) {
  return { data: { fetch_outcome: fo, http_status }, error: null }
}

beforeEach(() => {
  setActivePinia(createPinia())
  invokeMock.mockReset()
  // 基线：探针快返回；书签 no-cors 默认可达
  // Response status 须在 200–599，status:0 会 RangeError 导致 checkDirect 恒 false
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })))
  // 清跨用例共享的模块级缓存（baseline 30s 缓存会在用例间污染离线判定）
  useDeadLinkChecker()._resetDeadLinkCache()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('checkUrl 决策矩阵（RE-10，verdict 枚举）', () => {
  it('非 http → verdict=dead', async () => {
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('ftp://x')
    expect(r.verdict).toBe('dead')
    expect(r.alive).toBe(false)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('Edge ok+alive(200) + 直连可达 → alive', async () => {
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://ok.example')
    expect(r.verdict).toBe('alive')
    expect(r.blocked).toBe(false)
    expect(r.alive).toBe(true)
    expect(r.persist).toBe(true)
  })

  it('Edge ok+alive(200) + 直连失败 → gfw', async () => {
    invokeMock.mockResolvedValue(edge('ok', 200))
    stubProbeOkTargetFail()
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://blocked.example')
    expect(r.verdict).toBe('gfw')
    expect(r.alive).toBe(false)
    expect(r.blocked).toBe(true)
    expect(r.persist).toBe(true)
  })

  it('Edge ok+dead(404) + 直连失败 → dead', async () => {
    invokeMock.mockResolvedValue(edge('ok', 404))
    stubProbeOkTargetFail()
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://gone.example')
    expect(r.verdict).toBe('dead')
    expect(r.status).toBe(404)
    expect(r.blocked).toBe(false)
    expect(r.persist).toBe(true)
  })

  it('Edge ok+dead(404) + 直连可达 → inconclusive(head_mismatch)，不落标', async () => {
    invokeMock.mockResolvedValue(edge('ok', 404))
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://head-false-positive.example')
    expect(r.verdict).toBe('inconclusive')
    expect(r.persist).toBe(false)
    expect(r.reason).toBe('head_mismatch')
  })

  it('Edge ssrf_reject → inconclusive（Edge 拒不等于用户端墙/死）', async () => {
    invokeMock.mockResolvedValue(edge('ssrf_reject', 0))
    stubProbeOkTargetFail()
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://ssrf.example')
    expect(r.verdict).toBe('inconclusive')
    expect(r.persist).toBe(false)
    expect(r.reason).toBe('ssrf')
  })

  it('Edge redirect_denied → inconclusive(reason=ssrf)', async () => {
    invokeMock.mockResolvedValue(edge('redirect_denied', 0))
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://redir.example')
    expect(r.verdict).toBe('inconclusive')
    expect(r.reason).toBe('ssrf')
  })

  it('Edge ok+unknown(0) + 直连可达 → alive(弱, edge_unknown)', async () => {
    invokeMock.mockResolvedValue(edge('ok', 0))
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://opaque.example')
    expect(r.verdict).toBe('alive')
    expect(r.reason).toBe('edge_unknown')
  })

  it('Edge connect_error + 直连失败 → dead', async () => {
    invokeMock.mockResolvedValue(edge('connect_error', 0))
    stubProbeOkTargetFail()
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://connfail.example')
    expect(r.verdict).toBe('dead')
    expect(r.reason).toBe('connect_err')
  })

  it('Edge timeout → inconclusive（不再因超时标 dead/gfw）', async () => {
    invokeMock.mockResolvedValue(edge('timeout', 0))
    stubProbeOkTargetFail()
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://slow.example')
    expect(r.verdict).toBe('inconclusive')
    expect(r.reason).toBe('timeout')
    expect(r.persist).toBe(false)
  })

  it('Edge 调用失败 + 直连可达 → alive(no_edge)', async () => {
    invokeMock.mockResolvedValue({ data: null, error: new Error('edge down') })
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://directonly.example')
    expect(r.verdict).toBe('alive')
    expect(r.reason).toBe('no_edge')
  })

  it('本机离线 + Edge alive → inconclusive(offline)，绝不落 gfw', async () => {
    invokeMock.mockResolvedValue(edge('ok', 200))
    stubAllProbesFail()
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://offline-but-edge-ok.example')
    expect(r.verdict).toBe('inconclusive')
    expect(r.reason).toBe('offline')
    expect(r.persist).toBe(false)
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
    stubProbeOkTargetFail()

    const { checkOne, isDead, isBlocked } = useDeadLinkChecker()
    await checkOne('bm-dead')

    expect(ds.bookmarkMap['bm-dead']?.attributes?.['dead-link']).toBe(true)
    expect(isDead('bm-dead')).toBe(true)
    expect(isBlocked('bm-dead')).toBe(false)
  })

  it('checkOne gfw → 写 gfw-blocked（Edge 403 + 直连失败 + 基线健康）', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'bm-gfw', url: 'https://gfw.example' })
    invokeMock.mockResolvedValue(edge('ok', 403))
    stubProbeOkTargetFail()

    const { checkOne, isBlocked, isDead } = useDeadLinkChecker()
    await checkOne('bm-gfw')

    expect(ds.bookmarkMap['bm-gfw']?.attributes?.['gfw-blocked']).toBe(true)
    expect(isBlocked('bm-gfw')).toBe(true)
    expect(isDead('bm-gfw')).toBe(false)
  })

  it('checkOne inconclusive → 不落标也不抹旧标', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'bm-inc', url: 'https://inc.example', attributes: { 'dead-link': true } })
    // Edge dead + 本机可达 → inconclusive(head_mismatch)
    invokeMock.mockResolvedValue(edge('ok', 404))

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

  describe('路线 A：海外探针（Second Opinion）复核契约', () => {
    it('未配置海外探针（CF 跳板已退役）→ 不发探测请求、保持 inconclusive', async () => {
      invokeMock.mockResolvedValue(edge('timeout', 0))
      // 2026-11-09：CF Pages 已迁 CloudBase，OVERSEAS_PROBE_URL 为空。
      // 此时必须直接跳过，绝不能再请求失效域名（旧实现会拿到 HTML 再 JSON.parse 抛错）。
      const probeCalls: string[] = []
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (String(url).includes('check-link')) probeCalls.push(String(url))
        if (/baidu|gstatic|cloudflare/.test(String(url))) {
          return new Response(null, { status: 200 })
        }
        throw new Error('connect fail')
      }))

      const { checkUrl } = useDeadLinkChecker()
      const r = await checkUrl('https://obscure-foreign-blog.xyz')
      expect(probeCalls).toHaveLength(0)
      expect(r.verdict).toBe('inconclusive')
    })

    it('海外探针不可用时不把「海外 404」误判成 dns_not_found（不再永久跳过复核）', async () => {
      invokeMock.mockResolvedValue(edge('timeout', 0))
      const probeCalls: string[] = []
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (String(url).includes('check-link')) probeCalls.push(String(url))
        if (/baidu|gstatic|cloudflare/.test(String(url))) {
          return new Response(null, { status: 200 })
        }
        throw new Error('connect fail')
      }))

      const { checkUrl } = useDeadLinkChecker()
      const r = await checkUrl('https://obscure-foreign-dead.xyz')
      expect(probeCalls).toHaveLength(0)
      // 旧逻辑把海外 dead 改判成 dead + reason=dns_not_found，而 dns_not_found 在
      // _retryTransientFailures 里是「永不重试」，真实 404/临时故障会被永久误标。
      expect(r.reason).not.toBe('dns_not_found')
    })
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

describe('匿名调用带 PoW 通行证（2026-11-30 P2）', () => {
  it('未登录：服务端 428 pass_required → 领证解题 → 带 X-Ulink-Pass 重试成功', async () => {
    const { issuePassChallenge, readPassSecrets, redeemPass } = await import('../../../cloudbase/_shared/abuse-guard')
    const { __resetAbuseGateForTest, PASS_HEADER } = await import('../../lib/abuseGate.js')
    __resetAbuseGateForTest()
    const secrets = readPassSecrets({ ABUSE_PASS_SECRET: 'p'.repeat(40) })!
    const seen = new Map<string, number>()
    const consume = async (k: string, limit: number) => {
      const n = (seen.get(k) || 0) + 1
      seen.set(k, n)
      return n <= limit
    }
    const checkLinkHeaders: Record<string, string>[] = []
    invokeMock.mockImplementation(async (name: string, body: Record<string, unknown>, _s: unknown, opts?: { headers?: Record<string, string> }) => {
      if (name === 'account' && body.action === 'pass_challenge') {
        return { error: null, data: { ok: true, pow: issuePassChallenge(secrets, 'check-link', 8) } }
      }
      if (name === 'account' && body.action === 'pass_redeem') {
        const r = await redeemPass(secrets, body.scope, body.solution, consume)
        return r.ok ? { error: null, data: { ok: true, pass: r.pass, exp: r.exp, q: r.q } } : { error: { message: 'x' }, data: r }
      }
      checkLinkHeaders.push(opts?.headers || {})
      return opts?.headers?.[PASS_HEADER]
        ? edge('ok', 200)
        : { error: { message: 'http_428', code: '428' }, data: { error: 'pass_required' } }
    })

    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://pass.example')
    expect(r.verdict).toBe('alive')
    expect(checkLinkHeaders).toHaveLength(2)
    expect(checkLinkHeaders[0][PASS_HEADER]).toBeUndefined()
    expect(checkLinkHeaders[1][PASS_HEADER]).toMatch(/^v1\./)
    __resetAbuseGateForTest()
  })
})
