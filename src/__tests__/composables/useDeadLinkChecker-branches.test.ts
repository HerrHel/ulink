/**
 * useDeadLinkChecker 分支补测：补未覆盖的内部函数行为契约（base 72.2%/58.9% Br → ≥85%）。
 *
 * 已有 deadLinkDecision.test.ts 锁 4 纯导出函数决策表 + deadLinkChecker.test.ts 锁
 * checkUrl 决策矩阵/checkOne 写标/checkAll progress 收敛。本轮补**未覆盖的内部函数分支**：
 *
 * ① callEdgeFunction：data 非对象→fetch_outcome=null / fo 非法字符串→null / error 抛→null 兜底
 * ② （measureNetworkBaseline 已于 2026-12-01 随浏览器直连移除）
 * ③ checkAll：checking 早退 / 空书签早退 / URL 解析失败 ungrouped / 最短 URL 选代表 / abort 中断 break
 * ④ checkOne：bm 无 url→null
 * ⑤ _nextDeadAttrs（经 checkOne 间接）：clear/alive 清双标 / blocked 置换 dead-link / dead 置换 gfw / 无变化 null
 * ⑥ _applyDeadLinkAttributes（经 checkAll 间接）：inconclusive 跳过 / alive 清标 / dead 落标批量 patch
 * ⑦ isDead/isBlocked：无 in-session result 走 attributes fallback / getResult 直接读 results
 * ⑧ 各 computed：blockedCount（result 优先 attributes 兜底）+ inconclusiveCount/toastDeadCount/toastBlockedCount
 * ⑨ autoCheck：startAutoCheck 持久化 enabled + 到期触发 checkAll + 未到期不触发 / stopAutoCheck 清 timer
 *
 * 同构桩口径：vi.mock cloudbase（hoisted invokeMock）+ vi.mock app.js + 假 Image（favicon 正面证据）
 * + 检测视角固定 + useDataStore 真实 store + setActivePinia。
 *
 * 每条测配一句「锁住什么行为」。
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { CAT_UNCATEGORIZED } from '../../config/constants.js'

const invokeMock = vi.hoisted(() => vi.fn())

// 死链检测只对登录用户开放（2026-12-01）：本文件的契约都按已登录跑
vi.mock('../../lib/authDriver.js', async (importOriginal) => {
  const mod = await importOriginal<Record<string, unknown>>()
  return { ...mod, getApiToken: async () => 'test-token' }
})

vi.mock('../../stores/app.js', () => ({
  saveAppData: vi.fn(),
  debouncedSaveAppData: vi.fn(),
}))

// #20 双形态：CloudBase 形态下 SUT 走 invokeCbFunction（返回同构的 { data, error }），
// 这里让它也指向同一个 invokeMock —— 两种后端都命中同一份桩，判定用例在两边同样成立。
vi.mock('../../lib/cloudbase.js', async (importOriginal) => {
  const mod = await importOriginal<Record<string, any>>()
  return { ...mod, invokeCbFunction: invokeMock }
})

import { useDeadLinkChecker, setDetectionPerspective } from '../../composables/domain/useDeadLinkChecker.js'
import { useDataStore } from '../../stores/data.js'
import { localStorageMock } from '../setup.js'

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
    attributes: {} as Record<string, unknown>,
    isExpanded: false,
    createdAt: 1,
    updatedAt: 2,
    ...partial,
  }
  ds.addBookmark(bm as any)
  return bm.id as string
}

/**
 * 2026-12-01 P3：浏览器不再直连书签 URL，本机信号只剩「<img> 加载 favicon 成功」。
 * 下面几个桩沿用旧名字，语义换成新信号：
 *   - stubProbeOkTargetOk：favicon 加载成功（本机能打开）
 *   - stubProbeOkTargetFail：境内视角 + favicon 加载失败（典型「境内连不上」场景）
 *   - stubOverseasNetworkTargetFail：境外 / 代理视角 + favicon 加载失败
 *   - stubAllProbesFail：本机离线（navigator.onLine = false）
 */
const imageState = vi.hoisted(() => ({ mode: 'load' as 'load' | 'error' }))
class FakeImage {
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  referrerPolicy = ''
  private _src = ''
  get src() {
    return this._src
  }
  set src(v: string) {
    this._src = v
    if (!v) return
    setTimeout(() => (imageState.mode === 'load' ? this.onload?.() : this.onerror?.()), 0)
  }
}
let onlineSpy: { mockRestore: () => void } | null = null

function stubProbeOkTargetOk() {
  imageState.mode = 'load'
}
function stubProbeOkTargetFail() {
  setDetectionPerspective('cn')
  imageState.mode = 'error'
}
function stubOverseasNetworkTargetFail() {
  setDetectionPerspective('global')
  imageState.mode = 'error'
}
function stubAllProbesFail() {
  onlineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
}
/** Edge evidence mock 构造器 */
function edge(fo: string, http_status = 0, overseas?: Record<string, unknown>) {
  return { data: { fetch_outcome: fo, http_status, ...(overseas ? { overseas } : {}) }, error: null }
}
/** 境内视角下判「境内无法直连」的典型证据：上海连不上 + 海外 200 */
function edgeGfw() {
  return edge('connect_error', 0, { outcome: 'alive', status: 200 })
}

