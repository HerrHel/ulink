/**
 * r.jina.ai 通用网页读取兜底（平台适配器拿不到内容时走这里）。
 *
 * 上海机房连不上 r.jina.ai：配了海外中转（relay）就经它代取，没配才直连。
 * 失败必须打日志：线上只回给用户一句话，没有这行就分不清是超时、连不上还是被对方拒绝。
 */
const { buildSignedReadUrl, isProbeSecretUsable } = require('./probe-sign.js')

const JINA_DEFAULT_TIMEOUT_MS = 30000

/** 读到的是空壳：目标页回了错误码，或 YouTube 只给外框（标题就是站名） */
const EMPTY_SHELL = /^Warning: Target URL returned error \d{3}|^Title:\s*(-\s*)?YouTube\s*$/m

/** 返回 { ok:true, text } 或 { ok:false, error }（error 是给用户看的话） */
async function readViaJina(url, { signal, timeoutMs = JINA_DEFAULT_TIMEOUT_MS, relay, fetchImpl = fetch, log = console.error } = {}) {
  const startedAt = Date.now()
  const viaRelay = !!(relay && relay.url && isProbeSecretUsable(relay.secret))
  const fail = (error, detail) => {
    log('[extract-video] jina fallback failed:', JSON.stringify({ url, viaRelay, ms: Date.now() - startedAt, ...detail }))
    return { ok: false, error }
  }
  const httpFail = (status, from) => fail('页面读取失败 (HTTP ' + status + ')', { status, from })
  const timeout = AbortSignal.timeout(timeoutMs)
  try {
    const target = viaRelay ? await buildSignedReadUrl(relay.url, relay.secret, url) : 'https://r.jina.ai/' + url
    const res = await fetchImpl(target, {
      headers: viaRelay ? {} : { Accept: 'text/markdown, text/plain, */*', 'X-No-Cache': 'true' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!res.ok) return httpFail(res.status, viaRelay ? 'relay' : 'jina')
    let text
    if (viaRelay) {
      const body = await res.json()
      if (!body || !body.ok) return httpFail((body && body.status) || 0, 'jina')
      text = body.text
    } else {
      text = await res.text()
    }
    if (!text || !text.trim()) return fail('页面读取失败 (内容为空)', { empty: true })
    if (EMPTY_SHELL.test(text)) return fail('页面读取失败 (内容为空)', { shell: true })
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

module.exports = { readViaJina, JINA_DEFAULT_TIMEOUT_MS }
