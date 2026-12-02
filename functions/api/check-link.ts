/**
 * functions/api/check-link.ts — Pages Functions 薄壳（海外探针的入口）
 *
 * 2026-12-01 起只服务 check-link 云函数的签名请求，浏览器不再直连（不再提供 CORS 预检）。
 *
 * 探测逻辑抽在 `functions/_lib/probe-core.ts`，本文件负责把它包成 Pages 的
 * handler 形态，并被 `scripts/build-probe-pages.mjs` 打包成
 * `probe-pages/functions/api/check-link.js` 部署到 Pages 项目 `ulink-probe`
 * （生产端点 `https://ulink-probe.pages.dev/api/check-link`）。
 *
 * Worker 形态（`probe-worker/`）当前不用：`*.workers.dev` 国内直连超时。
 * 两者共用同一份 probe-core，切换只改薄壳。
 */

import { handleProbe } from '../_lib/probe-core.js'
export async function onRequest(context: {
  request: Request
  env?: { PROBE_SHARED_SECRET?: string }
}): Promise<Response> {
  return handleProbe(context.request, {
    // 2026-12-01 起只接受 check-link 云函数带 HMAC 签名的请求（P-3：原 Origin 门槛可伪造、
    // 软限流跨节点不共享，等于公开的出海探测器）。密钥未配置时全部拒绝（fail-closed）。
    signatureSecret: context.env?.PROBE_SHARED_SECRET ?? '',
    // check-link 等待探针结果的上限是 4500ms，服务端必须更早收口，避免调用方放弃后白跑一次出网探测
    timeoutMs: 3500,
  })
}
