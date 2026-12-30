/** 静态首屏守卫（build/plugins/bootShell.ts）：骨架先画、样式表后移、主题脚本按哈希放行 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOOT_CSS_MARKER, inlineScriptHashes, moveStylesheetAfterShell, withScriptSources } from '../../../build/plugins/bootShell'
import { securityHeaders } from '../../../build/plugins/securityHeaders'
import { loadWebFonts } from '../../lib/webFonts.js'
import { dismissBootShellWhenReady } from '../../lib/bootShell.js'
import { markDataReady } from '../../lib/dataReady.js'
import { K_THEME, K_THEME_MODE } from '../../lib/theme.js'

const appHtml = readFileSync(resolve(process.cwd(), 'app.html'), 'utf8').replace(/\r\n/g, '\n')
const themeScript = /<script>([\s\S]*?)<\/script>/.exec(appHtml)![1]

describe('app.html 静态首屏', () => {
  it('<head> 里没有会挡住首次绘制的样式表，骨架在 #app 之前、样式表标记在两者之后', () => {
    const head = appHtml.slice(0, appHtml.indexOf('</head>'))
    expect(head).not.toMatch(/<link[^>]*rel="stylesheet"/)
    const app = appHtml.indexOf('<div id="app">')
    const shell = appHtml.indexOf('class="boot"')
    expect(shell).toBeGreaterThan(0)
    expect(app).toBeGreaterThan(shell)
    expect(appHtml.indexOf(BOOT_CSS_MARKER)).toBeGreaterThan(app)
  })

  it('主样式表移到标记处；无标记的页面不动；有标记却没有样式表则报错', () => {
    const link = '<link rel="stylesheet" crossorigin href="/assets/app-x.css">'
    const out = moveStylesheetAfterShell(`<head>\n  ${link}\n</head><body><i></i>${BOOT_CSS_MARKER}</body>`)
    expect(out).toBe(`<head>\n</head><body><i></i>${link}</body>`)
    const preload = moveStylesheetAfterShell(`<head><meta charset="UTF-8">${link}</head><body>${BOOT_CSS_MARKER}</body>`)
    expect(preload).toContain('<link rel="preload" as="style" crossorigin href="/assets/app-x.css">')
    expect(preload.indexOf('rel="stylesheet"')).toBeGreaterThan(preload.indexOf('<body>'))
    expect(moveStylesheetAfterShell(`<head>${link}</head>`)).toBe(`<head>${link}</head>`)
    expect(() => moveStylesheetAfterShell(BOOT_CSS_MARKER)).toThrow()
  })
})

describe('内联脚本 CSP 哈希', () => {
  it('按 LF 归一计算，忽略外链脚本、JSON-LD 与注释里的脚本', () => {
    const want = `'sha256-${createHash('sha256').update('a\nb').digest('base64')}'`
    expect(inlineScriptHashes('<script>a\r\nb</script>')).toEqual([want])
    expect(inlineScriptHashes('<script type="module" src="/x.js"></script><script type="application/ld+json">{}</script><!--<script>x</script>-->')).toEqual([])
  })

  it('app.html 只有主题引导与首屏自救两段内联脚本；追加哈希不引入 unsafe-inline', () => {
    const hashes = inlineScriptHashes(appHtml)
    expect(hashes).toHaveLength(2)
    const csp = withScriptSources(securityHeaders['Content-Security-Policy'], hashes)
    const scriptSrc = csp.split('; ').find((d) => d.startsWith('script-src'))!
    expect(scriptSrc).toContain(hashes.join(' '))
    expect(scriptSrc).not.toContain('unsafe-inline')
  })
})

describe('主题引导脚本', () => {
  const run = () => new Function('localStorage', 'document', 'matchMedia', themeScript)(
    localStorage, document, () => ({ matches: true }))

  beforeEach(() => {
    localStorage.clear()
    document.documentElement.setAttribute('data-theme', 'light')
  })

  it('与 lib/theme.ts 用同一组存储键：手动取已存主题，自动跟随系统，未设置保持默认', () => {
    run()
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    localStorage.setItem(K_THEME, 'dark')
    run()
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    localStorage.setItem(K_THEME, 'light')
    localStorage.setItem(K_THEME_MODE, 'auto')
    run()
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
  })
})

describe('骨架撤场', () => {
  afterEach(() => { vi.useRealTimers(); document.body.innerHTML = '' })

  it('数据迟迟不就绪时 3 秒兜底撤掉；数据就绪则立即撤掉', async () => {
    vi.useFakeTimers()
    document.body.innerHTML = '<div class="boot"></div>'
    dismissBootShellWhenReady()
    await vi.advanceTimersByTimeAsync(2900)
    expect(document.querySelector('.boot')).not.toBeNull()
    await vi.advanceTimersByTimeAsync(200)
    expect(document.querySelector('.boot')).toBeNull()

    document.body.innerHTML = '<div class="boot"></div>'
    dismissBootShellWhenReady()
    markDataReady()
    await vi.advanceTimersByTimeAsync(0)
    expect(document.querySelector('.boot')).toBeNull()
  })
})

describe('loadWebFonts', () => {
  it('挂上两份字体样式表，已存在时不重复', () => {
    document.head.innerHTML = '<link href="/fonts/gf.css" rel="stylesheet">'
    loadWebFonts()
    loadWebFonts()
    expect([...document.head.querySelectorAll('link')].map((l) => l.getAttribute('href')).sort())
      .toEqual(['/fonts/fonts.css', '/fonts/gf.css'])
  })
})
