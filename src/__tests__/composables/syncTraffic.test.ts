import { afterEach, expect, it, vi } from 'vitest'
import { createSyncTraffic, isBusy } from '../../composables/domain/syncTraffic'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
const ok = async () => ({ error: null })

it('增量读超时只补一次，迟到的旧响应不会覆盖新缓存', async () => {
  vi.useFakeTimers()
  const gate = createSyncTraffic()
  const batch = (tag: string) => ({ data: { owner: 'u', tag, bookmarks: [] }, error: null })
  let late!: (value: ReturnType<typeof batch>) => void
  const rpc = vi.fn().mockImplementationOnce(() => new Promise(resolve => { late = resolve }))
    .mockResolvedValue(batch('new'))
  const read = () => gate.delta({ rpc } as never, {} as never, ['bookmarks'], 'u', 1)
  const request = read()
  await vi.advanceTimersByTimeAsync(17000)
  await expect(request).resolves.toEqual([{ data: [], error: null }])
  expect(rpc).toHaveBeenCalledTimes(2)
  late(batch('old'))
  await vi.advanceTimersByTimeAsync(1)
  await read()
  expect(rpc.mock.calls[2][1].p_known).toBe('new')
  expect(gate.snapshot().active).toBe(0)
})

it.each(['403 timeout', '429 timeout', 'permission denied'])('鉴权及限流不补发 %s', async message => {
  const rpc = vi.fn().mockResolvedValue({ error: { message } })
  await expect(createSyncTraffic().delta({ rpc } as never, {} as never, ['bookmarks'], 'u', 1)).rejects.toThrow(message)
  expect(rpc).toHaveBeenCalledTimes(1)
})

it('8 个并发位满时，写后确认和写入优先于后台核对，同级保持顺序', async () => {
  const gate = createSyncTraffic()
  let release!: () => void
  const start = new Promise<void>(resolve => { release = resolve })
  const all = Array.from({ length: 8 }, () => gate.run('pull', async () => { await start; return ok() }))
  const order: number[] = []
  for (const [n, kind] of (['inventory', 'pull', 'write', 'confirm', 'write'] as const).entries()) {
    all.push(gate.run(kind, async () => { order.push(n); return ok() }))
  }
  expect(gate.snapshot()).toEqual({ limit: 8, active: 8, waiting: 5 })
  release()
  await Promise.all(all)
  expect(order).toEqual([3, 2, 4, 1, 0])
  expect(gate.snapshot().active).toBe(0)
})

it('同窗过载减半一次，取消排队写入，冷却后逐步恢复', async () => {
  vi.useFakeTimers()
  const gate = createSyncTraffic()
  const busy = Array.from({ length: 8 }, () => gate.run('pull', async () => ({ error: { code: '429' } })))
  const send = vi.fn(ok)
  const pending = expect(gate.run('write', send)).rejects.toThrow('503')
  await Promise.all([...busy, pending])
  expect(gate.snapshot().limit).toBe(4)
  expect(send).not.toHaveBeenCalled()
  const recovery = Array.from({ length: 64 }, () => gate.run('confirm', send))
  await vi.advanceTimersByTimeAsync(700)
  expect(send).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(600)
  await Promise.all(recovery)
  expect(gate.snapshot()).toEqual({ limit: 8, active: 0, waiting: 0 })
  expect(isBusy(new Error('413'))).toBe(false)
})

it('慢请求降低并发，异常不泄漏位置', async () => {
  vi.useFakeTimers()
  const gate = createSyncTraffic()
  const request = gate.run('pull', async () => {
    await new Promise(resolve => setTimeout(resolve, 2200))
    return ok()
  })
  await vi.advanceTimersByTimeAsync(2200)
  await request
  expect(gate.snapshot().limit).toBe(4)
  await vi.advanceTimersByTimeAsync(300)
  await expect(gate.run('write', async () => { throw Error('broken') })).rejects.toThrow('broken')
  expect(gate.snapshot().active).toBe(0)
})
