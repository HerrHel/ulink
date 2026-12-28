/**
 * r.jina.ai 通用网页读取兜底（平台适配器拿不到内容时走这里）。
 *
 * 单独的超时：匿名通道读视频页实测常需 7～20 秒，沿用适配器的 12 秒会把能读到的也掐掉。
 * 失败必须打日志：线上只回给用户一句话，没有这行就分不清是超时、连不上还是被对方拒绝。
 */
const READER_DEFAULT_TIMEOUT_MS = 30000

/** 返回 { ok:true, text } 或 { ok:false, error }（error 是给用户看的话） */
async function readPageText(url, { signal, timeoutMs = READER_DEFAULT_TIMEOUT_MS, fetchImpl = fetch, log = console.error } = {}) {
  const startedAt = Date.now()
  const fail = (error, detail) => {
    log('[extract-video] jina fallback failed:', JSON.stringify({ url, ms: Date.now() - startedAt, ...detail }))
    return { ok: false, error }
  }
  const timeout = AbortSignal.timeout(timeoutMs)
  try {
    const res = await fetchImpl('https://r.jina.ai/' + url, {
      headers: { Accept: 'text/markdown, text/plain, */*', 'X-No-Cache': 'true' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!res.ok) return fail('页面读取失败 (HTTP ' + res.status + ')', { status: res.status })
    const text = await res.text()
    if (!text || !text.trim()) return fail('页面读取失败 (内容为空)', { status: res.status, empty: true })
    return { ok: true, text }
  } catch (e) {
    const cause = e && e.cause
    return fail('页面读取超时或网络异常', {
      error: (e && e.name) || 'Error',
      message: (e && e.message) || String(e),
      cause: (cause && (cause.code || cause.message)) || null,
    })
  }
}

module.exports = { readPageText, READER_DEFAULT_TIMEOUT_MS }
