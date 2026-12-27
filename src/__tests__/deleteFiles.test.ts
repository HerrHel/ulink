import { describe, expect, it, vi } from 'vitest'
import { deleteFiles } from '../../cloudbase/_shared/delete-files.js'

const files = Array.from({ length: 120 }, (_, i) => `f${i}`)
const okFor = (list: string[]) => ({ fileList: list.map(() => ({ code: 'SUCCESS' })) })

describe('云存储分批删除（注销 / 每日清理共用）', () => {
  it('每批不超过 50 个，全部覆盖', async () => {
    const deleteFile = vi.fn(async ({ fileList }: { fileList: string[] }) => okFor(fileList))
    expect(await deleteFiles({ deleteFile }, files)).toEqual({ deleted: 120, error: null })
    expect(deleteFile.mock.calls.map(([a]) => a.fileList.length)).toEqual([50, 50, 20])
    expect(deleteFile.mock.calls.flatMap(([a]) => a.fileList)).toEqual(files)
  })

  it('一批抛错或返回错误码不影响其余批次，并如实上报', async () => {
    const deleteFile = vi.fn(async ({ fileList }: { fileList: string[] }) => okFor(fileList))
      .mockRejectedValueOnce(new Error('timeout'))
    expect(await deleteFiles({ deleteFile }, files)).toEqual({ deleted: 70, error: 'timeout' })
    const refused = vi.fn(async () => ({ code: 'INVALID_PARAM', message: 'too many' }))
    expect(await deleteFiles({ deleteFile: refused }, ['a'])).toEqual({ deleted: 0, error: 'INVALID_PARAM: too many' })
  })

  it('过了截止时间就停，留给每日任务', async () => {
    const deleteFile = vi.fn(async ({ fileList }: { fileList: string[] }) => okFor(fileList))
    expect(await deleteFiles({ deleteFile }, files, Date.now() - 1)).toEqual({ deleted: 0, error: null })
    expect(deleteFile).not.toHaveBeenCalled()
  })
})
