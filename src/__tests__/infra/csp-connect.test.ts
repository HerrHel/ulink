/**
 * CSP connect-src 收窄守卫（2026-12-01，docs/CSP_ANTIABUSE_DESIGN.md §5）
 *
 * 1. 生产 / 开发 CSP 与三个静态页面都不得再出现 `https:` 通配；生产 connect-src 只来自 cspSources 白名单；
 * 2. 浏览器代码不得再有 no-cors 直连，也不得用字面量地址 fetch 白名单以外的主机；
 * 3. 违规遥测只上报源（不带路径）、同类违规只报一次。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { securityHeaders } from '../../../build/plugins/securityHeaders'
import { CSP_CONNECT_DIRECTIVE, CSP_CONNECT_SOURCES } from '../../config/cspSources'

const root = process.cwd()

function connectSrc(csp: string): string {
  return csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('connect-src')) || ''
}

describe('CSP connect-src 白名单', () => {
  it('生产 CSP 的 connect-src 就是 cspSources 白名单，且不含 https: 通配', () => {
    const c = connectSrc(securityHeaders['Content-Security-Policy'])
    expect(c).toBe(CSP_CONNECT_DIRECTIVE)
    expect(c.split(/\s+/)).not.toContain('https:')
    expect(c.split(/\s+/)).not.toContain('http:')
  })

  it('白名单只含显式主机（无裸 scheme 通配）', () => {
    for (const s of CSP_CONNECT_SOURCES) {
      expect(s === "'self'" || /^https:\/\/(\*\.)?[a-z0-9.-]+\.[a-z]{2,}$/.test(s), s).toBe(true)
    }
  })

  it('开发环境 CSP 也已收窄（只额外放行 HMR 的 ws）', () => {
    const src = readFileSync(resolve(root, 'build/plugins/securityHeaders.ts'), 'utf8')
    expect(src).toContain('CSP_CONNECT_DIRECTIVE_DEV')
    expect(src).not.toMatch(/connect-src[^"']*\bhttps:(?!\/\/)/)
  })

  it('三个静态页面写死的 CSP 不含 https: 通配', () => {
    for (const f of ['public/privacy.html', 'public/terms.html', 'public/extension-guide.html']) {
      const html = readFileSync(resolve(root, f), 'utf8')
      const m = /connect-src([^;"]*)/.exec(html)
      expect(m, f).not.toBeNull()
      expect(m![1].split(/\s+/), f).not.toContain('https:')
    }
  })
})

describe('CSP media-src（blob 视频，docs/CSP_IMG_SRC_MODEL_20261208.md 第七节）', () => {
  // 未声明 media-src 时回落 default-src 'self'，'self' 不匹配 blob:，
  // AI 附件读视频时长 / 抽帧（URL.createObjectURL(file) → <video>）会被静默拦截
  const directive = (csp: string, name: string) =>
    csp.split(';').map((d) => d.trim()).find((d) => d.startsWith(name + ' ')) || ''

  it('生产 CSP 放行 blob: 媒体，且不放行任何外部来源', () => {
    const m = directive(securityHeaders['Content-Security-Policy'], 'media-src')
    expect(m).toBe("media-src 'self' blob:")
  })

  it('开发环境 CSP 同样声明 media-src（与生产一致，本地就能发现问题）', () => {
    const src = readFileSync(resolve(root, 'build/plugins/securityHeaders.ts'), 'utf8')
    expect(src.match(/"media-src 'self' blob:"/g)?.length).toBe(2)
  })
})

describe('浏览器代码不再直连任意 URL', () => {
  function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (name === '__tests__' || name === 'node_modules') continue
      const st = statSync(p)
      if (st.isDirectory()) walk(p, out)
      else if (/\.(ts|vue)$/.test(name)) out.push(p)
    }
    return out
  }
  const files = walk(resolve(root, 'src'))

  it('没有 no-cors 请求（死链直连已移除）', () => {
    const hits = files.filter((f) => /mode:\s*['"]no-cors['"]/.test(readFileSync(f, 'utf8')))
    expect(hits).toEqual([])
  })

  it('字面量地址的 fetch 只能指向白名单主机', () => {
    const allowed = CSP_CONNECT_SOURCES.filter((s) => s !== "'self'").map(
      (s) => new RegExp('^' + s.replace(/[.]/g, '\\.').replace('*\\.', '([a-z0-9-]+\\.)+') + '(/|$)'),
    )
    const bad: string[] = []
    for (const f of files) {
      const src = readFileSync(f, 'utf8')
      for (const m of src.matchAll(/fetch\(\s*[`'"](https?:\/\/[^`'"\s$]+)/g)) {
        if (!allowed.some((re) => re.test(m[1]))) bad.push(`${f}: ${m[1]}`)
      }
    }
    expect(bad).toEqual([])
  })
})

describe('CSP 违规遥测', () => {
  const reportError = vi.hoisted(() => vi.fn())
  vi.mock('../../lib/errorReporter.js', () => ({ reportError }))

  beforeEach(async () => {
    reportError.mockClear()
    const m = await import('../../lib/cspTelemetry')
    m.__resetCspTelemetryForTest()
  })

  it('被拦截地址只保留源；关键字原样保留', async () => {
    const { cspBlockedOrigin } = await import('../../lib/cspTelemetry')
    expect(cspBlockedOrigin('https://evil.example/path?bookmark=secret')).toBe('https://evil.example')
    expect(cspBlockedOrigin('inline')).toBe('inline')
    expect(cspBlockedOrigin('')).toBe('unknown')
  })

  it('同类违规每个会话只报一次，且消息不含路径', async () => {
    const { handleCspViolation } = await import('../../lib/cspTelemetry')
    const ev = { effectiveDirective: 'connect-src', violatedDirective: 'connect-src', blockedURI: 'https://x.example/a/b?c=d', disposition: 'enforce' as const }
    handleCspViolation(ev)
    handleCspViolation({ ...ev, blockedURI: 'https://x.example/other' })
    expect(reportError).toHaveBeenCalledTimes(1)
    const msg = reportError.mock.calls[0][0].message as string
    expect(msg).toContain('https://x.example')
    expect(msg).not.toContain('/a/b')
    expect(reportError.mock.calls[0][0].component).toBe('csp')
    handleCspViolation({ ...ev, blockedURI: 'https://y.example/' })
    expect(reportError).toHaveBeenCalledTimes(2)
  })

  it('夸克 / UC 自己插的请求不上报；它们的其他违规、别的浏览器里的同一来源照常上报', async () => {
    const { handleCspViolation } = await import('../../lib/cspTelemetry')
    const ua = vi.spyOn(navigator, 'userAgent', 'get')
    const hit = (blockedURI: string) => handleCspViolation({ effectiveDirective: 'connect-src', violatedDirective: 'connect-src', blockedURI, disposition: 'enforce' })
    const injected = ['https://g.alicdn.com/a.js', 'https://px.wpk.quark.cn/api', 'https://track.uc.cn/collect']
    try {
      for (const b of ['Quark/10.23.5.1210', 'UCBrowser/17.0']) {
        ua.mockReturnValue(`Mozilla/5.0 (Linux; Android 16) Chrome/144.0 ${b} Mobile Safari/537.36`)
        injected.forEach(hit)
      }
      expect(reportError).not.toHaveBeenCalled()
      hit('https://api.example/x')
      expect(reportError).toHaveBeenCalledTimes(1)
      ua.mockReturnValue('Mozilla/5.0 (Windows NT 10.0) Chrome/156.0 Safari/537.36')
      injected.forEach(hit)
      expect(reportError).toHaveBeenCalledTimes(4)
    } finally { ua.mockRestore() }
  })

  it('installCspTelemetry 监听 securitypolicyviolation', async () => {
    const { installCspTelemetry } = await import('../../lib/cspTelemetry')
    installCspTelemetry()
    const e = new Event('securitypolicyviolation') as Event & Record<string, unknown>
    Object.assign(e, { effectiveDirective: 'connect-src', blockedURI: 'https://z.example/x', disposition: 'enforce' })
    document.dispatchEvent(e)
    expect(reportError).toHaveBeenCalledTimes(1)
  })
})
