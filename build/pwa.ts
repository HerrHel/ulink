import type { VitePWAOptions } from 'vite-plugin-pwa';

/**
 * PWA / Service Worker 配置（2026-12-01 从 vite.config.ts 原样迁出，内容逐字未改）。
 *
 * ⚠️ SW 缓存边界（改动前务必读完下方注释）：
 * - globPatterns 只含 js/css/svg/woff2 —— HTML 与 /version.json 绝不进 precache
 *   （前者防部署后首刷命中旧版，后者是 check:prod 线上版本自检的契约）；
 * - navigateFallback 必须保持 undefined；导航走 NetworkFirst（pages-cache），排除 /s/* 分享页；
 * - 字体切片 / 宣传页素材不进 precache（globIgnores）。
 * 上述边界由 src/__tests__/infra/infra-module7-audit-fixes.test.ts 钉死。
 */
export const pwaOptions: Partial<VitePWAOptions> = {
  // #50：保持 autoUpdate，不改成 prompt（会改变产品行为）。此处只负责 SW 换代自动
  // skipWaiting，换代后的刷新及未保存编辑保护由 src/lib/appWorker.ts 统一处理。
  registerType: 'autoUpdate',
  manifest: {
    name: '与链',
    short_name: 'ulink',
    lang: 'zh-CN',
    // 合规口径：只有账号字段端到端加密，其余内容明文存储
    description: '与链（ulink）— 个人书签管理器，支持云同步；仅账号字段端到端加密，其余内容明文存储',
    theme_color: '#122E8A',
    background_color: '#F5EFEA',
    display: 'standalone',
    // 应用主体在 /app（/ 是宣传落地页）：已装 PWA 启动直达应用，不经落地页
    scope: '/',
    start_url: '/app',
    icons: [
      { src: '/logo.svg', sizes: 'any', type: 'image/svg+xml' },
      { src: '/pwa-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/pwa-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      // maskable：浅米底全出血，标志缩在安全区内，避免被系统圆形/圆角蒙版裁掉
      { src: '/pwa-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
    share_target: {
      action: '/app',
      method: 'GET',
      // GET 方法唯一合法的 enctype；显式声明可消除 Chromium 的
      // "Enctype should be set to..." manifest 警告
      enctype: 'application/x-www-form-urlencoded',
      params: {
        title: 'title',
        text: 'text',
        url: 'url',
      },
    },
  },
  workbox: {
    // 浏览器可在唤醒 SW 的同时请求页面，NetworkFirst 会直接消费预加载响应。
    navigationPreload: true,
    // HTML 不 precache：precache 旧 index.html 会让已装 PWA 的用户在部署后
    // 首刷命中旧版（autoUpdate 需等 SW 换代才切新）。改为导航请求 NetworkFirst
    // （网络优先，离线回退 pages-cache），部署后刷新即拿新 HTML —— 一次刷新即新。
    globPatterns: ['**/*.{js,css,svg,woff2}'],
    // 自托管 Google Fonts 切片（public/fonts/gf/，208 个 / ~10MB，含思源黑体与思源宋体）不进预缓存：
    // 否则每个用户安装 SW 都被强制下载全部切片。改由下方运行时 CacheFirst 按需缓存。
    // 宣传页素材（public/landing/：截图 + 标题宋体子集）只给 /about 用，应用的 SW 不必预下载
    // 检索 Worker（~330KB，内含拼音词典）只在书签达到大规模阈值时才创建，不必让所有用户预下载；
    // 离线且未缓存时 Worker 加载失败 → searchClient 自动降级为同进程引擎（其分包与拼音分包均已预缓存）。
    globIgnores: ['fonts/gf/**', 'landing/**', 'assets/search.worker-*.js'],
    // 必须显式覆盖 VitePWA 默认 navigateFallback:"index.html"——HTML 已不 precache，
    // 默认值会让 workbox 生成指向不存在 precache 条目的 NavigationRoute（SW 顶层抛错失效）。
    // 置 undefined 后导航统一走下方 NetworkFirst（网络优先 + pages-cache 离线兜底）。
    navigateFallback: undefined,
    runtimeCaching: [{
      // 导航（页面跳转/刷新）网络优先：网络返回新 HTML 并更新 pages-cache；
      // 网络失败（离线）回退最近缓存的页面。3s 内网络无响应也回退缓存（慢网保护）。
      // 排除 /s/*：分享页响应带 `Cache-Control: private, no-store`（含验密后的私密内容），
      // Workbox 的 NetworkFirst 只按 status 200 落盘、不读 Cache-Control，若不排除，
      // 已撤销/已加密码的分享会在同一浏览器残留，离线时可被回放。
      //
      // #50 白屏风险：每次部署 dist 会整目录替换，旧 hashed JS 被清理；离线回退若命中
      // 缓存里的旧 HTML，其引用的旧 hashed asset 已 404 → 白屏。旧值 7 天 + 20 条
      // 让「7 天内任意一次部署」都可能留下可回放的过期 HTML。这里保守收敛为 1 天 +
      // 10 条，把可回放窗口压到最短（不代表根除：离线且恰好跨部署仍可能白屏）。
      // 2026-11-14 补充：白屏不再只靠缩短 TTL 兜。`src/lib/chunkLoadRecovery.ts`
      // 监听 /assets/ 产物的加载失败（capture 阶段）与 Vite 的 vite:preloadError，
      // 命中时只移除明确失效的资源并刷新一次（60s 内只救一次，防刷新死循环）。
      // 这比「在 SW 里做 revision 比对」更直接：真正会在意的就是「资源拿不到 → 白屏」，
      // 而 injectManifest 自写路由的改造面远大于此。TTL 收敛仍保留，减少触发概率。
      //
      // 首次访问尚未被 SW 控制，appWorker 仅为无参数静态入口补缓存。
      urlPattern: ({ request, url }) => request.mode === 'navigate' && !url.pathname.startsWith('/s/'),
      handler: 'NetworkFirst',
      options: {
        cacheName: 'pages-cache',
        networkTimeoutSeconds: 3,
        expiration: { maxEntries: 10, maxAgeSeconds: 60 * 60 * 24 }
      }
    }, {
      // 分享页仅消费导航预加载，不写入页面缓存，避免预加载后再请求一遍。
      urlPattern: ({ request, url }) => request.mode === 'navigate' && url.pathname.startsWith('/s/'),
      handler: 'NetworkOnly'
    }, {
      urlPattern: /^https:\/\/api\.xinac\.net\/icon\//i,
      handler: 'CacheFirst',
      options: {
        cacheName: 'favicon-cache',
        // 空间耗尽时只回收可重新下载的图标，不影响应用入口与离线资源。
        expiration: { purgeOnQuotaError: true, maxEntries: 500, maxAgeSeconds: 60 * 60 * 24 * 30 }
      }
    }, {
      // 自托管字体切片（同域 /fonts/gf/*.woff2）：文件名稳定、内容不变，按需 CacheFirst
      urlPattern: ({ url }) => url.origin === self.location.origin && url.pathname.startsWith('/fonts/gf/'),
      handler: 'CacheFirst',
      options: {
        cacheName: 'selfhost-font-cache',
        expiration: { maxEntries: 120, maxAgeSeconds: 60 * 60 * 24 * 365 }
      }
    }, {
      urlPattern: /^https:\/\/(api\.fontshare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)\//i,
      handler: 'CacheFirst',
      options: {
        cacheName: 'font-cache',
        expiration: { maxEntries: 20, maxAgeSeconds: 60 * 60 * 24 * 365 }
      }
    }]
  }
};
