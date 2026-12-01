/**
 * 死链判定规则表（RULES）的契约测试 —— 2026-12-01 P3 重写
 *
 * 新判定输入：上海证据（含服务端海外复核）+ 本机 <img> favicon 正面证据 + 检测视角（cn / global）。
 * 浏览器不再直连任意 URL（为收窄 CSP connect-src），旧的「本机直连 / 网络基线 / 墙内探测」信号全部移除。
 *
 * 本测试用 decideWithRule() 断言每个场景命中**哪条规则**，锁住：
 *   ① 每条规则都可达（没有死规则）；
 *   ② 规则之间的优先级边界；
 *   ③ 设计文档 §3.6 的对照表：海外 / 代理用户（global）不比旧版退化。
 */
import { describe, it, expect } from 'vitest'
import {
  decideWithRule,
  inferPerspective,
  DECISION_RULE_IDS,
  type DecisionInput,
  type EdgeEvidence,
  type OverseasEvidence,
} from '../../lib/deadLinkDecision.js'

const GFW_URL = 'https://www.google.com/' // 命中被墙名单
const NORMAL_URL = 'https://example.com/' // 不在名单

const edge = (
  outcome: EdgeEvidence['fetch_outcome'],
  status = 0,
  extra: Partial<EdgeEvidence> = {},
): EdgeEvidence => ({ fetch_outcome: outcome, http_status: status, ...extra })

const ov = (outcome: OverseasEvidence['outcome'], status = 0, reason?: string): OverseasEvidence => ({
  outcome,
  status,
  ...(reason ? { reason } : {}),
})

function input(p: Partial<DecisionInput> & { edge: EdgeEvidence }): DecisionInput {
  return { url: NORMAL_URL, localAlive: false, perspective: 'cn', online: true, ...p }
}

const hit = (p: Partial<DecisionInput> & { edge: EdgeEvidence }, expectedRuleId: string) => {
  const { result, ruleId } = decideWithRule(input(p))
  expect(ruleId).toBe(expectedRuleId)
  return result
}

const seen = new Set<string>()
function track(p: Partial<DecisionInput> & { edge: EdgeEvidence }, id: string) {
  seen.add(id)
  return hit(p, id)
}

describe('优先级最高的几条：离线 / 繁忙 / 内网 / 安全拒绝 / 无视角', () => {
  it('本机离线压过一切', () => {
    const r = track({ edge: edge('ok', 200), online: false }, 'client.offline')
    expect(r.verdict).toBe('inconclusive')
    expect(r.persist).toBe(false)
  })
  it('调用 check-link 网络失败 → offline', () => {
    track({ edge: edge(null, 0, { failure: 'network' }) }, 'client.offline')
  })
  it('服务繁忙（429 / 503）→ service_busy，不落标', () => {
    const r = track({ edge: edge(null, 0, { failure: 'busy' }) }, 'service.busy')
    expect(r.reason).toBe('service_busy')
    expect(r.persist).toBe(false)
  })
  it('内网地址 → intranet', () => {
    track({ edge: edge('connect_error'), url: 'http://192.168.1.1/' }, 'intranet')
  })
  it('ssrf_reject / redirect_denied → inconclusive(ssrf)', () => {
    track({ edge: edge('ssrf_reject') }, 'edge.security_reject')
    hit({ edge: edge('redirect_denied') }, 'edge.security_reject')
  })
  it('无服务端视角（未登录 / 未知错误）→ no_edge', () => {
    track({ edge: edge(null) }, 'edge.none')
  })
})

describe('上海拿到确定结论', () => {
  it('NXDOMAIN → dead(dns_not_found)', () => {
    const r = track({ edge: edge('dns_not_found') }, 'edge.dns_not_found')
    expect(r.verdict).toBe('dead')
  })
  it('2xx / 3xx / 软活状态码 → alive（两种视角一致）', () => {
    expect(track({ edge: edge('ok', 200) }, 'edge.ok.alive').verdict).toBe('alive')
    expect(hit({ edge: edge('ok', 403), perspective: 'global' }, 'edge.ok.alive').verdict).toBe('alive')
  })
  it('404 / 410 → dead；favicon 能加载也不救（它证明不了这个页面在）', () => {
    expect(track({ edge: edge('ok', 404) }, 'edge.ok.dead').verdict).toBe('dead')
    expect(hit({ edge: edge('ok', 410), localAlive: true }, 'edge.ok.dead').verdict).toBe('dead')
  })
  it('无法分类的状态码 → inconclusive(edge_unknown)', () => {
    const r = track({ edge: edge('ok', 0) }, 'edge.ok.unknown')
    expect(r.reason).toBe('edge_unknown')
  })
})