beforeEach(() => {
  setActivePinia(createPinia())
  invokeMock.mockReset()
  vi.stubGlobal('Image', FakeImage)
  // 浏览器不再直连：任何 fetch 都直接失败，确保结论只来自服务端证据与 favicon
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('browser must not fetch bookmark urls') }))
  useDeadLinkChecker()._resetDeadLinkCache()
  setDetectionPerspective('cn')
  stubProbeOkTargetOk()
})

afterEach(() => {
  vi.unstubAllGlobals()
  onlineSpy?.mockRestore()
  onlineSpy = null
  setDetectionPerspective(null)
  // 清 autoCheck 定时器残留 + 持久键，防跨测污染
  const { stopAutoCheck } = useDeadLinkChecker()
  stopAutoCheck()
  localStorageMock.clear()
})

describe('callEdgeFunction data 形态契约', () => {
  it('data 非对象（字符串）→ fetch_outcome=null + http_status=0（不崩，安全降级）', async () => {
    // 锁：Edge 返回非对象 data 时不崩，降级为无远端视角（fetch_outcome=null）
    invokeMock.mockResolvedValue({ data: 'not-an-object', error: null })
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://x.example')
    expect(r.verdict).toBe('inconclusive')
    expect(r.reason).toBe('no_edge')
  })

  it('data 为 null → fetch_outcome=null（Edge 无响应降级）', async () => {
    invokeMock.mockResolvedValue({ data: null, error: null })
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://y.example')
    expect(r.verdict).toBe('inconclusive')
    expect(r.reason).toBe('no_edge')
  })

  it('fo 为非合法字符串（不在白名单）→ fetch_outcome=null（不接受未知 outcome）', async () => {
    invokeMock.mockResolvedValue({ data: { fetch_outcome: 'mystery', http_status: 200 }, error: null })
    stubProbeOkTargetFail()
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://z.example')
    expect(r.verdict).toBe('inconclusive')
    expect(r.reason).toBe('no_edge')
  })

  it('error 非 null 且无状态码（网络层失败）→ offline，不落标', async () => {
    invokeMock.mockResolvedValue({ data: null, error: new Error('edge boom') })
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://err.example')
    expect(r.verdict).toBe('inconclusive')
    expect(r.reason).toBe('offline')
  })

  it('invoke 整体 reject（catch 路径）→ fetch_outcome=null', async () => {
    invokeMock.mockRejectedValue(new Error('invoke reject'))
    const { checkUrl } = useDeadLinkChecker()
    const r = await checkUrl('https://rej.example')
    expect(r.verdict).toBe('inconclusive')
    expect(r.reason).toBe('no_edge')
  })
})

// measureNetworkBaseline 基线契约：2026-12-01 随浏览器直连探针一并移除。

describe('重试扩展：为「未测通」争取确定结论', () => {
  it('首次 inconclusive（超时）+ 复核可达 → 采用 alive（不留「未确定」）', async () => {
    // 锁：inconclusive 对用户毫无价值，能争取到确定结论就必须争取
    const ds = useDataStore()
    seedBm(ds, { id: 'x-1', url: 'https://slow-but-alive.example', attributes: {} })
    stubOverseasNetworkTargetFail() // 墙外：本机不可达 + 服务端可达时判活
    invokeMock.mockResolvedValueOnce(edge('timeout')).mockResolvedValue(edge('ok', 200))
    const { checkAll, results } = useDeadLinkChecker()
    await checkAll(5, 0)
    expect(results['x-1'].verdict).toBe('alive')
  }, 15000)

  it('首次判死 + 复核不定 → 降级为不落标（宁可晚标也不误杀）', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'x-2', url: 'https://flaky-dead.example', attributes: {} })
    stubProbeOkTargetFail()
    invokeMock.mockResolvedValueOnce(edge('connect_error')).mockResolvedValue(edge('timeout'))
    const { checkAll, results } = useDeadLinkChecker()
    await checkAll(5, 0)
    expect(results['x-2'].verdict).toBe('inconclusive')
    expect(ds.bookmarkMap['x-2'].attributes?.['dead-link']).toBeFalsy()
  }, 15000)

  it('本机离线导致的 inconclusive 不重试（重试没有意义）', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'x-3', url: 'https://offline.example' })
    stubAllProbesFail()
    invokeMock.mockResolvedValue({ data: null, error: null })
    const { checkAll } = useDeadLinkChecker()
    await checkAll(5, 0)
    // 离线时不落标，且不进入重试阶段（invoke 只被主循环调用一次）
    expect(invokeMock.mock.calls.length).toBeLessThanOrEqual(1)
  }, 15000)
})

