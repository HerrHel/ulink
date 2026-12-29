/**
 * 同步调度器分包加载失败：不刷新页面，按网络问题归类（不计入推送重试），之后能恢复。
 */
import { afterEach, expect, it, vi } from 'vitest'
import { createCloudBaseSyncPort } from '../../composables/domain/syncRemotePort.cloudbase.js'
import { classifySyncError } from '../../composables/domain/syncCircuit.js'
import type { RdbClient } from '../../lib/cloudbase.js'

const chunk = vi.hoisted(() => ({ fail: true, loads: 0 }))
vi.mock('../../lib/chunkLoadRecovery.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/chunkLoadRecovery.js')>()
  return {
    ...real,
    loadOptionalChunk: <T>(load: () => Promise<T>) => real.loadOptionalChunk(async () => {
      chunk.loads++
      if (chunk.fail) throw new TypeError('Importing a module script failed.')
      return load()
    }),
  }
})

afterEach(() => vi.restoreAllMocks())

it('失败时不发请求、归为网络错误；下一次重新加载并正常写入', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const remove = vi.fn(() => {
    const q = { eq: () => q, then: (ok: (r: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(ok) }
    return q
  })
  const port = createCloudBaseSyncPort({ from: () => ({ delete: remove }) } as unknown as RdbClient)

  const err = await port.delete('bookmarks', 'b1', 'u1').then(() => null, (e: Error) => e)
  expect(classifySyncError(err!.message)).toBe('network')
  expect(remove).not.toHaveBeenCalled()

  chunk.fail = false
  expect((await port.delete('bookmarks', 'b1', 'u1')).error).toBeNull()
  expect(remove).toHaveBeenCalledOnce()
  await port.delete('bookmarks', 'b2', 'u1')
  expect(chunk.loads).toBe(2)
})
