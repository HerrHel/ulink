'use strict'

// 旧客户端不传长度。按 UTF-16 字符数与客户端 slice 保持一致。
const MAX_CHARS = 30000
async function readPrefix(body, requested) {
  if (!body) return ''
  const limit = Number.isSafeInteger(requested) && requested > 0
    ? Math.min(requested, MAX_CHARS) : MAX_CHARS
  const decoder = new TextDecoder()
  let text = ''
  // Node fetch 的 ReadableStream 在提前退出循环时会取消底层读取。
  for await (const chunk of body) {
    text += decoder.decode(chunk, { stream: true })
    if (text.length >= limit) break
  }
  if (text.length < limit) text += decoder.decode()
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
}

module.exports = { readPrefix }
