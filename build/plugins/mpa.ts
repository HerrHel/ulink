import type { Plugin } from 'vite';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * 站点首页 = 应用（2026-11-25，原版 C 方案）：构建完成后把 dist/app.html 复制为
 * dist/index.html，让静态托管的 `/` 直接出应用，省掉旧宣传页「下载 → 等 CSS →
 * 跑 landing.js → 跳转 /app」这一整段中转（老用户首屏少 2~3 个网络来回）。
 *
 * 两份内容只差一处：首页副本去掉 `noindex`（首页要能被收录；/app 仍 noindex，
 * 两者 canonical 都指向 https://ulink.ren/，不构成重复内容）。
 * 用 writeBundle 读盘再写：此时 vite 的 HTML 产物与 securityMetaPlugin 注入的 CSP
 * 都已落盘，副本与 /app 完全一致；HTML 不进 SW precache，无需同步 manifest。
 */
export function rootAppCopyPlugin(opts: { /** writeBundle 未给出 dir 时的兜底产物目录（绝对路径） */ fallbackOutDir: string }): Plugin {
  return {
    name: 'root-app-copy',
    apply: 'build',
    writeBundle(options) {
      const outDir = options.dir || opts.fallbackOutDir
      const appHtml = readFileSync(resolve(outDir, 'app.html'), 'utf8')
      const robots = /<meta name="robots" content="noindex, follow">\r?\n?/
      if (!robots.test(appHtml)) {
        // 标记丢了就让构建失败，避免首页悄悄带着 noindex 上线（或副本逻辑静默失效）
        throw new Error('[root-app-copy] app.html 中找不到 noindex 标记，无法生成首页副本')
      }
      writeFileSync(resolve(outDir, 'index.html'), appHtml.replace(robots, ''))
    },
  }
}

/**
 * 2026-08-23 移除：原 spa404Plugin（GitHub Pages SPA fallback，把 index.html 复制为
 * dist/404.html）。托管已迁 Cloudflare Pages——它检测到顶层 404.html 会判定为
 * 非 SPA，导致未知路径返回 404（原生 SPA 支持被关闭）。移除后 dist 无 404.html，
 * Cloudflare 原生 SPA：未知路径自动匹配根 /（200 index.html）。
 * GitHub Pages 已停用（ulink.ren 由 Cloudflare Pages 同域托管），不再需要该插件。
 */

/**
 * 双入口 MPA 路径别名（2026-11-25 起：/ 与 /app 都是应用，宣传页在 /about）：
 * - `/`、`/app` → `app.html`。生产里 `/` 由 rootAppCopyPlugin 产出的 dist/index.html
 *   （app.html 的副本）承接；dev 下源码已无 index.html，这里重写对齐。
 * - `/about` → `about.html`，对齐生产静态托管「无扩展名自动补 .html」的行为。
 * - dev 下 `/s/*` 无 SSR（生产走 share-ssr 云函数），同样重写到 app.html，
 *   模拟生产「SSR 壳内接管 SPA」的分享路由环境，e2e 分享用例行为不变。
 */
export function mpaAliasPlugin(): Plugin {
  // dev 源码里没有 index.html，`/` 需要重写到 app.html；preview 服务的是 dist，
  // 那里 `/` 由 rootAppCopyPlugin 产出的 index.html（去掉 noindex 的副本）承接，不能再重写
  const rewrite = (reqUrl: string | undefined, isDev: boolean): string | null => {
    if (!reqUrl) return null
    const q = reqUrl.indexOf('?')
    const path = q === -1 ? reqUrl : reqUrl.slice(0, q)
    const rest = q === -1 ? '' : reqUrl.slice(q)
    if (isDev && (path === '/' || path === '/index.html')) return '/app.html' + rest
    if (path === '/app' || path === '/app/') return '/app.html' + rest
    if (path === '/about' || path === '/about/') return '/about.html' + rest
    if (path.startsWith('/s/')) return '/app.html' + rest
    return null
  };
  const makeMiddleware = (isDev: boolean) => (req: { url?: string }, _res: unknown, next: () => void) => {
    const rewritten = rewrite(req.url, isDev)
    if (rewritten) req.url = rewritten
    next();
  };
  return {
    name: 'mpa-app-alias',
    configureServer(server) { server.middlewares.use(makeMiddleware(true)) },
    configurePreviewServer(server) { server.middlewares.use(makeMiddleware(false)) },
  };
}