describe('历史软化集成契约', () => {
  const DAY = 24 * 60 * 60 * 1000
  const seedHistory = (id: string, verdict: string, ageMs: number) => {
    localStorageMock.setItem(
      'lv_deadLinkHistory',
      JSON.stringify({ [id]: [{ verdict, checkedAt: Date.now() - ageMs, status: 200 }] }),
    )
  }

  it('7 天内曾可达 + 本次判死 → 不落 dead 标（软化生效）', async () => {
    // 锁：「昨天还好、今天突然死了」不该直接标死——大多只是临时故障
    const ds = useDataStore()
    seedBm(ds, { id: 'h-1', url: 'https://was-alive.example', attributes: {} })
    seedHistory('h-1', 'alive', DAY)
    stubProbeOkTargetFail()
    invokeMock.mockResolvedValue(edge('connect_error'))
    const { checkOne } = useDeadLinkChecker()
    const r = await checkOne('h-1')
    expect(r?.verdict).toBe('inconclusive')
    expect(r?.reason).toBe('recent_alive')
    expect(ds.bookmarkMap['h-1'].attributes?.['dead-link']).toBeFalsy()
  })

  it('历史上从未可达 + 本次判死 → 正常落 dead 标（真死链照常标记）', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'h-2', url: 'https://never-alive.example', attributes: {} })
    stubProbeOkTargetFail()
    invokeMock.mockResolvedValue(edge('connect_error'))
    const { checkOne } = useDeadLinkChecker()
    const r = await checkOne('h-2')
    expect(r?.verdict).toBe('dead')
    expect(ds.bookmarkMap['h-2'].attributes?.['dead-link']).toBe(true)
  })

  it('历史可达已超出 7 天窗口 → 不再软化', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'h-3', url: 'https://stale-alive.example', attributes: {} })
    seedHistory('h-3', 'alive', 8 * DAY)
    stubProbeOkTargetFail()
    invokeMock.mockResolvedValue(edge('connect_error'))
    const { checkOne } = useDeadLinkChecker()
    const r = await checkOne('h-3')
    expect(r?.verdict).toBe('dead')
  })
})

describe('失败项延迟重试契约', () => {
  it('判死（timeout）的项会被重试一次（同一 URL 探测两次）', async () => {
    // 锁：单次探测会因瞬时抖动误杀，必须复核一次才能落标
    const ds = useDataStore()
    seedBm(ds, { id: 'r-1', url: 'https://retry.example' })
    stubProbeOkTargetFail() // 墙内网络 + 目标不可达
    // 用 connect_error：这是真正会判 dead 的路径（timeout 在非名单域名下判 inconclusive，
    // 不落标也就不需要重试）
    invokeMock.mockResolvedValue(edge('connect_error'))
    const { checkAll } = useDeadLinkChecker()
    await checkAll(5, 0)
    // 首次探测 + 重试探测（Edge 侧各一次 invoke）
    expect(invokeMock.mock.calls.length).toBeGreaterThanOrEqual(2)
  }, 15000)

  it('DNS 权威查无记录（dns_not_found）不重试——重试不会改变权威结论', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'r-2', url: 'https://nxdomain.example' })
    stubProbeOkTargetFail()
    invokeMock.mockResolvedValue(edge('dns_not_found'))
    const { checkAll } = useDeadLinkChecker()
    await checkAll(5, 0)
    // 只探测一次，不进入重试阶段
    expect(invokeMock).toHaveBeenCalledTimes(1)
  }, 15000)

  it('重试后不再判死则覆盖首次结论（消除假死）', async () => {
    // 首次 timeout → 判死；重试返回正常 → 最终不应落 dead 标
    const ds = useDataStore()
    seedBm(ds, { id: 'r-3', url: 'https://flaky.example', attributes: {} })
    stubProbeOkTargetFail()
    invokeMock
      .mockResolvedValueOnce(edge('connect_error'))
      .mockResolvedValue(edge('ok', 200))
    const { checkAll, results } = useDeadLinkChecker()
    await checkAll(5, 0)
    expect(results['r-3'].verdict).not.toBe('dead')
    expect(ds.bookmarkMap['r-3'].attributes?.['dead-link']).toBeFalsy()
  }, 15000)
})

describe('每日上限：停下、说明剩余、下次接着查', () => {
  const ok = { data: { fetch_outcome: 'ok', http_status: 200 }, error: null }
  const full = { data: { error: 'linkcheck_daily_exceeded', limit: 2 }, error: { code: '429', message: 'http_429' } }
  const urls = () => invokeMock.mock.calls.map((c) => new URL((c[1] as { url: string }).url).host)

  it('额度用完即停：不重试、不把没查的记成结果，并给出剩余数', async () => {
    const ds = useDataStore()
    for (const n of ['a', 'b', 'c', 'd', 'e']) seedBm(ds, { id: n, url: `https://${n}.test/` })
    let n = 0
    invokeMock.mockImplementation(async () => (++n > 2 ? full : ok))
    const { checkAll, checking, quotaStop, results } = useDeadLinkChecker()
    await checkAll(1, 0)
    expect(invokeMock).toHaveBeenCalledTimes(3)
    expect(quotaStop.value).toEqual({ limit: 2, left: 3 })
    expect(Object.keys(results).sort()).toEqual(['a', 'b'])
    expect(checking.value).toBe(false)

    // 第二天：先查上次没轮到的，查完后不再有「上限」状态
    invokeMock.mockReset(); invokeMock.mockResolvedValue(ok)
    await checkAll(1, 0)
    expect(urls().slice(0, 3).sort()).toEqual(['c.test', 'd.test', 'e.test'])
    expect(quotaStop.value).toBeNull()
  })

  it('单次条数上限：第二轮轮到上次没查的，不总是同一批', async () => {
    const ds = useDataStore()
    for (const n of ['a', 'b', 'c', 'd']) seedBm(ds, { id: n, url: `https://${n}.test/` })
    invokeMock.mockResolvedValue(ok)
    const { checkAll } = useDeadLinkChecker()
    await checkAll(5, 0, 2)
    const first = urls()
    invokeMock.mockClear()
    await checkAll(5, 0, 2)
    expect([...first, ...urls()].sort()).toEqual(['a.test', 'b.test', 'c.test', 'd.test'])
  })
})

