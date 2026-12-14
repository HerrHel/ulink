/**
 * 生成云函数目录里「由 TS 真源派生」的 JS 文件
 *
 * 目前只有一处：
 *   cloudbase/_shared/ssrf-guard.ts（真源目录 cloudbase/_shared/，2026-11-29 自 supabase/functions/ 迁入）
 *     → cloudbase/functions/check-link/ssrf-guard.js
 *
 * 为什么不是手抄一份：ssrf-guard 是 SSRF 防御的唯一真源，53 个单测覆盖的是 TS 那份；
 * 手抄 JS 迟早会和真源漂移（历史上内联镜像就出过这个问题，见 P2-6）。esbuild 只做
 * 类型剥离 + CJS 打包，不改逻辑。
 *
 * 用法: node scripts/build-fn-assets.mjs
 */
import { buildSync } from 'esbuild'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'

const JOBS = [
  // kb-api：开放 API + 远程 MCP 核心（含 searchCore 检索内核，docs/MCP_OPEN_API_DESIGN.md §2）
  {
    from: 'cloudbase/_shared/kb-core.ts',
    to: 'cloudbase/functions/kb-api/kb-core.js',
  },
  {
    from: 'cloudbase/_shared/ssrf-guard.ts',
    to: 'cloudbase/functions/check-link/ssrf-guard.js',
  },
  // jina-proxy 复用 ssrf-guard 的 CORS + video-adapters 的 URL/DNS 校验（真源同上）
  {
    from: 'cloudbase/_shared/ssrf-guard.ts',
    to: 'cloudbase/functions/jina-proxy/ssrf-guard.js',
  },
  // jina-proxy 必须鉴权（转发第三方抓取服务，匿名开放会沦为免费代理）
  {
    from: 'cloudbase/_shared/cb-auth.ts',
    to: 'cloudbase/functions/jina-proxy/cb-auth.js',
  },
  {
    from: 'cloudbase/_shared/ssrf-guard.ts',
    to: 'cloudbase/functions/extract-video/ssrf-guard.js',
  },
  {
    from: 'cloudbase/_shared/video-adapters.ts',
    to: 'cloudbase/functions/extract-video/video-adapters.js',
  },
  {
    from: 'cloudbase/_shared/video-adapters.ts',
    to: 'cloudbase/functions/jina-proxy/video-adapters.js',
  },
  // extract-video 日配额需要识别调用者 uid（与 mimo-chat/share-admin 同一鉴权真源）
  {
    from: 'cloudbase/_shared/cb-auth.ts',
    to: 'cloudbase/functions/extract-video/cb-auth.js',
  },
  {
    from: 'cloudbase/_shared/mimo-guard.ts',
    to: 'cloudbase/functions/mimo-chat/mimo-guard.js',
  },
  // 按一次提问计次（同一 X-Ulink-Turn-Id 的改写 / 主对话 / 续轮只扣一次）
  {
    from: 'cloudbase/_shared/turn-billing.ts',
    to: 'cloudbase/functions/mimo-chat/turn-billing.js',
  },
  // CloudBase 令牌校验（云函数侧换 uid）——真源一份，派生到每个需要鉴权的函数
  {
    from: 'cloudbase/_shared/cb-auth.ts',
    to: 'cloudbase/functions/mimo-chat/cb-auth.js',
  },
  // check-link：海外复核的探针签名（真源 functions/_lib/probe-sign.ts，与 CF Pages 探针共用）
  {
    from: 'functions/_lib/probe-sign.ts',
    to: 'cloudbase/functions/check-link/probe-sign.js',
  },
  // check-link：可选鉴权（带 token 才按用户执行 linkcheck.daily，匿名仍走 IP 限流）
  {
    from: 'cloudbase/_shared/cb-auth.ts',
    to: 'cloudbase/functions/check-link/cb-auth.js',
  },
  // 分享 SSR 渲染核（零依赖纯函数；样式 share-render-styles.ts、前端脚本 share-render-client.ts 由 bundle 打进单文件）
  {
    from: 'functions/_lib/share-render.ts',
    to: 'cloudbase/functions/share-ssr/share-render.js',
  },
  // 分享访问密码：哈希 / 票据签名（云函数侧验密用）
  {
    from: 'cloudbase/_shared/share-lock.ts',
    to: 'cloudbase/functions/share-ssr/share-lock.js',
  },
  // share-admin（设置密码）复用同一套鉴权与哈希实现
  {
    from: 'cloudbase/_shared/cb-auth.ts',
    to: 'cloudbase/functions/share-admin/cb-auth.js',
  },
  {
    from: 'cloudbase/_shared/share-lock.ts',
    to: 'cloudbase/functions/share-admin/share-lock.js',
  },
  // account（注销）复用同一套鉴权实现
  {
    from: 'cloudbase/_shared/cb-auth.ts',
    to: 'cloudbase/functions/account/cb-auth.js',
  },
  // redeem（兑换码核销）同样需要验签
  {
    from: 'cloudbase/_shared/cb-auth.ts',
    to: 'cloudbase/functions/redeem/cb-auth.js',
  },
  // pay（支付回调 / 查单）涉及资损，验签实现必须与真源同步
  {
    from: 'cloudbase/_shared/cb-auth.ts',
    to: 'cloudbase/functions/pay/cb-auth.js',
  },
  // 2026-11-09：CF Pages 退役后把 /api/ai-candidates 与 /api/extract-metadata
  // 迁到 CloudBase 云函数 ai-api。这里只派生 handler（TS→CJS），
  // Node 适配层见 cloudbase/functions/ai-api/index.js（手写，不派生）。
  {
    from: 'functions/api/ai-candidates.ts',
    to: 'cloudbase/functions/ai-api/ai-candidates.js',
  },
  {
    from: 'functions/api/extract-metadata.ts',
    to: 'cloudbase/functions/ai-api/extract-metadata.js',
  },
  // 2026-11-21：ai-api 按套餐放行大模型能力（AI 为 PRO 专属 + 免费终身试用），需要验签取 uid
  {
    from: 'cloudbase/_shared/cb-auth.ts',
    to: 'cloudbase/functions/ai-api/cb-auth.js',
  },
  // 2026-11-29：HTTP 中间件收口（CORS 白名单 / sendJson / 读 body / consume_rate_limit fail-closed 判定），
  // 原先 account / redeem / share-admin / pay 各手抄一份
  ...['account', 'redeem', 'share-admin', 'pay'].map((fn) => ({
    from: 'cloudbase/_shared/http-kit.ts',
    to: `cloudbase/functions/${fn}/http-kit.js`,
  })),
  // 2026-11-30：身份分层 + 分池全局桶（P-2，abuse-guard 雏形，见 docs/CSP_ANTIABUSE_DESIGN.md）
  ...['check-link', 'ai-api'].map((fn) => ({
    from: 'cloudbase/_shared/tier-gate.ts',
    to: `cloudbase/functions/${fn}/tier-gate.js`,
  })),
  // 2026-11-30 P1：PoW 原语上移为共享真源（send-feedback 原手写 pow.js 改为派生），
  // 匿名通行证 abuse-guard 由 account 签发（pass_challenge / pass_redeem）
  {
    from: 'cloudbase/_shared/pow.ts',
    to: 'cloudbase/functions/send-feedback/pow.js',
  },
  {
    from: 'cloudbase/_shared/abuse-guard.ts',
    to: 'cloudbase/functions/account/abuse-guard.js',
  },
  // extract-video：同样接入分池全局桶与匿名通行证
  {
    from: 'cloudbase/_shared/abuse-guard.ts',
    to: 'cloudbase/functions/extract-video/abuse-guard.js',
  },
  // share-ssr：分享密码门免费尝试用完后改为要求 share-pass 通行证（P-4）
  {
    from: 'cloudbase/_shared/abuse-guard.ts',
    to: 'cloudbase/functions/share-ssr/abuse-guard.js',
  },
  {
    from: 'cloudbase/_shared/tier-gate.ts',
    to: 'cloudbase/functions/extract-video/tier-gate.js',
  },
  {
    from: 'cloudbase/_shared/tier-gate.ts',
    to: 'cloudbase/functions/account/tier-gate.js',
  },
  // 2026-12-01：全局日预算与客户端 IP 弱信号收口（docs/CSP_ANTIABUSE_DESIGN.md §4.5 / D-5）
  {
    from: 'cloudbase/_shared/daily-budget.ts',
    to: 'cloudbase/functions/check-link/daily-budget.js',
  },
  {
    from: 'cloudbase/_shared/daily-budget.ts',
    to: 'cloudbase/functions/extract-video/daily-budget.js',
  },
  {
    from: 'cloudbase/_shared/daily-budget.ts',
    to: 'cloudbase/functions/ai-api/daily-budget.js',
  },
  {
    from: 'cloudbase/_shared/daily-budget.ts',
    to: 'cloudbase/functions/mimo-chat/daily-budget.js',
  },
  {
    from: 'cloudbase/_shared/daily-budget.ts',
    to: 'cloudbase/functions/jina-proxy/daily-budget.js',
  },
  {
    from: 'cloudbase/_shared/weak-ip.ts',
    to: 'cloudbase/functions/extract-video/weak-ip.js',
  },
  {
    from: 'cloudbase/_shared/weak-ip.ts',
    to: 'cloudbase/functions/send-feedback/weak-ip.js',
  },
  {
    from: 'cloudbase/_shared/weak-ip.ts',
    to: 'cloudbase/functions/share-ssr/weak-ip.js',
  },
  // 支付请求/响应契约：前端 usePayment 直接 import 同一份 TS
  {
    from: 'src/contracts/pay.ts',
    to: 'cloudbase/functions/pay/pay-contract.js',
  },
]

