/**
 * 云函数派生文件的真源关系表与生成函数（无副作用，可被多处引用）。
 *
 * - scripts/build-fn-assets.mjs：按本表写出派生文件（CI 防漂移守卫跑的就是它）
 * - scripts/release-manifest.mjs：按本表推出「改了共享源要重新部署哪些函数」
 */
import { buildSync } from 'esbuild'

export const JOBS = [
  // 云函数互相调用的签名：maintenance 唤起 pay 对账、admin-console 发提醒
  ...['maintenance', 'pay', 'admin-console'].map((fn) => ({
    from: 'cloudbase/_shared/internal-call.ts',
    to: `cloudbase/functions/${fn}/internal-call.js`,
  })),
  // admin-console：线上管理后台的登录、取数与写操作核心（docs/ADMIN_CONSOLE.md）
  {
    from: 'cloudbase/_shared/admin-core.ts',
    to: 'cloudbase/functions/admin-console/admin-core.js',
  },
  // admin-console 的登录提醒邮件复用反馈函数的 SMTP 会话实现
  {
    from: 'cloudbase/functions/send-feedback/smtp.js',
    to: 'cloudbase/functions/admin-console/smtp.js',
  },
  // kb-api：开放 API + 远程 MCP 核心（含 searchCore 检索内核，docs/MCP_OPEN_API_DESIGN.md §2）
  {
    from: 'cloudbase/_shared/kb-core.ts',
    to: 'cloudbase/functions/kb-api/kb-core.js',
  },
  {
    from: 'cloudbase/_shared/ssrf-guard.ts',
    to: 'cloudbase/functions/check-link/ssrf-guard.js',
  },
  // read-page 复用 ssrf-guard 的 CORS 与 URL/内网校验（真源同上）
  {
    from: 'cloudbase/_shared/ssrf-guard.ts',
    to: 'cloudbase/functions/read-page/ssrf-guard.js',
  },
  // read-page 必须鉴权（代用户抓网页，匿名开放会沦为免费代理）
  {
    from: 'cloudbase/_shared/cb-auth.ts',
    to: 'cloudbase/functions/read-page/cb-auth.js',
  },
  {
    from: 'cloudbase/_shared/ssrf-guard.ts',
    to: 'cloudbase/functions/extract-video/ssrf-guard.js',
  },
  {
    from: 'cloudbase/_shared/video-adapters.ts',
    to: 'cloudbase/functions/extract-video/video-adapters.js',
  },
  // extract-video 日配额需要识别调用者 uid（与 ai-chat/share-admin 同一鉴权真源）
  {
    from: 'cloudbase/_shared/cb-auth.ts',
    to: 'cloudbase/functions/extract-video/cb-auth.js',
  },
  {
    from: 'cloudbase/_shared/chat-guard.ts',
    to: 'cloudbase/functions/ai-chat/chat-guard.js',
  },
  // 按一次提问计次（同一 X-Ulink-Turn-Id 的改写 / 主对话 / 续轮只扣一次）
  {
    from: 'cloudbase/_shared/turn-billing.ts',
    to: 'cloudbase/functions/ai-chat/turn-billing.js',
  },
  // 没成功的请求记到后台「报错」（停在哪一步、什么原因）
  {
    from: 'cloudbase/_shared/chat-failure.ts',
    to: 'cloudbase/functions/ai-chat/chat-failure.js',
  },
  // 输出计量：真实 token 数 + 用户断开时要不要退次数
  {
    from: 'cloudbase/_shared/chat-meter.ts',
    to: 'cloudbase/functions/ai-chat/chat-meter.js',
  },
  // CloudBase 令牌校验（云函数侧换 uid）——真源一份，派生到每个需要鉴权的函数
  {
    from: 'cloudbase/_shared/cb-auth.ts',
    to: 'cloudbase/functions/ai-chat/cb-auth.js',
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
  // 注销前用邮箱验证码再确认一次是本人
  {
    from: 'cloudbase/_shared/gateway-auth.ts',
    to: 'cloudbase/functions/account/gateway-auth.js',
  },
  // 反馈：登录用户提交时记下账号，供站内回信
  {
    from: 'cloudbase/_shared/cb-auth.ts',
    to: 'cloudbase/functions/send-feedback/cb-auth.js',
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
  // 分批删除云存储文件（单次上限 50）
  ...['account', 'maintenance'].map((fn) => ({
    from: 'cloudbase/_shared/delete-files.ts',
    to: `cloudbase/functions/${fn}/delete-files.js`,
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
    from: 'cloudbase/_shared/ban-check.ts',
    to: 'cloudbase/functions/ai-api/ban-check.js',
  },
  {
    from: 'cloudbase/_shared/ban-check.ts',
    to: 'cloudbase/functions/check-link/ban-check.js',
  },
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
    to: 'cloudbase/functions/ai-chat/daily-budget.js',
  },
  {
    from: 'cloudbase/_shared/daily-budget.ts',
    to: 'cloudbase/functions/read-page/daily-budget.js',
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

const HEADER = '// 本文件由 scripts/build-fn-assets.mjs 从 %FROM% 生成，请勿手改\n'

/**
 * 在内存里生成一份派生文件，不写盘。
 * inputs 是 esbuild 实际打进来的全部源文件（仓库相对路径），含间接依赖：
 * 例如改 searchCore 会影响 kb-api，只看 job.from 看不出来。
 */
export function renderFnAsset(job, root = process.cwd()) {
  const r = buildSync({
    absWorkingDir: root,
    entryPoints: [job.from],
    // bundle：真源里的相对 import（如 video-adapters.ts → ./ssrf-guard.ts）
    // 必须打进单文件——云函数目录是独立部署单元，运行时不存在跨目录的 .ts 依赖。
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: job.to,
    write: false,
    metafile: true,
    logLevel: 'silent',
  })
  const body = r.outputFiles[0].text
  return {
    code: body.startsWith('// 本文件由') ? body : HEADER.replace('%FROM%', job.from) + body,
    inputs: Object.keys(r.metafile.inputs),
  }
}