describe('checkAll 边界与中断契约', () => {
  it('checking 已在进行中（checking.value=true）→ 早退不重复跑', async () => {
    // 锁：checkAll 并发调用时第二次因 checking.value=true 早退，不进主循环不调 invoke
    const ds = useDataStore()
    seedBm(ds, { id: 'bm-a', url: 'https://a.example' })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkAll, checking } = useDeadLinkChecker()
    checking.value = true
    const invokeCountBefore = invokeMock.mock.calls.length
    await checkAll(10, 0)
    expect(invokeMock.mock.calls.length).toBe(invokeCountBefore)
    expect(checking.value).toBe(true) // 早退路径不重置 checking
    checking.value = false // 复位防污染
  })

  it('无书签（bookmarks 为空）→ 早退不进 checkAll 主循环', async () => {
    // 锁：有效书签为 0（全软删/非 http）时 checkAll 早退，不设 checking 不调 invoke
    const ds = useDataStore()
    seedBm(ds, { id: 'soft', url: 'https://a.example', deletedAt: Date.now() })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkAll, checking } = useDeadLinkChecker()
    await checkAll(10, 0)
    expect(checking.value).toBe(false)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('URL 解析失败的有效书签经 startsWith 过滤后无成员 → 早退', async () => {
    // 锁：非 http URL 被 startsWith('http') 滤除，有效集为空时 checkAll 早退
    const ds = useDataStore()
    seedBm(ds, { id: 'bad', url: 'not-a-valid-url' })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkAll, checking } = useDeadLinkChecker()
    await checkAll(10, 0)
    // bad 被 startsWith('http') 滤 → 有效集空 → 早退
    expect(checking.value).toBe(false)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('同 origin 多书签 → 选最短 URL 作代表（更快更可靠）', async () => {
    // 锁：同 origin 分组时选最短 URL 为代表，减少检测开销与误判
    const ds = useDataStore()
    seedBm(ds, { id: 'long', url: 'https://same.example/very/long/path/here' })
    seedBm(ds, { id: 'short', url: 'https://same.example' })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkAll } = useDeadLinkChecker()
    await checkAll(10, 0)
    // 双形态取参：Supabase 走 { body: { url } }，CloudBase 的 payload 直接在第 2 参
    const urls = invokeMock.mock.calls.map((c: unknown[]) => {
      const arg = c[1] as { body?: { url?: string }; url?: string } | undefined
      return arg?.body?.url ?? arg?.url
    })
    expect(urls).toContain('https://same.example')
  })

  it('abort 中断 → checkAll 主循环 break，checking 复位 false', async () => {
    // 锁：abort() 设 AbortController.abort()，主循环遇 _abort.signal.aborted break 退出
    const ds = useDataStore()
    for (let i = 0; i < 3; i++) seedBm(ds, { id: `bm-${i}`, url: `https://o${i}.example` })
    let resolveInvoke: () => void = () => {}
    invokeMock.mockImplementation(() => new Promise(res => { resolveInvoke = () => res(edge('ok', 200)) }))
    const { checkAll, abort, checking } = useDeadLinkChecker()
    const p = checkAll(1, 0)
    await new Promise(r => setTimeout(r, 5))
    abort()
    resolveInvoke() // 解开挂起的 invoke 让 checkAll 走到 break 后退出
    await p
    expect(checking.value).toBe(false)
  })

  it('checkAll 结尾 _applyDeadLinkAttributes：alive verdict 清除旧标', async () => {
    // 锁：全量检测 alive verdict 经 _applyDeadLinkAttributes 清除旧 dead/gfw 标
    const ds = useDataStore()
    seedBm(ds, { id: 'revive', url: 'https://revive.example', attributes: { 'dead-link': true } })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkAll, isDead } = useDeadLinkChecker()
    await checkAll(10, 0)
    expect(isDead('revive')).toBe(false)
    expect(ds.bookmarkMap['revive']?.attributes?.['dead-link']).toBeUndefined()
  })

  it('checkAll 结尾 _applyDeadLinkAttributes：dead verdict 落 dead-link 标（批量 patch）', async () => {
    // 锁：dead verdict 经 batchPatchBookmarkAttributes 批量落 dead-link 标
    const ds = useDataStore()
    seedBm(ds, { id: 'dead', url: 'https://dead.example' })
    invokeMock.mockResolvedValue(edge('ok', 404))
    stubProbeOkTargetFail()
    const { checkAll, isDead } = useDeadLinkChecker()
    await checkAll(10, 0)
    expect(isDead('dead')).toBe(true)
    expect(ds.bookmarkMap['dead']?.attributes?.['dead-link']).toBe(true)
  })

  it('checkAll 结尾 _applyDeadLinkAttributes：inconclusive 跳过不落标不抹旧标', async () => {
    // 锁：inconclusive（persist=false）经 _applyDeadLinkAttributes 跳过，旧 dead-link 标保留不变
    const ds = useDataStore()
    seedBm(ds, { id: 'inc', url: 'https://inc.example', attributes: { 'dead-link': true } })
    invokeMock.mockResolvedValue(edge('timeout')) // 境内视角 + favicon 失败 + 上海超时 → inconclusive
    stubProbeOkTargetFail()
    const { checkAll, isUnconfirmed } = useDeadLinkChecker()
    await checkAll(10, 0)
    expect(isUnconfirmed('inc')).toBe(true)
    expect(ds.bookmarkMap['inc']?.attributes?.['dead-link']).toBe(true)
  })

  it('checkAll 结尾 _applyDeadLinkAttributes：gfw verdict 落 gfw-blocked 标', async () => {
    // 锁：gfw verdict 经 _applyDeadLinkAttributes 落 gfw-blocked 标
    const ds = useDataStore()
    seedBm(ds, { id: 'gfw', url: 'https://gfw.example' })
    invokeMock.mockResolvedValue(edgeGfw()) // 境内视角：上海连不上 + 海外 200 → gfw
    stubProbeOkTargetFail()
    const { checkAll, isBlocked } = useDeadLinkChecker()
    await checkAll(10, 0)
    expect(isBlocked('gfw')).toBe(true)
    expect(ds.bookmarkMap['gfw']?.attributes?.['gfw-blocked']).toBe(true)
  })
})