describe('上海失败：正面证据与海外复核', () => {
  it('favicon 加载成功 → alive（两种视角都成立）', () => {
    expect(track({ edge: edge('connect_error'), localAlive: true }, 'edge.fail.local_alive').verdict).toBe('alive')
    expect(hit({ edge: edge('timeout'), localAlive: true, perspective: 'global' }, 'edge.fail.local_alive').verdict).toBe('alive')
  })
  it('海外 2xx：境外视角判 alive，境内视角判 gfw', () => {
    const e = edge('connect_error', 0, { overseas: ov('alive', 200) })
    expect(track({ edge: e, perspective: 'global' }, 'edge.fail.global.overseas_alive').verdict).toBe('alive')
    expect(track({ edge: e, perspective: 'cn' }, 'edge.fail.cn.overseas_alive').verdict).toBe('gfw')
  })
  it('海外 403 / 5xx 不算可达（反爬 / 故障页）', () => {
    const e = edge('connect_error', 0, { overseas: ov('alive', 403) })
    hit({ edge: e, perspective: 'global' }, 'edge.fail.global.unknown')
  })
  it('海外权威 NXDOMAIN → dead（两种视角）；海外 404 不算', () => {
    const nx = edge('timeout', 0, { overseas: ov('dead', 0, 'dns_nxdomain') })
    expect(track({ edge: nx, perspective: 'global' }, 'edge.fail.overseas_dead').reason).toBe('dns_not_found')
    expect(hit({ edge: nx, perspective: 'cn' }, 'edge.fail.overseas_dead').verdict).toBe('dead')
    const http404 = edge('connect_error', 0, { overseas: ov('dead', 404) })
    expect(hit({ edge: http404, perspective: 'global' }, 'edge.fail.global.unknown').verdict).toBe('inconclusive')
  })
  it('境外视角 + 海外给不出结论 → inconclusive(no_overseas)，不落标', () => {
    for (const o of [null, ov('error', 503), ov('timeout'), ov('unavailable')]) {
      const r = hit({ edge: edge('connect_error', 0, { overseas: o }), perspective: 'global' }, 'edge.fail.global.unknown')
      expect(r.reason).toBe('no_overseas')
      expect(r.persist).toBe(false)
    }
    seen.add('edge.fail.global.unknown')
  })
  it('境内视角：名单命中或受限特征 → gfw', () => {
    expect(track({ edge: edge('connect_error'), url: GFW_URL }, 'edge.fail.cn.gfw').verdict).toBe('gfw')
    expect(hit({ edge: edge('gfw_blocked') }, 'edge.fail.cn.gfw').verdict).toBe('gfw')
  })
  it('境内视角：超时 → inconclusive（交给重试），连接失败 → dead(connect_err)', () => {
    expect(track({ edge: edge('timeout') }, 'edge.fail.cn.timeout').reason).toBe('timeout')
    const r = track({ edge: edge('connect_error') }, 'edge.fail.cn.dead')
    expect(r.verdict).toBe('dead')
    expect(r.reason).toBe('connect_err')
  })
})

describe('兜底', () => {
  it('非法 URL 不抛错，按非受限站点处理', () => {
    const { ruleId } = decideWithRule(input({ edge: edge('connect_error'), url: 'not-a-url' }))
    expect(ruleId).toBe('edge.fail.cn.dead')
  })
  it('未知 outcome → fallback.unresolved', () => {
    track({ edge: edge('weird' as unknown as EdgeEvidence['fetch_outcome']) }, 'fallback.unresolved')
  })
})

describe('设计文档 §3.6 对照表：海外 / 代理用户不比旧版退化', () => {
  it('被墙站，用户在海外或开代理（global）：旧版 alive（本机直连通）→ 新版仍 alive', () => {
    // 海外能通
    expect(decideWithRule(input({ url: GFW_URL, perspective: 'global', edge: edge('connect_error', 0, { overseas: ov('alive', 200) }) })).result.verdict).toBe('alive')
    // 海外探针失败，但 favicon 能加载
    expect(decideWithRule(input({ url: GFW_URL, perspective: 'global', localAlive: true, edge: edge('connect_error', 0, { overseas: ov('unavailable') }) })).result.verdict).toBe('alive')
  })
  it('被墙站，境外视角下海外与 favicon 都不可用：不落标（绝不判死，也不判被墙）', () => {
    const r = decideWithRule(input({ url: GFW_URL, perspective: 'global', edge: edge('connect_error', 0, { overseas: ov('unavailable') }) })).result
    expect(r.verdict).toBe('inconclusive')
    expect(r.persist).toBe(false)
  })
  it('屏蔽 Cloudflare 出口、上海也连不上、用户能打开：favicon 通时两种视角都 alive', () => {
    for (const perspective of ['cn', 'global'] as const) {
      const r = decideWithRule(input({ perspective, localAlive: true, edge: edge('connect_error', 0, { overseas: ov('error', 403) }) })).result
      expect(r.verdict).toBe('alive')
    }
  })
  it('站点真的没了（NXDOMAIN）/ 404：两种视角都 dead', () => {
    for (const perspective of ['cn', 'global'] as const) {
      expect(decideWithRule(input({ perspective, edge: edge('dns_not_found') })).result.verdict).toBe('dead')
      expect(decideWithRule(input({ perspective, edge: edge('ok', 404) })).result.verdict).toBe('dead')
    }
  })
  it('「境内无法直连（gfw）」只在境内视角下产出', () => {
    const cases: EdgeEvidence[] = [
      edge('connect_error', 0, { overseas: ov('alive', 200) }),
      edge('gfw_blocked'),
      edge('timeout'),
      edge('connect_error'),
    ]
    for (const e of cases) {
      expect(decideWithRule(input({ url: GFW_URL, perspective: 'global', edge: e })).result.verdict).not.toBe('gfw')
    }
  })
})

describe('inferPerspective：默认视角推断', () => {
  it('大陆时区 + 中文 → cn', () => {
    expect(inferPerspective('Asia/Shanghai', 'zh-CN')).toBe('cn')
    expect(inferPerspective('Asia/Urumqi', 'zh')).toBe('cn')
  })
  it('任一条件不满足 → global', () => {
    expect(inferPerspective('Asia/Shanghai', 'en-US')).toBe('global')
    expect(inferPerspective('Asia/Hong_Kong', 'zh-HK')).toBe('global')
    expect(inferPerspective('America/Los_Angeles', 'zh-CN')).toBe('global')
    expect(inferPerspective(undefined, undefined)).toBe('global')
  })
})

describe('每条规则都可达', () => {
  it('上面的用例覆盖了全部规则 id', () => {
    const missing = DECISION_RULE_IDS.filter((id) => !seen.has(id))
    expect(missing).toEqual([])
  })
})