// 纯数据文件复制（无类型剥离）：视频平台域名清单的单一真源 = src/config/videoPlatforms.json
// worker（Python）运行时读同目录的 video-platforms.json；客户端与云函数直接 import/内联 JSON。
const COPY_JOBS = [
  {
    from: 'src/config/videoPlatforms.json',
    to: 'scripts/video-worker/video-platforms.json',
  },
  {
    from: 'src/config/videoPlatforms.json',
    to: 'cloudbase/functions/extract-video/video-platforms.json',
  },
]

const HEADER = '// 本文件由 scripts/build-fn-assets.mjs 从 %FROM% 生成，请勿手改\n'

// 用 esbuild 的 JS API（buildSync）而不是 `node node_modules/esbuild/bin/esbuild`：
// 该 bin 在 Windows 上是 JS shim、在 Linux 上是 ELF 原生二进制，
// 用 node 执行会在 CI 上直接 SyntaxError（2026-11-09 实际踩到）。
// JS API 跨平台一致，也不依赖 npx 的临时下载。

// 生成计数：结尾汇总打印，便于 CI 日志快速确认本轮实际生成了多少派生资产。
let generated = 0

for (const job of JOBS) {
  const src = resolve(job.from)
  const out = resolve(job.to)
  if (!existsSync(src)) {
    // CI 用 `node build-fn-assets.mjs && git diff --exit-code` 做派生资产漂移守卫：
    // 源缺失若 continue 静默跳过，对应派生 JS 会缺文件却仍绿灯，部署到半成品。
    // 因此硬失败，逼出真源路径错误 / 误删。
    console.error(`✖ 找不到源 ${job.from}（目标 ${job.to}），拒绝静默跳过`)
    process.exit(1)
  }
  // bundle：真源里的相对 import（如 video-adapters.ts → ../check-link/ssrf-guard.ts）
  // 必须打进单文件——云函数目录是独立部署单元，运行时不存在跨目录的 .ts 依赖。
  buildSync({
    entryPoints: [src],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: out,
    logLevel: 'silent',
  })
  const body = readFileSync(out, 'utf8')
  const header = HEADER.replace('%FROM%', job.from)
  if (!body.startsWith('// 本文件由')) {
    writeFileSync(out, header + body, 'utf8')
  }
  console.log(`✔ ${job.to} ← ${job.from}`)
  generated++
}

// 纯数据文件：原样复制（不包 header，保持合法 JSON）
for (const job of COPY_JOBS) {
  const src = resolve(job.from)
  const out = resolve(job.to)
  if (!existsSync(src)) {
    // CI 用 `node build-fn-assets.mjs && git diff --exit-code` 做派生资产漂移守卫：
    // 源缺失若 continue 静默跳过，对应派生 JS 会缺文件却仍绿灯，部署到半成品。
    // 因此硬失败，逼出真源路径错误 / 误删。
    console.error(`✖ 找不到源 ${job.from}（目标 ${job.to}），拒绝静默跳过`)
    process.exit(1)
  }
  const body = readFileSync(src, 'utf8')
  writeFileSync(out, body, 'utf8')
  console.log(`✔ ${job.to} ← ${job.from}（数据文件复制）`)
  generated++
}

// CI 日志汇总：数量异常（如 0）一眼可见，配合前面的 git diff 守卫定位漂移/缺源。
console.log(`生成完成：共 ${generated} 个派生资产`)
