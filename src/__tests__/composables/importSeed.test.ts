import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { cloneDeep } from '../../lib/clone.js'
import { useDataStore } from '../../stores/data.js'
import { buildSeedDefaults } from '../../config/constants.js'
import { planImport } from '../../composables/domain/importPlan.js'
import { previewAndImport } from '../../composables/domain/useDataIO.js'
import { undoLastImport } from '../../composables/domain/importUndo.js'

vi.mock('../../lib/toast.js', () => ({ toast: vi.fn(), toastWithAction: vi.fn(), showConfirm: vi.fn(async () => true) }))
vi.mock('../../stores/app.js', () => ({ saveAppData: vi.fn(async () => true), debouncedSaveAppData: vi.fn() }))

const seed = () => cloneDeep(buildSeedDefaults('zh-CN'))
const local = () => ({ ...seed(), nextOrder: 100 })
const changed = () => {
  const data = seed()
  Object.assign(data.bookmarks[0], { title: '我改的名字', username: 'u' })
  return data
}

beforeEach(() => { setActivePinia(createPinia()); localStorage.clear() })

describe('示例条目替换', () => {
  it('备份里改过：换掉，只带上有内容的字段', () => {
    const plan = planImport(changed(), local())
    expect(plan.replaced).toHaveLength(1)
    expect(plan.replaced[0].patch).toEqual({ title: '我改的名字', username: 'u' })
    expect(plan.bookmarks.existing.map(b => b.id)).not.toContain(plan.replaced[0].id)
  })

  it('备份里没改过（含另一种语言的示例原文）：不换', () => {
    expect(planImport(seed(), local()).replaced).toEqual([])
    expect(planImport(cloneDeep(buildSeedDefaults('en-US')), local()).replaced).toEqual([])
  })

  it('本机改过的示例不换', () => {
    const mine = local()
    mine.bookmarks[0].notes = '本机自己写的'
    expect(planImport(changed(), mine).replaced).toEqual([])
  })

  it('撤销后换回示例原值', async () => {
    const ds = useDataStore()
    const s = seed()
    ds.categories = s.categories; ds.bookmarks = s.bookmarks; ds.siblingGroups = s.siblingGroups
    ds.customAttributes = s.customAttributes; ds._syncMaps()
    const id = s.bookmarks[0].id
    const title = s.bookmarks[0].title

    await previewAndImport({ title: 'a.json', source: '备份', build: () => changed() })
    expect(ds.bookmarkMap[id].title).toBe('我改的名字')
    await undoLastImport()
    expect(ds.bookmarkMap[id].title).toBe(title)
    expect(ds.bookmarkMap[id].username || '').toBe('')
  })
})
