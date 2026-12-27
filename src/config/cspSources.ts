/**
 * cspSources.ts — CSP connect-src 白名单（唯一真源；2026-12-01，docs/CSP_ANTIABUSE_DESIGN.md §5）
 *
 * 独立、无依赖、不读 import.meta.env：同时被构建配置（build/plugins/securityHeaders.ts，Node 侧）
 * 与浏览器代码（违规遥测）引用。
 *
 * 为什么能收窄：死链检测已全部改走服务端（check-link），海外探针由服务端签名调用，
 * 浏览器不再直连任何书签 URL；剩下的跨源连接只有 CloudBase SDK。
 * 主机清单来自对 @cloudbase/js-sdk 构建产物的静态分析（2026-12-01，v3.10.x）：
 *   - GATEWAY：`https://<env>.api.tcloudbasegateway.com/v1`（数据库 / 认证 / 存储元数据 / 模型）
 *   - CLOUD_API / 认证 apiOrigin：`https://<env>.<region>.tcb-api.tencentcloudapi.com`
 *   - 存储上传：SDK 先取 getUploadMetadata 再直传服务端返回的 uploadUrl（COS 或 CloudBase 存储域）
 * 新增浏览器直连第三方之前必须先改这里，否则会被 CSP 拦截（页面内遥测会上报违规，见 lib/cspTelemetry.ts）。
 */
export const CSP_CONNECT_SOURCES: readonly string[] = [
  "'self'",
  // 云函数基址（VITE_CLOUDBASE_FN_BASE）：生产同域 ulink.ren；e2e dev 形态用 test.ulink.ren；
  // 静态托管默认域访问时云函数仍走 ulink.ren
  'https://ulink.ren',
  'https://*.ulink.ren',
  // CloudBase SDK
  'https://*.api.tcloudbasegateway.com',
  'https://*.tcb-api.tencentcloudapi.com',
  // 存储直传（uploadUrl 由服务端签发）
  'https://*.myqcloud.com',
  'https://*.tcb.qcloud.la',
]

/** 生产 connect-src 指令 */
export const CSP_CONNECT_DIRECTIVE = `connect-src ${CSP_CONNECT_SOURCES.join(' ')}`

/** 开发环境额外放行 HMR 的 WebSocket */
export const CSP_CONNECT_DIRECTIVE_DEV = `connect-src ${CSP_CONNECT_SOURCES.join(' ')} ws: wss:`

/** 可嵌入的页面：自身 + 支付宝官方付款码（openapi 会依次跳到 unitradeprod、excashier 等子域） */
export const CSP_FRAME_DIRECTIVE = "frame-src 'self' https://*.alipay.com"
