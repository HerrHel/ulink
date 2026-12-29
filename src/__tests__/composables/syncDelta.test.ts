import { expect, it, vi } from 'vitest'
import { createSyncTraffic } from '../../composables/domain/syncTraffic'
import type { SyncRemotePort } from '../../composables/domain/syncPortCore'
import type { RdbClient } from '../../lib/cloudbase'

function setup() {
  const rpc = vi.fn()
  const selectSince = vi.fn().mockResolvedValue({ data: [], error: null })
  const port = { selectSince } as unknown as SyncRemotePort
  const { delta } = createSyncTraffic()
  const pull = (uid = 'a') => delta({ rpc } as unknown as RdbClient, port, ['bookmarks', 'categories'], uid, 1.5)
  return { rpc, selectSince, port, pull }
}

const row = { id: '1', user_id: 'a', updated_at: new Date(1).toISOString() }
const batch = { owner: 'a', tag: 'x', bookmarks: [row], categories: [] }

it('同一账号重放未改动的窗口，不受上次合并污染，换账号不复用标签', async () => {
  const { rpc, pull } = setup()
  rpc.mockResolvedValueOnce({ data: structuredClone(batch) }).mockResolvedValue({ data: { owner: 'a', unchanged: 'x' } })
  const first = await pull()
  first[0].data?.pop()
  expect((await pull())[0].data).toEqual([row])
  expect(rpc.mock.calls[1][1].p_known).toBe('x')
  await expect(pull('b')).rejects.toThrow()
  expect(rpc.mock.calls[2][1].p_known).toBeNull()
})

it('只对超限表分页，下一次相同窗口仍须读取该表', async () => {
  const { rpc, pull, selectSince, port } = setup()
  rpc.mockResolvedValueOnce({ data: { ...batch, categories: null } }).mockResolvedValue({ data: { owner: 'a', unchanged: 'x' } })
  await pull()
  await pull()
  expect(selectSince).toHaveBeenCalledTimes(2)
  expect(selectSince).toHaveBeenCalledWith('categories', 'a', 1.5)
  expect(port.slowPoll).toBe(true)
})

it('缺失函数回退旧接口，限流、数据不完整和账号错配均不追加请求', async () => {
  const { rpc, pull, selectSince } = setup()
  for (const result of [
    { error: { code: '429', message: 'busy' } }, { data: { owner: 'a', unchanged: 'x' } },
    { data: { ...batch, categories: undefined } }, { data: { ...batch, bookmarks: [row, row] } },
    { data: { ...batch, bookmarks: [{ ...row, user_id: 'b' }] } },
  ]) {
    rpc.mockResolvedValueOnce(result)
    await expect(pull()).rejects.toThrow()
  }
  expect(selectSince).not.toHaveBeenCalled()
  rpc.mockResolvedValueOnce({ error: { code: 'PGRST202' } })
  await pull()
  await pull()
  expect(selectSince).toHaveBeenCalledTimes(4)
  expect(rpc).toHaveBeenCalledTimes(6)
})
