/** 新版本刷新：AI 处理期间推迟，结束后再刷 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const flush = vi.hoisted(() => vi.fn(async () => true))
vi.mock('../../stores/app.js', () => ({ flushSaveAppData: flush }))
vi.mock('../../lib/dataReady.js', () => ({ whenDataReady: async () => {} }))

import { refreshWhenSafe } from '../../lib/safeRefresh.js'
import { holdReload } from '../../lib/chunkLoadRecovery.js'

const reload = vi.fn()

describe('refreshWhenSafe', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    reload.mockReset()
    flush.mockReset().mockResolvedValue(true)
    document.body.innerHTML = ''
  })
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

  it('空闲时直接刷新', async () => {
    await refreshWhenSafe(reload)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it.each(['成功', '失败'])('AI 处理期间不刷新，处理%s后刷新一次', async (how) => {
    let settle!: () => void
    const work = holdReload(() => new Promise<void>((ok, no) => { settle = how === '成功' ? ok : () => no(new Error('x')) })).catch(() => {})
    await refreshWhenSafe(reload)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reload).not.toHaveBeenCalled()
    settle()
    await work
    await vi.advanceTimersByTimeAsync(5000)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('写盘期间才开始提问：同样推迟，结束后仍会刷新', async () => {
    let settle!: () => void
    let work!: Promise<void>
    flush.mockImplementationOnce(async () => {
      work = holdReload(() => new Promise<void>((ok) => { settle = ok }))
      return true
    })
    await refreshWhenSafe(reload)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(reload).not.toHaveBeenCalled()
    settle()
    await work
    await vi.advanceTimersByTimeAsync(2000)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('有未发送的 AI 附件时不刷新；写盘失败时保留页面', async () => {
    document.body.innerHTML = '<div class="ai-attach-pill"></div>'
    await refreshWhenSafe(reload)
    expect(flush).not.toHaveBeenCalled()
    document.body.innerHTML = ''
    flush.mockResolvedValue(false)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(flush).toHaveBeenCalledTimes(1)
    expect(reload).not.toHaveBeenCalled()
  })
})
