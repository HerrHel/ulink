/**
 * 导入前先拉云端：拉不到时清单带提示，点「重试」重新拉取后再给一次清单
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ pull: vi.fn(), offline: [] as boolean[] }))
vi.mock('../../lib/toast.js', () => ({ toast: vi.fn(), toastWithAction: vi.fn() }))
vi.mock('../../stores/app.js', () => ({ saveAppData: vi.fn(async () => true), debouncedSaveAppData: vi.fn() }))
vi.mock('../../lib/dataOwner.js', async o => ({ ...await o<object>(), getDataOwner: () => 'u1' }))
vi.mock('../../composables/domain/syncPull.js', () => ({ pullChanges: h.pull }))
vi.mock('../../composables/domain/syncRemotePort.js', () => ({
  getSyncRemotePort: () => ({ selectGraveyardIds: async () => ({ data: [], error: null }) }),
}))
vi.mock('../../stores/importPreview.js', () => ({
  askImportPreview: vi.fn(async (req: { offline?: boolean; describe: (m: string) => { signature: string } }) => {
    h.offline.push(!!req.offline)
    return { folderMode: 'folders', restore: [], signature: req.describe('folders').signature, retry: !!req.offline }
  }),
}))

import { previewAndImport } from '../../composables/domain/useDataIO.js'
import { useDataStore } from '../../stores/data.js'

const data = {
  bookmarks: [{ id: 'a', title: 'a', url: 'https://a.example/', categoryId: 'uncategorized', order: 0 }],
}
const run = () => previewAndImport({ title: 'a.json', source: '备份', build: () => structuredClone(data) as never })

describe('导入前先拉云端', () => {
  beforeEach(() => { h.pull.mockReset(); h.offline.length = 0 })

  it('拉到了：直接按最新数据出清单', async () => {
    h.pull.mockResolvedValue(true)
    await run()
    expect(h.offline).toEqual([false])
    expect(useDataStore().bookmarkMap.a).toBeTruthy()
  })

  it('第一次拉不到，重试成功后再确认', async () => {
    h.pull.mockResolvedValueOnce(false).mockResolvedValue(true)
    await run()
    expect(h.offline).toEqual([true, false])
    expect(h.pull).toHaveBeenCalledTimes(2)
  })
})
