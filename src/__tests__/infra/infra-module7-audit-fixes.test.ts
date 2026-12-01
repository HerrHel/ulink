/**
 * 模块 7 专属深度审查与修复回归测试套件
 *
 * 覆盖范围：
 * 1. 法律合规文档公开性判定（isPublicLegalDoc）与内部审核/修订记录泄露防护
 * 2. 真实 docs/legal 目录的合规性过滤与索引页卡片数校验
 * 3. 站点备案信息（ICP 备案号、工信部跳转链接）一致性校验（site.ts / landing.js / about.html / app.html）
 * 4. PWA 与 Service Worker 离线更新策略（version.json 强穿透校验、workbox 配置）
 * 5. 安全响应头（CSP、XCTO、frame-ancestors）与 CloudBase 边缘代理配置规范
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  LEGAL_DOC_SEQUENCE,
  isPublicLegalDoc,
  parseLegalDoc,
  renderLegalIndexHtml,
} from '../../lib/legal/renderLegalDoc'
import { ICP_NUMBER, MIIT_URL, MPS_NUMBER, MPS_CODE, mpsQueryUrl } from '../../config/site'

describe('模块 7 审计：法律文档公开性判定与泄露防护', () => {
  it('isPublicLegalDoc 仅放行正式对外法律协议，严格排除内部待办与修订记录', () => {
    // 允许的公开法律文档
    expect(isPublicLegalDoc('terms-of-service.md')).toBe(true)
    expect(isPublicLegalDoc('privacy-policy.md')).toBe(true)
    expect(isPublicLegalDoc('refund-policy.md')).toBe(true)

    // 严禁外泄的内部待办、审计与律师复核记录
    expect(isPublicLegalDoc('PENDING.md')).toBe(false)
    expect(isPublicLegalDoc('CHANGELOG-2026-10-31.md')).toBe(false)
    expect(isPublicLegalDoc('CHANGELOG-2026-11-01.md')).toBe(false)
    expect(isPublicLegalDoc('CHANGELOG-2026-11-03.md')).toBe(false)
    expect(isPublicLegalDoc('CHANGELOG-2026-11-07.md')).toBe(false)
    expect(isPublicLegalDoc('CHANGELOG.md')).toBe(false)

    // 非 md 文件与隐藏/临时文件
    expect(isPublicLegalDoc('.gitkeep')).toBe(false)
    expect(isPublicLegalDoc('.draft.md')).toBe(false)
    expect(isPublicLegalDoc('_temp.md')).toBe(false)
    expect(isPublicLegalDoc('terms.txt')).toBe(false)
  })

  it('真实 docs/legal 目录经 isPublicLegalDoc 过滤后，恰好包含且仅包含 4 份对外法律协议', () => {
    const legalDir = resolve(process.cwd(), 'docs/legal')
    const allFiles = readdirSync(legalDir)
    const publicDocs = allFiles.filter(isPublicLegalDoc)

    expect(publicDocs.sort()).toEqual([
      'privacy-policy.md',
      'refund-policy.md',
      'terms-of-service.md',
      'third-party-sharing.md',
    ])

    // 内部 CHANGELOG 文件依然物理存在于代码库中供归档核验，但绝未被误判定为 public
    const changelogFiles = allFiles.filter((f) => /^CHANGELOG/i.test(f))
    expect(changelogFiles.length).toBeGreaterThanOrEqual(1)
    for (const cf of changelogFiles) {
      expect(isPublicLegalDoc(cf)).toBe(false)
    }
  })

  it('对外法律索引页渲染仅包含正式文档卡片，绝无内部修订记录', () => {
    const legalDir = resolve(process.cwd(), 'docs/legal')
    const publicDocs = readdirSync(legalDir)
      .filter(isPublicLegalDoc)
      .map((fileName) => {
        const slug = fileName.replace(/\.md$/i, '')
        const md = readFileSync(resolve(legalDir, fileName), 'utf8')
        return parseLegalDoc(md, slug)
      })

    const indexHtml = renderLegalIndexHtml(publicDocs)

    // 卡片数量与 LEGAL_DOC_SEQUENCE 一致（4 份）
    const cardMatches = indexHtml.match(/class="card"/g) || []
    expect(cardMatches.length).toBe(LEGAL_DOC_SEQUENCE.length)

    // 包含全部协议链接
    for (const slug of LEGAL_DOC_SEQUENCE) {
      expect(indexHtml).toContain(`/legal/${slug}.html`)
    }

    // 严禁包含 CHANGELOG 或内部审核批注
    expect(indexHtml).not.toContain('CHANGELOG')
    expect(indexHtml).not.toContain('修订对照')
    expect(indexHtml).not.toContain('法律意见待确认')
    expect(indexHtml).not.toContain('发布前检查')
  })
})

describe('模块 7 审计：国家合规备案与工信部跳转一致性', () => {
  it('site.ts、landing.js、about.html 与 app.html（首页）中的 ICP 备案号严格一致', () => {
    expect(ICP_NUMBER).toBe('鄂ICP备2026061718号-1')
    expect(MIIT_URL).toBe('https://beian.miit.gov.cn/')

    // 校验 public/landing.js
    const landingJs = readFileSync(resolve(process.cwd(), 'public/landing.js'), 'utf8')
    expect(landingJs).toContain(`ICP_NUMBER = '${ICP_NUMBER}'`)
    expect(landingJs).toContain('https://beian.miit.gov.cn/')

    // 校验宣传页 about.html 与应用 app.html 的静态 DOM。
    // 2026-11-25 起首页 / 是 app.html 的构建副本：首页底部备案号必须静态写在 app.html 里
    // （核查工具不一定执行 JS），不能只靠 Vue 渲染的侧栏。
    for (const f of ['about.html', 'app.html']) {
      const html = readFileSync(resolve(process.cwd(), f), 'utf8')
      expect(html, f).toContain(ICP_NUMBER)
      expect(html, f).toContain('href="https://beian.miit.gov.cn/"')
    }
    // 首页正文是 SPA：静态 DOM 里留一条指向宣传页的链接，供爬虫发现 /about
    expect(readFileSync(resolve(process.cwd(), 'app.html'), 'utf8')).toContain('<a href="/about"')
  })

  // 2026-11-29 公安联网备案通过：备案号必须与 ICP 号同时出现在首页底部，并链接公安备案平台。
  // 《计算机信息网络国际联网安全保护管理办法》第 12 条 + 平台要求「显著位置标明并链接」。
  it('公安联网备案号在 site.ts / landing.js / about.html / app.html 一致，且链接到备案平台查询页', () => {
    expect(MPS_NUMBER).toMatch(/^[\u4e00-\u9fa5]公网安备\d{14}号$/)
    // 未单独下发「网站标识码」时自动取备案号数字，保证查询链接可定位到本站记录
    expect(mpsQueryUrl()).toBe(
      `https://beian.mps.gov.cn/#/query/webSearch?code=${MPS_CODE || MPS_NUMBER.replace(/\D/g, '')}`,
    )
    expect(mpsQueryUrl()).toContain('code=42011302001208')

    const landingJs = readFileSync(resolve(process.cwd(), 'public/landing.js'), 'utf8')
    expect(landingJs).toContain(`MPS_NUMBER = '${MPS_NUMBER}'`)
    expect(landingJs).toContain('beian.mps.gov.cn')

    for (const f of ['about.html', 'app.html']) {
      const html = readFileSync(resolve(process.cwd(), f), 'utf8')
      expect(html, f).toContain(MPS_NUMBER)
      expect(html, f).toContain('https://beian.mps.gov.cn/#/query/webSearch?code=42011302001208')
    }

    // 构建期还有一份内联副本（build/plugins/legal/renderer.ts，2026-12-01 前在 vite.config.ts 内）。
    // 只改 src 会让「线上生成的 /legal/*.html」漏掉备案号——2026-11-29 就这么漏过一次，故在此钉死。
    const viteConfig = readFileSync(resolve(process.cwd(), 'build/plugins/legal/renderer.ts'), 'utf8')
    expect(viteConfig).toContain(`export const MPS_NUMBER = '${MPS_NUMBER}'`)
    expect(viteConfig).toContain('beian.mps.gov.cn')
    expect(viteConfig).toContain(`export const ICP_NUMBER = '${ICP_NUMBER}'`)
  })
})

describe('模块 7 审计：构建输出产物与离线 PWA 策略自检', () => {
  it('生产构建产物（若存在 dist）不包含内部 CHANGELOG 生成的 HTML 或 MD', () => {
    const distLegal = resolve(process.cwd(), 'dist/legal')
    if (!existsSync(distLegal)) {
      return // 若未执行 build 则跳过
    }

    const distFiles = readdirSync(distLegal)
    const leakedChangelog = distFiles.filter((f) => /changelog/i.test(f))
    expect(leakedChangelog).toEqual([])

    // 校验 dist/legal/index.html 卡片数与对外协议一致（4 份）
    const distIndexHtml = readFileSync(resolve(distLegal, 'index.html'), 'utf8')
    const cardMatches = distIndexHtml.match(/class="card"/g) || []
    expect(cardMatches.length).toBe(LEGAL_DOC_SEQUENCE.length)
  })

  it('PWA 配置（build/pwa.ts）保证 version.json 不进入 precache，且导航请求走 NetworkFirst', () => {
    const viteConfig = readFileSync(resolve(process.cwd(), 'build/pwa.ts'), 'utf8')

    // globPatterns 只抓取特定静态后缀，保证 version.json（.json）不被 precache 死锁
    expect(viteConfig).toContain("globPatterns: ['**/*.{js,css,svg,woff2}']")

    // 必须有 NetworkFirst 运行时缓存保护离线访问与新版即时更新
    expect(viteConfig).toContain("handler: 'NetworkFirst'")
    expect(viteConfig).toContain("cacheName: 'pages-cache'")
  })

  it('edge-headers 云函数包含完备的安全响应头配置', () => {
    const edgeHeadersPath = resolve(process.cwd(), 'cloudbase/functions/edge-headers/index.js')
    const edgeCode = readFileSync(edgeHeadersPath, 'utf8')

    expect(edgeCode).toContain("'X-Content-Type-Options': 'nosniff'")
    expect(edgeCode).toContain("'X-Frame-Options': 'SAMEORIGIN'")
    expect(edgeCode).toContain("'Strict-Transport-Security': 'max-age=31536000'")
    expect(edgeCode).toContain("frame-ancestors 'self'")
  })

  it('edge-headers 只放行商店扩展 ID 嵌入 /app（侧边栏模式），不放行整个扩展 scheme', () => {
    const edgeCode = readFileSync(resolve(process.cwd(), 'cloudbase/functions/edge-headers/index.js'), 'utf8')
    // Edge 商店扩展 ID 与 EDGE_ADDON_URL 一致
    const urls = readFileSync(resolve(process.cwd(), 'src/config/urls.ts'), 'utf8')
    const edgeId = urls.match(/EDGE_ADDON_URL = '[^']*\/([a-p]{32})'/)?.[1]
    expect(edgeId).toBeTruthy()
    expect(edgeCode).toContain(`'chrome-extension://${edgeId}'`)
    expect(edgeCode).toContain("[\"frame-ancestors 'self'\", ...EXT_FRAME_ORIGINS].join(' ')")
    // 生产绝不放行 scheme 通配（任意扩展可嵌入 = 点击劫持面）
    expect(edgeCode).not.toMatch(/frame-ancestors[^\n]*(chrome|moz)-extension:['" ]/)
    // 环境变量追加的来源必须是具体扩展 ID
    expect(edgeCode).toContain('/^(chrome|moz)-extension:\\/\\/[a-z0-9-]+$/i')
    // XFO 保留：老浏览器仍同源；现代浏览器以 frame-ancestors 为准
    expect(edgeCode).toContain("'X-Frame-Options': 'SAMEORIGIN'")
  })

  it('edge-headers 放行静态资源扩展名（根路径反代后 logo/landing.js 不再 404）', () => {
    const edgeCode = readFileSync(resolve(process.cwd(), 'cloudbase/functions/edge-headers/index.js'), 'utf8')

    // 2026-11-12：/ 路由切到 edge-headers 以补 HSTS，若白名单只放行 HTML，
    // 根级静态资源（logo.png / landing.js / sitemap.xml …）会全部 404，页面变白。
    expect(edgeCode).toContain('STATIC_ASSET_RE')
    const m = edgeCode.match(/const STATIC_ASSET_RE = \/(.+?)\/i/)
    expect(m).toBeTruthy()
    const re = new RegExp(m![1], 'i')
    for (const p of ['/landing.js', '/logo.png', '/logo.svg', '/favicon.svg', '/sitemap.xml', '/manifest.webmanifest', '/version.json', '/fonts/x.woff2']) {
      expect(re.test(p)).toBe(true)
    }
    // 仍不接受任意路径透传（无扩展名的未知路径必须被拒）
    for (const p of ['/nothing-here', '/admin', '/api/internal']) {
      expect(re.test(p)).toBe(false)
    }
  })

  it('法律文档与索引页页脚正确渲染 ICP 备案号与工信部超链接', () => {
    const doc = parseLegalDoc('# 测试文档\n\n正文内容', 'terms-of-service')
    const docHtml = renderLegalIndexHtml([doc])
    expect(docHtml).toContain('鄂ICP备2026061718号-1')
    expect(docHtml).toContain('https://beian.miit.gov.cn/')
  })
})
