/**
 * cspTelemetry.ts — CSP 违规遥测（2026-12-01，docs/CSP_ANTIABUSE_DESIGN.md §5.3）
 *
 * 生产 CSP 由构建期 <meta> 注入，meta 不支持 report-uri / report-to，也不支持 Report-Only；
 * 收窄 connect-src 之后若漏掉某个真实主机，用户侧只会表现为「某功能请求失败」。
 * 这里监听页面的 securitypolicyviolation 事件，经现有错误上报通道（report-error → error_logs）记录，
 * 漏掉的主机能在错误日志里看到并补进 src/config/cspSources.ts。
 *
 * 隐私：被拦截的地址只保留到源（协议 + 主机），不带路径 / 参数——那里可能是用户书签地址。
 * 同一种违规（指令 + 源）每个会话只报一次。
 */
import { reportError } from './errorReporter.js'

const _seen = new Set<string>()

/**
 * 夸克 / UC 会往每个页面插自己的脚本和统计请求，占了违规记录的八成以上，把真问题淹没。
 * 只在这两种浏览器里忽略这几个源；别的浏览器出现同样的源仍然上报。拦截本身不受影响。
 */
const INJECTED_ORIGINS = new Set(['https://g.alicdn.com', 'https://px.wpk.quark.cn', 'https://track.uc.cn'])
const isBrowserInjected = (origin: string) =>
  INJECTED_ORIGINS.has(origin) && /\b(?:Quark|UCBrowser)\//.test(navigator.userAgent)

/** 把被拦截的 URI 收敛到源；关键字（inline / eval / data 等）原样保留 */
export function cspBlockedOrigin(blocked: string): string {
  const v = (blocked || '').trim()
  if (!v) return 'unknown'
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return v.slice(0, 40)
  try {
    return new URL(v).origin
  } catch {
    return 'unparseable'
  }
}

export function handleCspViolation(e: Pick<SecurityPolicyViolationEvent, 'effectiveDirective' | 'violatedDirective' | 'blockedURI' | 'disposition'>): void {
  const directive = e.effectiveDirective || e.violatedDirective || 'unknown'
  const origin = cspBlockedOrigin(e.blockedURI)
  if (isBrowserInjected(origin)) return
  const key = `${directive}|${origin}`
  if (_seen.has(key)) return
  _seen.add(key)
  reportError({
    message: `CSP 违规（${e.disposition === 'report' ? '仅报告' : '已拦截'}）：${directive} ← ${origin}`,
    component: 'csp',
  })
}

let _installed = false

/** 在应用启动时调用一次 */
export function installCspTelemetry(): void {
  if (_installed || typeof document === 'undefined') return
  _installed = true
  document.addEventListener('securitypolicyviolation', (e) => handleCspViolation(e))
}

/** 测试钩子 */
export function __resetCspTelemetryForTest(): void {
  _seen.clear()
  _installed = false
}