describe('checkOne 边界契约', () => {
  it('bm 无 url（bookmarkMap 不存在）→ 返回 null', async () => {
    // 锁：checkOne 对不存在书签返回 null 不崩
    const { checkOne } = useDeadLinkChecker()
    const r = await checkOne('no-such-id')
    expect(r).toBeNull()
  })

  it('checkOne alive → _nextDeadAttrs 清旧 dead-link 标（alive mode）', async () => {
    // 锁：alive mode 清除旧 dead/gfw 标（_nextDeadAttrs clear/alive 分支删双标）
    const ds = useDataStore()
    seedBm(ds, { id: 'was-dead', url: 'https://alive.example', attributes: { 'dead-link': true } })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkOne, isDead } = useDeadLinkChecker()
    await checkOne('was-dead')
    expect(isDead('was-dead')).toBe(false)
    expect(ds.bookmarkMap['was-dead']?.attributes?.['dead-link']).toBeUndefined()
  })

  it('checkOne gfw → _nextDeadAttrs 置换：删 dead-link 置 gfw-blocked（blocked mode）', async () => {
    // 锁：blocked mode 删 dead-link 置 gfw-blocked（_nextDeadAttrs blocked 分支单向置换）
    const ds = useDataStore()
    seedBm(ds, { id: 'to-gfw', url: 'https://gfw.example', attributes: { 'dead-link': true } })
    invokeMock.mockResolvedValue(edgeGfw())
    stubProbeOkTargetFail()
    const { checkOne, isBlocked, isDead } = useDeadLinkChecker()
    await checkOne('to-gfw')
    expect(isBlocked('to-gfw')).toBe(true)
    expect(isDead('to-gfw')).toBe(false)
    expect(ds.bookmarkMap['to-gfw']?.attributes?.['gfw-blocked']).toBe(true)
    expect(ds.bookmarkMap['to-gfw']?.attributes?.['dead-link']).toBeUndefined()
  })

  it('checkOne dead → _nextDeadAttrs 置换：删 gfw-blocked 置 dead-link（dead mode）', async () => {
    // 锁：dead mode 删 gfw-blocked 置 dead-link（_nextDeadAttrs dead 分支单向置换）
    const ds = useDataStore()
    seedBm(ds, { id: 'to-dead', url: 'https://dead.example', attributes: { 'gfw-blocked': true } })
    invokeMock.mockResolvedValue(edge('ok', 404))
    stubProbeOkTargetFail()
    const { checkOne, isDead, isBlocked } = useDeadLinkChecker()
    await checkOne('to-dead')
    expect(isDead('to-dead')).toBe(true)
    expect(isBlocked('to-dead')).toBe(false)
    expect(ds.bookmarkMap['to-dead']?.attributes?.['dead-link']).toBe(true)
    expect(ds.bookmarkMap['to-dead']?.attributes?.['gfw-blocked']).toBeUndefined()
  })

  it('checkOne 同标幂等：已 dead 再判 dead → _nextDeadAttrs 返回 null 不 updateBookmark', async () => {
    // 锁：dead mode 命中「hasDead && !hasGfw」无变化返回 null，不冗余写 attributes
    const ds = useDataStore()
    seedBm(ds, { id: 'still', url: 'https://dead.example', attributes: { 'dead-link': true } })
    invokeMock.mockResolvedValue(edge('ok', 404))
    stubProbeOkTargetFail()
    const spy = vi.spyOn(ds, 'updateBookmark')
    const { checkOne } = useDeadLinkChecker()
    await checkOne('still')
    expect(spy).not.toHaveBeenCalled()
  })

  it('checkOne inconclusive → persist=false 早退，不调 updateBookmark', async () => {
    // 锁：inconclusive persist=false 经 checkOne 早退返回，不调 updateBookmark 不动标
    const ds = useDataStore()
    seedBm(ds, { id: 'inc', url: 'https://inc.example' })
    invokeMock.mockResolvedValue(edge('timeout'))
    stubProbeOkTargetFail()
    const spy = vi.spyOn(ds, 'updateBookmark')
    const { checkOne, isUnconfirmed } = useDeadLinkChecker()
    await checkOne('inc')
    expect(isUnconfirmed('inc')).toBe(true)
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('isDead/isBlocked/getResult fallback 契约', () => {
  it('无 in-session result → isDead 走 attributes 兜底返 true', () => {
    // 锁：无 in-session result 时 isDead 读 attributes['dead-link'] 兜底
    const ds = useDataStore()
    seedBm(ds, { id: 'attr-dead', url: 'https://x.example', attributes: { 'dead-link': true } })
    const { isDead } = useDeadLinkChecker()
    expect(isDead('attr-dead')).toBe(true)
  })

  it('无 in-session result → isDead 无标返 false', () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'attr-clean', url: 'https://x.example' })
    const { isDead } = useDeadLinkChecker()
    expect(isDead('attr-clean')).toBe(false)
  })

  it('无 in-session result → isBlocked 走 attributes 兜底返 true', () => {
    // 锁：无 in-session result 时 isBlocked 读 attributes['gfw-blocked'] 兜底
    const ds = useDataStore()
    seedBm(ds, { id: 'attr-gfw', url: 'https://x.example', attributes: { 'gfw-blocked': true } })
    const { isBlocked } = useDeadLinkChecker()
    expect(isBlocked('attr-gfw')).toBe(true)
  })

  it('in-session result 优先于 attributes（isDead 读 result.verdict）', async () => {
    // 锁：有 in-session result 时 isDead 只看 result.verdict，不回退 attributes
    const ds = useDataStore()
    seedBm(ds, { id: 'mixed', url: 'https://mixed.example', attributes: { 'dead-link': true } })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkOne, isDead } = useDeadLinkChecker()
    await checkOne('mixed')
    expect(isDead('mixed')).toBe(false)
  })

  it('getResult 读取 in-session results（未检测返 null）', () => {
    // 锁：getResult 直接读 results[id]，未检测返 null
    const ds = useDataStore()
    seedBm(ds, { id: 'unchecked', url: 'https://x.example' })
    const { getResult } = useDeadLinkChecker()
    expect(getResult('unchecked')).toBeNull()
  })

  it('getResult 检测后返回 CheckResult', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'checked', url: 'https://x.example' })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkOne, getResult } = useDeadLinkChecker()
    await checkOne('checked')
    const r = getResult('checked')
    expect(r).not.toBeNull()
    expect(r?.verdict).toBe('alive')
  })
})

