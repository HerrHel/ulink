/** 大批量导入：动手前先出提示，确认后只算一次计划 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { previewAndImport } from '../../composables/domain/useDataIO.js'
import { askImportPreview, type PreviewRequest } from '../../stores/importPreview.js'
import * as importPlan from '../../composables/domain/importPlan.js'

const said = vi.hoisted(() => [] as string[])
vi.mock('../../lib/toast.js', () => ({
  toast: (m: string) => { said.push(m) }, toastWithAction: (m: string) => { said.push(m) },
  toastWithUndo: vi.fn(), showConfirm: vi.fn(async () => true), showChoice: vi.fn(),
}))
vi.mock('../../composables/domain/importPlan.js', async (orig) => {
  const real = await orig<typeof importPlan>()
  return { ...real, planImport: vi.fn(real.planImport) }
})

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({
  id: `big${i}`, title: `第 ${i} 条`, url: `https://big.example/${i}`, username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized',
  parentId: null, order: i, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1,
}))
const run = (n: number) => previewAndImport({ title: 'a.html', source: '浏览器', build: () => ({ categories: [], bookmarks: rows(n), customAttributes: [], siblingGroups: [] }) as never })
const plans = () => vi.mocked(importPlan.planImport).mock.calls.length

describe('大批量导入', () => {
  beforeEach(() => { said.length = 0; vi.mocked(importPlan.planImport).mockClear() })

  it('2000 条以上先提示正在导入；预览之后只再算一次，结果完整', async () => {
    const before = useDataStore().bookmarks.length
    await run(2000)
    expect(said[0]).toContain('正在导入 2000 个书签')
    expect(said[said.length - 1]).toContain('2000 个书签')
    expect(useDataStore().bookmarks).toHaveLength(before + 2000)
    expect(plans()).toBe(2)
  })

  it('少量导入不多一条提示', async () => {
    await run(20)
    expect(said).toHaveLength(1)
    expect(said[0]).not.toContain('正在导入')
  })

  it('出提示的间隙切换了空间：不写入', async () => {
    const before = useDataStore().bookmarks.length
    vi.mocked(askImportPreview).mockImplementationOnce(async (req: PreviewRequest) => {
      setTimeout(() => { useUIStore().curSpace = 'vault' })
      return { folderMode: 'folders', restore: [], signature: req.describe('folders').signature }
    })
    await run(2000)
    expect(useDataStore().bookmarks).toHaveLength(before)
  })

  it('预览期间数据变了：重新给清单，按新数据写入', async () => {
    const ds = useDataStore()
    vi.mocked(askImportPreview).mockImplementationOnce(async (req: PreviewRequest) => {
      const { signature } = req.describe('folders')
      ds.appendBookmarks([{ ...rows(1)[0], id: 'mine' }] as never)
      return { folderMode: 'folders', restore: [], signature }
    })
    await run(20)
    expect(vi.mocked(askImportPreview)).toHaveBeenLastCalledWith(expect.objectContaining({ changed: true }))
    expect(ds.bookmarks.filter(b => b.url === 'https://big.example/0').map(b => b.id)).toEqual(['mine'])
  })
})
