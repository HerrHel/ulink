/**
 * chat-meter.ts — mimo-chat 输出计量：从上游响应里取真实 token 数与「是否已经给出内容」（零依赖纯逻辑）
 *
 * 旧实现按响应字节数折算 token，把每帧两三百字节的 SSE / JSON 外壳也算进去，PRO 的月度额度被多扣近百倍
 * （2026-12-26 线上账本平均每次约 7 万 token）。MiMo 默认会在流的末帧（非流式在响应体里）返回 usage，
 * 直接用它结算；流被中途掐断拿不到时，按实际收到的文字长度估算。
 */

interface Usage { prompt: number; completion: number }

/** 单行 / 非流式响应体的缓存上限：只防异常上游撑爆内存，正常响应远小于它 */
const MAX_BUFFER_CHARS = 2_000_000

export interface ChatMeter {
  push(chunk: Uint8Array): void
  /** 响应结束：处理没有换行收尾的最后一行，以及非流式响应体 */
  end(): void
  /** 收到的文字长度：思考 + 正文 + 工具调用参数 */
  readonly textChars: number
  readonly usage: Usage | null
}

export function createChatMeter(sse: boolean): ChatMeter {
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let textChars = 0
  let usage: Usage | null = null

  function consume(json: unknown): void {
    if (!json || typeof json !== 'object') return
    const data = json as {
      choices?: Array<{ delta?: Record<string, unknown>; message?: Record<string, unknown> }>
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown }
    }
    for (const choice of Array.isArray(data.choices) ? data.choices : []) {
      const part = choice?.delta || choice?.message
      if (!part) continue
      for (const v of [part.reasoning_content, part.content]) if (typeof v === 'string') textChars += v.length
      for (const call of Array.isArray(part.tool_calls) ? part.tool_calls : []) {
        const fn = call?.function
        if (typeof fn?.name === 'string') textChars += fn.name.length
        if (typeof fn?.arguments === 'string') textChars += fn.arguments.length
      }
    }
    const prompt = Number(data.usage?.prompt_tokens)
    const completion = Number(data.usage?.completion_tokens)
    if (prompt > 0 && completion >= 0) usage = { prompt, completion }
  }

  function consumeText(text: string): void {
    try { consume(JSON.parse(text)) } catch { /* 心跳 / [DONE] / 残缺帧：忽略 */ }
  }

  function consumeLine(line: string): void {
    const s = line.trim()
    if (s.startsWith('data:')) consumeText(s.slice(5))
  }

  function append(text: string): void {
    buffer += text
    if (sse) {
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) consumeLine(line)
    }
    if (buffer.length > MAX_BUFFER_CHARS) buffer = ''
  }

  return {
    push(chunk) { append(decoder.decode(chunk, { stream: true })) },
    end() {
      append(decoder.decode())
      if (sse) consumeLine(buffer)
      else consumeText(buffer)
      buffer = ''
    },
    get textChars() { return textChars },
    get usage() { return usage },
  }
}

/**
 * 本次请求结算多少 token。
 * - 有真实用量：直接用；带图片 / 音视频时输入仍用封顶估算（真实值可能远高于对用户承诺的媒体口径）。
 * - 没有（中途断开）：输入、输出都按字符数的一半估算。
 */
export function settledTokens(meter: ChatMeter | null, inChars: number, hasMedia: boolean): number {
  const estimatedInput = Math.ceil(inChars / 2)
  if (!meter) return estimatedInput
  if (!meter.usage) return Math.ceil((inChars + meter.textChars) / 2)
  return (hasMedia ? estimatedInput : meter.usage.prompt) + meter.usage.completion
}

/**
 * 请求结束后要不要退还次数。
 * 用户自己断开（点停止 / 关页面）：一个字都没收到才退；收到内容就算用掉一次——否则读完再断开等于不限次。
 * 其余按服务端结果：失败退还，成功不退。
 */
export function shouldReleaseCharge(clientAborted: boolean, textChars: number, status: number): boolean {
  return clientAborted ? textChars === 0 : status >= 400
}