describe('computed 计数契约', () => {
  it('blockedCount 无 result 走 attributes 兜底计 gfw-blocked', () => {
    // 锁：blockedCount 无 in-session result 时回退计 attributes['gfw-blocked']
    const ds = useDataStore()
    seedBm(ds, { id: 'attr-gfw', url: 'https://x.example', attributes: { 'gfw-blocked': true } })
    const { blockedCount } = useDeadLinkChecker()
    expect(blockedCount.value).toBe(1)
  })

  it('blockedCount result 优先（gfw verdict）+ 不计软删', async () => {
    // 锁：blockedCount 有 result 时只计 gfw verdict，软删书签不计
    const ds = useDataStore()
    seedBm(ds, { id: 'gfw', url: 'https://gfw.example' })
    seedBm(ds, { id: 'soft', url: 'https://soft.example', deletedAt: Date.now(), attributes: { 'gfw-blocked': true } })
    invokeMock.mockResolvedValue(edgeGfw())
    stubProbeOkTargetFail()
    const { checkOne, blockedCount } = useDeadLinkChecker()
    await checkOne('gfw')
    expect(blockedCount.value).toBe(1)
  })

  it('inconclusiveCount 仅计 in-session inconclusive result', async () => {
    // 锁：inconclusiveCount 仅遍历 in-session results（不读 attributes）
    const ds = useDataStore()
    seedBm(ds, { id: 'inc', url: 'https://inc.example' })
    invokeMock.mockResolvedValue(edge('timeout'))
    stubProbeOkTargetFail()
    const { checkOne, inconclusiveCount } = useDeadLinkChecker()
    await checkOne('inc')
    expect(inconclusiveCount.value).toBe(1)
  })

  it('toastDeadCount 仅计 in-session dead result（读 results 不读 attributes）', async () => {
    // 锁：toastDeadCount 仅遍历 in-session results 的 dead verdict，不读 attributes
    const ds = useDataStore()
    seedBm(ds, { id: 'attr-only', url: 'https://x.example', attributes: { 'dead-link': true } })
    seedBm(ds, { id: 'live', url: 'https://live.example' })
    invokeMock.mockResolvedValue(edge('ok', 404))
    stubProbeOkTargetFail()
    const { checkOne, toastDeadCount } = useDeadLinkChecker()
    await checkOne('live')
    expect(toastDeadCount.value).toBe(1)
  })

  it('toastBlockedCount 仅计 in-session gfw result', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'gfw', url: 'https://gfw.example' })
    invokeMock.mockResolvedValue(edgeGfw())
    stubProbeOkTargetFail()
    const { checkOne, toastBlockedCount } = useDeadLinkChecker()
    await checkOne('gfw')
    expect(toastBlockedCount.value).toBe(1)
  })
})

