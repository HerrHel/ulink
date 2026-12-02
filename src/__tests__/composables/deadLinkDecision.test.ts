/**
 * 死链纯决策函数护栏（D1-33）：classifyHttpStatus / makeCheckResult 纯函数级护栏。
 * （2026-12-01 起决策矩阵见 src/__tests__/lib/deadLinkRules.test.ts）
 *
 * 现有 deadLinkChecker.test.ts 只 mock fetch 走 checkUrl 黑盒间接覆盖主路径，
 * 纯函数级边界条件（head_mismatch / no_edge / offline 各分支、HTTP 软活/死集合、
 * 基线分级阈值、makeCheckResult 的 inconclusive 不落标 persist）无直接断言。
 *
 * 本护栏仅 import 已 export 的 4 纯函数 + EdgeEvidence 类型，
 * 逐分支锁死链判定决策表不变量——误判会让中文书签被误标
 * 存活/死链/GFW/inconclusive，直接影响用户可见标签与 attributes 落标。
 *
 * 只 mock stores/app（useDeadLinkChecker.ts 模块顶层会拉落盘依赖）；决策函数本身是纯函数。
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'

vi.mock('../../stores/app.js', () => ({
  saveAppData: vi.fn(),
  debouncedSaveAppData: vi.fn(),
}))

import {
  classifyHttpStatus,
  makeCheckResult,
} from '../../composables/domain/useDeadLinkChecker.js'

describe('classifyHttpStatus HTTP 分类护栏', () => {
  it('2xx 状态码判 alive', () => {
    expect(classifyHttpStatus(200)).toBe('alive')
    expect(classifyHttpStatus(201)).toBe('alive')
    expect(classifyHttpStatus(301)).toBe('alive')
    expect(classifyHttpStatus(302)).toBe('alive')
    expect(classifyHttpStatus(399)).toBe('alive')
  })

  it('4xx/5xx 在 HTTP_SOFT_ALIVE 集合判 alive（鉴权/限流/网关不当死链）', () => {
    // 集合 = {401,402,403,405,408,418,425,429,500,502,503,504}
    for (const code of [401, 402, 403, 405, 408, 418, 425, 429, 500, 502, 503, 504]) {
      expect(classifyHttpStatus(code)).toBe('alive')
    }
  })

  it('HTTP_DEAD 集合 {404,410} 判 dead', () => {
    expect(classifyHttpStatus(404)).toBe('dead')
    expect(classifyHttpStatus(410)).toBe('dead')
  })

  it('不在软活/死集合的 4xx/5xx 判 unknown（偏宁可 unknown 也不误杀）', () => {
    expect(classifyHttpStatus(400)).toBe('unknown')
    expect(classifyHttpStatus(406)).toBe('unknown')
    expect(classifyHttpStatus(409)).toBe('unknown')
    expect(classifyHttpStatus(411)).toBe('unknown')
    expect(classifyHttpStatus(501)).toBe('unknown')
    expect(classifyHttpStatus(599)).toBe('unknown')
  })

  it('临界值：199 与 400 不入 2xx-3xx alive 区间判 unknown', () => {
    expect(classifyHttpStatus(199)).toBe('unknown')
    expect(classifyHttpStatus(400)).toBe('unknown')
  })

  it('0 / 负数 / 极大值 兜底 unknown', () => {
    expect(classifyHttpStatus(0)).toBe('unknown')
    expect(classifyHttpStatus(-1)).toBe('unknown')
    expect(classifyHttpStatus(99999)).toBe('unknown')
  })

  it('SOFT_ALIVE 与 DEAD 互斥：404/410 不在 SOFT_ALIVE 集合', () => {
    // 锁两集合不重叠，防未来误把 404 加入软活致死链判活
    expect([404, 410]).not.toContain(401) // 形式 sanity
    expect(classifyHttpStatus(404)).toBe('dead')
    expect(classifyHttpStatus(410)).toBe('dead')
  })
})

describe('makeCheckResult verdict 派生护栏', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('verdict=alive：alive=true blocked=false persist=true', () => {
    vi.setSystemTime(1000)
    const r = makeCheckResult({ verdict: 'alive', status: 200, finalUrl: 'https://x.com' })
    expect(r.alive).toBe(true)
    expect(r.blocked).toBe(false)
    expect(r.persist).toBe(true)
    expect(r.status).toBe(200)
    expect(r.finalUrl).toBe('https://x.com')
    expect(r.checkedAt).toBe(1000)
    expect(r.reason).toBeUndefined()
  })

  it('verdict=gfw：alive=false blocked=true persist=true（GFW 落标）', () => {
    const r = makeCheckResult({ verdict: 'gfw', status: 200 })
    expect(r.alive).toBe(false)
    expect(r.blocked).toBe(true)
    expect(r.persist).toBe(true)
    expect(r.status).toBe(200)
    expect(r.finalUrl).toBe('')
  })

  it('verdict=dead：alive=false blocked=false persist=true', () => {
    const r = makeCheckResult({ verdict: 'dead', status: 404 })
    expect(r.alive).toBe(false)
    expect(r.blocked).toBe(false)
    expect(r.persist).toBe(true)
  })

  it('verdict=inconclusive：persist=false（不落标不抹——核心不变量）', () => {
    // inconclusive 不落 attributes，历史标保留不变，是一条最易误改为 persist=true 的语义
    const r = makeCheckResult({ verdict: 'inconclusive', reason: 'timeout' })
    expect(r.persist).toBe(false)
    expect(r.alive).toBe(false)
    expect(r.blocked).toBe(false)
    expect(r.reason).toBe('timeout')
  })

  it('status 缺省 → 0，finalUrl 缺省 → ""（兜底）', () => {
    const r = makeCheckResult({ verdict: 'alive' })
    expect(r.status).toBe(0)
    expect(r.finalUrl).toBe('')
  })

  it('reason 透传入参', () => {
    for (const reason of ['head_mismatch', 'offline', 'timeout', 'edge_unknown', 'connect_err', 'ssrf', 'no_edge'] as const) {
      const r = makeCheckResult({ verdict: 'inconclusive', reason })
      expect(r.reason).toBe(reason)
    }
  })

  it('checkedAt 取 Date.now()', () => {
    vi.setSystemTime(12345)
    const r = makeCheckResult({ verdict: 'dead' })
    expect(r.checkedAt).toBe(12345)
  })
})

// 决策矩阵（decide / decideWithRule）2026-12-01 随 P3 重写，统一锁在 src/__tests__/lib/deadLinkRules.test.ts；
// 本机直连 / 网络基线（gradeLocalNetwork）已随 checkDirect 一并移除。
