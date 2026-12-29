/**
 * 网页读取兜底（平台适配器拿不到内容时走这里）：直接抓视频网页并提取标题 / 描述 / 正文。
 *
 * 原先转发 r.jina.ai，上海机房连不上它。page-fetch.js / page-text.js 与 read-page 函数
 * 是同一份（含 SSRF 防护），改动请两边一起改，单测会比对。
 *
 * 单独的超时：视频页体积大，沿用适配器的 12 秒偏紧。
 * 失败必须打日志：线上只回给用户一句话，没有这行就分不清是超时、连不上还是被对方拒绝。
 */
const { fetchPage, PageError } = require('./page-fetch.js')
const { pageToText } = require('./page-text.js')

const READER_DEFAULT_TIMEOUT_MS = 15000

/** 返回 { ok:true, text } 或 { ok:false, error }（error 是给用户看的话） */
async function readPageText(url, { signal, timeoutMs = READER_DEFAULT_TIMEOUT_MS, fetchImpl = fetchPage, log = console.error } = {}) {
  const startedAt = Date.now()
  const fail = (error, detail) => {
    log('[extract-video] page fallback failed:', JSON.stringify({ url, ms: Date.now() - startedAt, ...detail }))
    return { ok: false, error }
  }
  const timeout = AbortSignal.timeout(timeoutMs)
  try {
    const page = await fetchImpl(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    const text = pageToText(page)
    if (!text) return fail('页面读取失败 (内容为空)', { empty: true })
    return { ok: true, text }
  } catch (e) {
    if (e instanceof PageError) return fail(e.message, { status: e.status })
    return fail('页面读取超时或网络异常', {
      error: (e && e.name) || 'Error',
      message: (e && e.message) || String(e),
      cause: (e && (e.code || (e.cause && (e.cause.code || e.cause.message)))) || null,
    })
  }
}

module.exports = { readPageText, READER_DEFAULT_TIMEOUT_MS }
