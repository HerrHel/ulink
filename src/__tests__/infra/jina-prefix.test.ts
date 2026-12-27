import { createRequire } from 'node:module'
import { ReadableStream } from 'node:stream/web'
import { describe, expect, it, vi } from 'vitest'

const { readPrefix } = createRequire(import.meta.url)('../../../cloudbase/functions/jina-proxy/read-prefix.js')

describe('网页代理流式截取', () => {
  it('跨块解码中文，达到上限即取消未读部分', async () => {
    const cancel = vi.fn()
    const bytes = new TextEncoder().encode('与链🌏更多')
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(bytes.slice(0, 2))
        c.enqueue(bytes.slice(2))
      },
      cancel,
    })
    expect(await readPrefix(stream, 3)).toBe('与链')
    expect(cancel).toHaveBeenCalledOnce()
  })

  it.each([undefined, -1, 1000000, '100'])('忽略无效或过大的上限 %s', async limit => {
    const response = new Response('x'.repeat(40000))
    expect(await readPrefix(response.body, limit)).toHaveLength(30000)
  })
})