describe('checkAll 规模上限契约', () => {
  it('传 maxCount 时按上限截断，且如实记录被跳过的数量', async () => {
    // 锁：自动全量扫描的成本与书签数成正比，必须封顶；
    //     截断不能静默——要能在 UI 上如实告知"另有 N 个未检查"
    const ds = useDataStore()
    seedBm(ds, { id: 'a', url: 'https://a.example' })
    seedBm(ds, { id: 'b', url: 'https://b.example' })
    seedBm(ds, { id: 'c', url: 'https://c.example' })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkAll, progress } = useDeadLinkChecker()
    await checkAll(5, 0, 2)
    expect(progress.value.total).toBe(2)
    expect(progress.value.truncated).toBe(1)
  })

  it('不传 maxCount 时不截断（手动检查不受限）', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'a', url: 'https://a.example' })
    seedBm(ds, { id: 'b', url: 'https://b.example' })
    seedBm(ds, { id: 'c', url: 'https://c.example' })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkAll, progress } = useDeadLinkChecker()
    await checkAll(5, 0)
    expect(progress.value.total).toBe(3)
    expect(progress.value.truncated).toBe(0)
  })
})

describe('autoCheck 定时检测契约', () => {
  it('startAutoCheck：持久化 enabled=true（写 lv_autoDeadCheckEnabled）', () => {
    // 锁：startAutoCheck 写 enabled 持久键，autoCheckEnabled ref=true
    localStorageMock.clear()
    const { startAutoCheck, autoCheckEnabled , autoCheckAllowed} = useDeadLinkChecker()
    autoCheckAllowed.value = true // 具备 Plus 权益（linkcheck.auto）才允许启动
    startAutoCheck()
    expect(autoCheckEnabled.value).toBe(true)
    expect(localStorageMock.getItem('lv_autoDeadCheckEnabled')).toBe('1')
  })

  it('stopAutoCheck：持久化 disabled + 清 timer（不写 enabled key）', () => {
    // 锁：stopAutoCheck 清 enabled 持久键（移除），autoCheckEnabled ref=false
    const { startAutoCheck, stopAutoCheck, autoCheckEnabled , autoCheckAllowed} = useDeadLinkChecker()
    autoCheckAllowed.value = true // 具备 Plus 权益（linkcheck.auto）才允许启动
    startAutoCheck()
    stopAutoCheck()
    expect(autoCheckEnabled.value).toBe(false)
    expect(localStorageMock.getItem('lv_autoDeadCheckEnabled')).toBeNull()
  })

  it('无 Plus 权益时 startAutoCheck 拒绝启动（不写 enabled 持久键）', () => {
    // 锁：自动全量检测是成本最高的路径（请求数与书签数成正比），
    //     无 linkcheck.auto 权益时必须拒绝启动，避免免费用户持续产生外呼成本
    localStorageMock.clear()
    const { startAutoCheck, autoCheckEnabled, autoCheckAllowed } = useDeadLinkChecker()
    expect(autoCheckAllowed.value).toBe(false)
    const started = startAutoCheck()
    expect(started).toBe(false)
    expect(autoCheckEnabled.value).toBe(false)
    expect(localStorageMock.getItem('lv_autoDeadCheckEnabled')).toBeNull()
  })

  it('autoCheckEnabled 初始从 localStorage 读取（禁用态）', () => {
    localStorageMock.clear()
    const { autoCheckEnabled } = useDeadLinkChecker()
    expect(autoCheckEnabled.value).toBe(false)
  })

  it('startAutoCheck 到期（last 时间戳超 7 天）触发 checkAll 并更新时间戳', async () => {
    // 锁：到期（>7天）时 startAutoCheck 立即触发 checkAll 并刷新 last 时间戳（DLC-4）
    const ds = useDataStore()
    seedBm(ds, { id: 'a', url: 'https://due.example' })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const eightDaysAgo = Date.now() - 8 * 7 * 24 * 60 * 60 * 1000
    localStorageMock.setItem('lv_autoDeadCheck', String(eightDaysAgo))
    const { startAutoCheck, checking , autoCheckAllowed} = useDeadLinkChecker()
    autoCheckAllowed.value = true // 具备 Plus 权益（linkcheck.auto）才允许启动
    startAutoCheck()
    await new Promise(r => setTimeout(r, 50))
    expect(invokeMock).toHaveBeenCalled()
    const ts = parseInt(localStorageMock.getItem('lv_autoDeadCheck') || '0', 10)
    expect(ts).toBeGreaterThan(eightDaysAgo)
    await new Promise(r => setTimeout(r, 50))
    expect(checking.value).toBe(false)
  })

  it('省流量模式仅跳过自动巡检', async () => {
    seedBm(useDataStore(), { id: 'metered', url: 'https://metered.example' })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { startAutoCheck, stopAutoCheck, autoCheckAllowed, checkAll } = useDeadLinkChecker()
    const old = Object.getOwnPropertyDescriptor(navigator, 'connection')
    Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } })
    localStorageMock.setItem('lv_autoDeadCheck', '0')
    autoCheckAllowed.value = true
    try {
      startAutoCheck()
      await checkAll(5, 0)
      expect(localStorageMock.getItem('lv_autoDeadCheck')).toBe('0')
      expect(invokeMock.mock.calls.filter(c => c[0] === 'check-link')).toHaveLength(1)
    } finally {
      stopAutoCheck()
      if (old) Object.defineProperty(navigator, 'connection', old)
      else Reflect.deleteProperty(navigator, 'connection')
    }
  })

  it('后台不启动自动检测，恢复前台只补一次，停止后不再补跑', async () => {
    seedBm(useDataStore(), { id: 'defer', url: 'https://defer.example' })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const { startAutoCheck, stopAutoCheck, autoCheckAllowed } = useDeadLinkChecker()
    autoCheckAllowed.value = true
    localStorageMock.setItem('lv_autoDeadCheck', '0')
    try {
      startAutoCheck()
      stopAutoCheck()
      state.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      await new Promise(r => setTimeout(r, 20))
      expect(invokeMock).not.toHaveBeenCalled()
      state.mockReturnValue('hidden')
      startAutoCheck()
      startAutoCheck()
      await new Promise(r => setTimeout(r, 20))
      expect(localStorageMock.getItem('lv_autoDeadCheck')).toBe('0')
      state.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.waitFor(() => expect(invokeMock.mock.calls.filter(c => c[0] === 'check-link')).toHaveLength(1))
    } finally {
      stopAutoCheck()
      state.mockRestore()
    }
  })

  it('自动检测没跑成（离线）不计时，下次打开还会再试', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'off', url: 'https://offline.example' })
    const old = String(Date.now() - 8 * 7 * 24 * 60 * 60 * 1000)
    localStorageMock.setItem('lv_autoDeadCheck', old)
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const { startAutoCheck, stopAutoCheck, autoCheckAllowed } = useDeadLinkChecker()
    autoCheckAllowed.value = true
    startAutoCheck()
    await new Promise(r => setTimeout(r, 30))
    stopAutoCheck()
    online.mockRestore()
    expect(invokeMock).not.toHaveBeenCalled()
    expect(localStorageMock.getItem('lv_autoDeadCheck')).toBe(old)
  })

  it('手动全量检测 checkAll 默认传 mode=manual，定时自动巡检 startAutoCheck 才传 mode=auto', async () => {
    const ds = useDataStore()
    seedBm(ds, { id: 'm1', url: 'https://manual.example' })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const { checkAll, startAutoCheck, autoCheckAllowed } = useDeadLinkChecker()

    // 两种后端调用形态不同：Supabase 为 invoke(name, { body })，CloudBase 为 invokeCbFunction(name, payload, …)
    const checkLinkPayloads = () => invokeMock.mock.calls
      .filter((c) => c[0] === 'check-link')
      .map((c) => (c[1] && typeof c[1] === 'object' && 'body' in c[1] ? c[1].body : c[1]))

    await checkAll(5, 0)
    expect(checkLinkPayloads()).toContainEqual(expect.objectContaining({ mode: 'manual', url: 'https://manual.example' }))

    invokeMock.mockClear()
    localStorageMock.setItem('lv_autoDeadCheck', String(Date.now() - 8 * 7 * 24 * 60 * 60 * 1000))
    autoCheckAllowed.value = true
    startAutoCheck()
    await new Promise(r => setTimeout(r, 50))
    expect(checkLinkPayloads()).toContainEqual(expect.objectContaining({ mode: 'auto', url: 'https://manual.example' }))
  })

  it('startAutoCheck 未到期（last 在 7 天内）不立即触发 checkAll', () => {
    // 锁：未到期时 startAutoCheck 不立即 checkAll，时间戳保持不变（不刷无谓触发）
    const ds = useDataStore()
    seedBm(ds, { id: 'fresh', url: 'https://fresh.example' })
    invokeMock.mockResolvedValue(edge('ok', 200))
    const oneDayAgo = Date.now() - 1 * 24 * 60 * 60 * 1000
    localStorageMock.setItem('lv_autoDeadCheck', String(oneDayAgo))
    const { startAutoCheck , autoCheckAllowed} = useDeadLinkChecker()
    autoCheckAllowed.value = true // 具备 Plus 权益（linkcheck.auto）才允许启动
    startAutoCheck()
    expect(invokeMock).not.toHaveBeenCalled()
    expect(parseInt(localStorageMock.getItem('lv_autoDeadCheck') || '0', 10)).toBe(oneDayAgo)
  })
})
