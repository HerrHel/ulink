/**
 * functions/api/read-page.ts — Pages Functions 薄壳（海外中转读取）
 *
 * 逻辑在 `functions/_lib/probe-read.ts`；由 `scripts/build-probe-pages.mjs` 打包成
 * `probe-pages/functions/api/read-page.js`，随 ulink-probe 项目一起部署。
 */
import { handleRead } from '../_lib/probe-read.js'

export async function onRequest(context: {
  request: Request
  env?: { PROBE_SHARED_SECRET?: string; JINA_API_KEY?: string }
}): Promise<Response> {
  return handleRead(context.request, {
    signatureSecret: context.env?.PROBE_SHARED_SECRET ?? '',
    jinaApiKey: context.env?.JINA_API_KEY,
  })
}
