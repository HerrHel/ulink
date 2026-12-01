import type { Plugin } from 'vite';

/* ── 安全 & 缓存 HTTP 响应头 ── */
export const securityHeaders: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  // S4 短期项：生产 script-src 移除 'unsafe-inline'。
  // 前提已核实：构建产物内无可执行内联 <script>、无原生内联事件（index.html 的
  // 字体 preload onload= 与 main.ts 白屏兜底 onclick= 已改造为非内联形式），
  // PWA SW 注册走外部 /registerSW.js。style-src 仍保留 'unsafe-inline'（Vue 运行
  // 时注入的组件样式 + TipTap 编辑器内联 style 依赖，移除需更大改造，列入中期）。
  //
  // SEC-05 / connect-src 权衡（有意放宽，勿在未改死链策略前收窄）：
  // - 生产 `connect-src 'self' https:` 允许任意 https fetch。
  //   （2026-11-30 Supabase 退役 D2：去掉了原先的 `wss://*.supabase.co`——Realtime 已删除，
  //    前端不再有任何 WebSocket 连接；dev HMR 的同源 ws 由 'self' 覆盖。）
  // - 原因：客户端死链检查 `checkDirect` 用 no-cors 直连用户书签 URL（任意域名），
  //   以及 favicon/部分外部资源；若改为仅云函数代检，才可把 connect-src
  //   收到 self + CloudBase 网关 / 海外探针主机。当前产品选择：弱外泄纵深换本地可达性探测。
  // - XSS 主防线是 script-src 'self'（无 unsafe-inline）；connect 宽只在脚本已失陷时
  //   放大数据外泄面。收紧前先统一死链走 Edge、去掉浏览器直连任意 URL。
  // L1：已记录架构取舍，死链改走 Edge 后收窄 connect-src（去掉 https: 通配）。
  // 勿在未改 checkDirect 前私自收紧，否则死链检测失效。
  // 收窄路线（死链服务端化 → 无可信 IP 防刷 → Report-Only 灰度 → enforce）见 docs/CSP_ANTIABUSE_DESIGN.md。
  // worker-src 'self' blob:：Vite dev/preview client 断线重连时用 blob Worker 做
  // 心跳 ping（waitForSuccessfulPing），未显式声明 worker-src 时回退 script-src
  // （无 blob:）会拦截 → HMR 无法自动恢复。blob worker 脚本源自页面自身同源 JS，
  // 风险可控。生产部署（GitHub Pages 不带 CSP 头）不受影响。
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "frame-src 'self'",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "connect-src 'self' https:",
    // 字体已自托管（public/fonts/gf/，scripts/selfhost-google-fonts.mjs），不再放行 Google Fonts
    "font-src 'self'",
    // 浏览器扩展侧边栏以 iframe 嵌入 /app?mode=panel（见 src/lib/extPanel.ts）。dev/preview 放行整个
    // 扩展 scheme，便于本地加载未打包扩展（ID 随机）调试；生产由 edge-headers 只放行商店扩展 ID。
    "frame-ancestors 'self' chrome-extension: moz-extension:",
    "form-action 'self'",
    "base-uri 'self'",
  ].join('; '),
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

/**
 * 生产安全头的仓库内降级方案（2026-10-31）。
 *
 * 背景：CloudBase 静态托管**不支持自定义响应头**（控制台安全配置只有防盗链 / IP 黑白名单），
 * `public/_headers` 只对 Cloudflare Pages 生效；主站 2026-10-28 切到 CloudBase 后，
 * CSP / X-Content-Type-Options / Referrer-Policy 在线上全部消失（实测 ulink.ren 无这些头）。
 *
 * 这里把 CSP（剔除 meta 不支持的 frame-ancestors）与 Referrer-Policy 以 `<meta>` 注入
 * 生产构建的两个 HTML 入口，作为**可版本化、可 CI 校验**的最小防线；dev/preview 仍走
 * headersPlugin 的真实响应头。残留缺口（XCTO、frame-ancestors 防点击劫持）见 docs/TECH_DEBT.md，
 * 需要在云开发控制台/支持工单层面补齐。
 */
export function securityMetaPlugin(): Plugin {
  const csp = securityHeaders['Content-Security-Policy']
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('frame-ancestors'))
    .join('; ')
  return {
    name: 'security-meta',
    apply: 'build',
    transformIndexHtml(html) {
      return {
        html,
        tags: [
          { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: csp }, injectTo: 'head-prepend' },
          { tag: 'meta', attrs: { name: 'referrer', content: securityHeaders['Referrer-Policy'] }, injectTo: 'head-prepend' },
        ],
      }
    },
  }
}

/** Vite 插件：为 dev / preview 服务器注入安全 & 缓存头 */
export function headersPlugin(): Plugin {
  return {
    name: 'custom-headers',
    configureServer(server) {
      server.middlewares.use((_req, res, next) => {
        // Dev 环境下放宽 script-src 以支持 HMR
        const devCSP = [
          "default-src 'self'",
          "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
          "frame-src 'self'",
          // HMR 断线重连的 blob Worker 心跳（waitForSuccessfulPing）必须放行 blob:
          "worker-src 'self' blob:",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: https:",
          "connect-src 'self' ws: wss: https:",
          "font-src 'self' data:",
          "frame-ancestors 'self' chrome-extension: moz-extension:",
          "form-action 'self'",
          "base-uri 'self'",
        ].join('; ')
        res.setHeader('Content-Security-Policy', devCSP)
        Object.entries(securityHeaders).forEach(([k, v]) => {
          if (k !== 'Content-Security-Policy') res.setHeader(k, v)
        })
        next();
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        Object.entries(securityHeaders).forEach(([k, v]) => res.setHeader(k, v));
        const url = (req.url || '').split('?')[0];
        // #51：SW 与 PWA 注册脚本必须 no-cache，不能套下面「一年 immutable」的静态资源规则。
        // sw.js 文件名固定、靠字节比对更新；注册脚本由 `virtual:pwa-register` 生成，构建期
        // 落在 /assets/virtual_pwa-register-*.js（兼容旧的 /registerSW.js 形态）。给它们下发
        // 一年 immutable 会与 public/_headers 里 sw.js 的 no-cache 直接矛盾，导致 SW 永不更新。
        const isSwOrRegisterScript =
          /(?:^|\/)sw\.js$/i.test(url) ||
          /registerSW(?:-[^/]*)?\.js$/i.test(url) ||
          /virtual_pwa-register[^/]*\.js$/i.test(url);
        if (/\.html?$/.test(url) || url === '/') {
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
        } else if (isSwOrRegisterScript) {
          res.setHeader('Cache-Control', 'no-cache');
        } else if (/\.(js|css|svg|woff2|png|jpg|ico)$/.test(url)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
        next();
      });
    },
  };
}
