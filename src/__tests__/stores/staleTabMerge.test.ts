/**
 * 两个标签页各持一份内存数据，保存写的是整份快照：没跟上对方改动的旧标签页一保存，
 * 不能把对方刚写的内容盖掉。openTab() 重置模块缓存，等价于新开一个标签页（独立内存与实例 ID）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppData } from '../../types.js'

const KEY = 'linkvault_v2'

async function openTab() {
  vi.resetModules()
  const storage = await import('../../stores/storage.js')
  const persist = await import('../../stores/persist.js')
  const dirty = await import('../../stores/dirtyPersist.js')
  return { storage, persist, dirty, data: await persist.loadData('main', true) }
}
type Tab = Awaited<ReturnType<typeof openTab>>

const bm = (id: string, title = id, updatedAt = Date.now()) => ({
  id, title, url: `https://${id}.test/`, icon: '', username: '', password: '', notes: '', categoryId: 'uncategorized',
  parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt,
})
type Bm = ReturnType<typeof bm>
const data = (...bookmarks: Bm[]) => ({
  bookmarks, siblingGroups: [], customAttributes: [],
  categories: [{ id: 'uncategorized', name: '未分类', icon: 'bookmark', color: '#000', order: 0 }],
}) as unknown as AppData
const marks = (dirty: string[] = [], deleted: string[] = []) => JSON.stringify({
  revision: 'r' + Math.random(), dirty, added: [], deleted: deleted.map(id => [id, 'bookmarks']), fields: [],
})
const save = (t: Tab, d: AppData, pending = marks()) => t.persist.saveData(d, 'main', pending)
const stored = async () => (await openTab()).data
const titles = (d: AppData) => d.bookmarks.map(b => b.title).sort()

const A = bm('a', 'a', 1000), B = bm('b', 'b', 1000)
let first: Tab, stale: Tab
beforeEach(async () => {
  localStorage.clear()
  const seed = await openTab()
  await seed.storage.idbSet(KEY, null)
  await save(seed, data(A, B))
  first = await openTab()
  stale = await openTab()
})

describe('旧标签页保存', () => {
  it('自己什么都没改：对方的改名、新建、删除都保留', async () => {
    await save(first, data(bm('a', '他页改名'), bm('n', '他页新建')))
    expect(await save(stale, data(A, B))).toBe(true)
    expect(titles(await stored())).toEqual(['他页改名', '他页新建'])
  })

  it('自己也有改动：两边的改名、新建、删除都生效', async () => {
    await save(first, data(bm('a', '他页改名'), B, bm('n', '他页新建')))
    await save(stale, data(A, bm('m', '本页新建')))
    expect(titles(await stored())).toEqual(['他页改名', '他页新建', '本页新建'].sort())
  })

  it('两边改了同一条：较新的生效', async () => {
    await save(first, data(bm('a', '他页改名', 5000), B))
    await save(stale, data(bm('a', '本页后改', 6000), B))
    expect(titles(await stored())).toEqual(['b', '本页后改'].sort())
    await save(first, data(bm('a', '他页改名', 5000), B))
    expect(titles(await stored())).toEqual(['b', '本页后改'].sort())
  })

  it('拉取到的旧时间戳新条目也算本页新增，不会漏掉', async () => {
    await save(first, data(bm('a', '他页改名'), B))
    await save(stale, data(A, B, bm('r', '云端拉来的', 10)))
    expect(titles(await stored())).toEqual(['b', '云端拉来的', '他页改名'].sort())
  })

  it('还没跟上对方就连存两次：第二次也不覆盖', async () => {
    await save(first, data(bm('a', '他页改名'), B))
    await save(stale, data(A, bm('b', '第一次')))
    await save(stale, data(A, bm('b', '第二次', Date.now() + 5)))
    expect(titles(await stored())).toEqual(['他页改名', '第二次'].sort())
  })

  it('两个标签页同时保存：谁先谁后都不丢', async () => {
    await Promise.all([
      save(first, data(bm('a', '他页改名'), B)),
      save(stale, data(A, bm('b', '本页改名'))),
    ])
    expect(titles(await stored())).toEqual(['他页改名', '本页改名'].sort())
  })

  it('两边的待同步标记都保留', async () => {
    await save(first, data(bm('a', '他页改名'), B), marks(['a']))
    await save(stale, data(A), marks([], ['b']))
    const tab = await openTab()
    const ds = { _dirtyIds: new Set<string>(), _newIds: new Set(), _deletedIds: new Map(), _changedFields: new Map() }
    tab.dirty.restoreDirty(ds as never, tab.data)
    expect([...ds._dirtyIds]).toEqual(['a'])
    expect(ds._deletedIds.get('b')).toBe('bookmarks')
  })

  it('合并后通知本页重新载入；读了没采用时，下次保存仍会合并', async () => {
    const merged = vi.fn()
    stale.persist.onTabMerged(merged)
    await save(first, data(bm('a', '他页改名'), B))
    await save(stale, data(A, B))
    await vi.waitFor(() => expect(merged).toHaveBeenCalledTimes(1))

    const undo = stale.persist.holdBase()
    await stale.persist.loadData('main')
    undo()
    await save(stale, data(A, bm('b', '本页改名')))
    expect(titles(await stored())).toEqual(['他页改名', '本页改名'].sort())
  })

  it('采用最新内容后恢复整份保存：本页可以删掉对方新建的', async () => {
    await save(first, data(A, B, bm('n', '他页新建')))
    const now = await stale.persist.loadData('main')
    await save(stale, { ...now, bookmarks: now.bookmarks.filter(b => b.id !== 'n') })
    expect(titles(await stored())).toEqual(['a', 'b'])
  })

  it('旧标签页保存还没写完就关掉：找回时同样不覆盖', async () => {
    await save(first, data(bm('a', '他页改名'), B))
    await save(stale, data(A, bm('b', '本页改名')))
    const late = data(A, bm('b', '本页再改', Date.now() + 5))
    stale.persist.saveBeforeUnload(late, 'main', marks(['b']), true)
    expect(titles(await stored())).toEqual(['他页改名', '本页再改'].sort())
  })
})

it('只有一个标签页时照旧整份保存：删除、改旧时间戳都原样落库', async () => {
  await save(first, data(bm('a', '改名', 500)))
  await save(first, data(bm('a', '再改', 400), bm('c', 'c', 1)))
  expect(titles(await stored())).toEqual(['c', '再改'].sort())
})
