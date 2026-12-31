/**
 * 保存还没写完就刷新 / 关页：编辑要能找回，且旧标签页不能盖掉别人的新数据。
 * boot() 重置模块缓存，等价于重新打开页面（新的实例 ID、空的内存状态），IDB / localStorage 保留。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { AppData } from '../../types.js'

const KEY = 'linkvault_v2'
const MARK = 'lv_unsaved_v1'

async function boot() {
  vi.resetModules()
  const storage = await import('../../stores/storage.js')
  const persist = await import('../../stores/persist.js')
  const dirty = await import('../../stores/dirtyPersist.js')
  const owner = await import('../../lib/dataOwner.js')
  return { storage, persist, dirty, owner }
}
type Page = Awaited<ReturnType<typeof boot>>

const bm = (id: string, title = id, updatedAt = Date.now()) => ({
  id, title, url: `https://${id}.test/`, icon: '', username: '', password: '', notes: '', categoryId: 'uncategorized',
  parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt,
})
const data = (...bookmarks: ReturnType<typeof bm>[]) => ({
  bookmarks, siblingGroups: [], customAttributes: [],
  categories: [{ id: 'uncategorized', name: '未分类', icon: 'bookmark', color: '#000', order: 0 }],
}) as unknown as AppData
const marks = (dirty: string[], added: string[] = [], deleted: string[] = []) => JSON.stringify({
  revision: 'r', dirty, added, deleted: deleted.map(id => [id, 'bookmarks']), fields: dirty.map(id => [id, ['title']]),
})
const titles = (d: AppData) => d.bookmarks.map(b => b.title)

/** 从此写入都卡住（页面卸载时浏览器会丢弃它们） */
const hang = (p: Page) => vi.spyOn(p.storage, 'idbSet').mockImplementation(() => new Promise<boolean>(() => {}))
/** 编辑 → 保存卡住 → 卸载 */
async function editAndUnload(p: Page, d: AppData, pending: string) {
  const stuck = hang(p)
  void p.persist.saveData(d, 'main', pending)
  await vi.waitFor(() => expect(stuck).toHaveBeenCalled())
  p.persist.saveBeforeUnload(d, 'main', pending, false)
}
const reopen = async () => {
  vi.restoreAllMocks()
  const p = await boot()
  const loaded = await p.persist.loadData('main', true)
  return { p, loaded }
}
const marksOf = (p: Page, loaded: AppData) => {
  const ds = {
    _dirtyIds: new Set<string>(), _newIds: new Set<string>(), _deletedIds: new Map(), _changedFields: new Map(),
  }
  p.dirty.restoreDirty(ds as never, loaded)
  return ds
}

let page: Page
beforeEach(async () => {
  localStorage.clear()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  page = await boot()
  await page.storage.idbSet(KEY, null)
  await page.persist.saveData(data(bm('a', '原名', 1000), bm('b', 'b', 1000)), 'main', marks([]))
  await new Promise(r => setTimeout(r, 2))
})
afterEach(() => { vi.restoreAllMocks() })

describe('未写完的保存在刷新后找回', () => {
  it('升级前仅有无实例戳的完整副本，局部标记损坏也能恢复编辑', async () => {
    await editAndUnload(page, data(bm('a', '旧版')), marks(['a']))
    const snap = JSON.parse(localStorage.getItem(KEY)!)
    const rec = JSON.parse(localStorage.getItem(MARK)!)
    delete snap._savedBy
    delete rec.items
    rec.pending = JSON.stringify({ dirty: ['a'], deleted: {}, fields: [null] })
    localStorage.setItem(KEY, JSON.stringify(snap))
    localStorage.setItem(MARK, JSON.stringify(rec))
    const { p, loaded } = await reopen()
    expect(titles(loaded)).toEqual(['旧版'])
    expect(marksOf(p, loaded)._dirtyIds.has('a')).toBe(true)
  })

  it('另一页同毫秒同序号的缓存不能替代本页恢复记录', async () => {
    await editAndUnload(page, data(bm('a', '本页')), marks(['a']))
    const snap = JSON.parse(localStorage.getItem(KEY)!)
    localStorage.setItem(KEY, JSON.stringify({ ...snap, _savedBy: 'other', bookmarks: [bm('a', '另一页')] }))
    const { loaded } = await reopen()
    expect(titles(loaded)).toContain('本页')
  })

  it('增量恢复只删除指定表的条目，保留另一页的彻底删除和待推送修改', async () => {
    const { recoverUnsaved } = await import('../../stores/unsavedRescue.js')
    const base = { at: 2, seq: 1, by: 'other' }
    const rec = { at: 3, seq: 2, by: 'mine', base, pending: marks(['a'], [], ['uncategorized']),
      items: { bookmarks: [bm('a'), bm('gone')], categories: {} } }
    localStorage.setItem(MARK, JSON.stringify(rec))
    const d = data(bm('uncategorized'))
    const first = recoverUnsaved(d, base, marks([]), KEY)!
    expect(first.data.categories).toHaveLength(1)
    expect(titles(first.data)).not.toContain('uncategorized')
    const next = recoverUnsaved(d, { ...base, seq: 3 }, marks(['other'], [], ['gone']), KEY)!
    expect(titles(next.data)).toEqual(['uncategorized', 'a'])
    expect(JSON.parse(next.pending).dirty).toEqual(['other', 'a'])
    expect(JSON.parse(next.pending).revision).toBeUndefined()
  })

  it('改名、新建、彻底删除都在，待同步标记一并恢复，并写回数据库', async () => {
    await editAndUnload(page, data(bm('a', '改名'), bm('n', '新建')), marks(['a', 'n'], ['n'], ['b']))
    const { p, loaded } = await reopen()
    expect(titles(loaded)).toEqual(['改名', '新建'])
    const ds = marksOf(p, loaded)
    expect([...ds._dirtyIds]).toEqual(['a', 'n'])
    expect([...ds._newIds]).toEqual(['n'])
    expect(ds._deletedIds.get('b')).toBe('bookmarks')
    expect(localStorage.getItem(MARK)).toBeNull()
    expect(titles((await p.persist.loadFromIDB('main'))!)).toEqual(['改名', '新建'])
  })

  it('还在防抖、没开始保存的编辑同样找回', async () => {
    page.persist.saveBeforeUnload(data(bm('a', '防抖中')), 'main', marks(['a']), true)
    expect(titles((await reopen()).loaded)).toEqual(['防抖中'])
  })

  it('库太大放不进 localStorage：靠改动条目找回，没改的不受影响', async () => {
    const real = localStorage.setItem
    localStorage.setItem = (k: string, v: string) => {
      if (k === KEY) throw new Error('quota')
      real.call(localStorage, k, v)
    }
    await editAndUnload(page, data(bm('a', '改名'), bm('b', 'b', 1000), bm('n', '新建')), marks(['a', 'n'], ['n']))
    localStorage.setItem = real
    const { loaded } = await reopen()
    expect(titles(loaded).sort()).toEqual(['b', '改名', '新建'].sort())
  })

  it('刷新后数据库又写失败：记录留着，下次启动仍能找回', async () => {
    await editAndUnload(page, data(bm('a', '改名')), marks(['a']))
    vi.restoreAllMocks()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const p = await boot()
    vi.spyOn(p.storage, 'idbSet').mockResolvedValue(false)
    expect(titles(await p.persist.loadData('main', true))).toEqual(['改名'])
    expect(localStorage.getItem(MARK)).not.toBeNull()
    expect(titles((await reopen()).loaded)).toEqual(['改名'])
  })
})

describe('不能拿旧快照盖掉新数据', () => {
  it('闲置标签页关闭：不留找回记录，数据库保持别的标签页的新内容', async () => {
    const other = await boot()
    await other.persist.loadData('main', true)
    await other.persist.saveData(data(bm('a', '他页改名'), bm('b')), 'main', marks(['a']))
    page.persist.saveBeforeUnload(data(bm('a', '原名', 1000), bm('b', 'b', 1000)), 'main', marks([]), false)
    expect(localStorage.getItem(MARK)).toBeNull()
    expect(titles((await reopen()).loaded)).toEqual(['他页改名', 'b'])
  })

  it('别的标签页已写过库：只并入本页改过的，他页的改名与新建保留，也不重放删除', async () => {
    const other = await boot()
    await other.persist.loadData('main', true)
    await other.persist.saveData(data(bm('a', '原名', 1000), bm('b', '他页改名'), bm('o', '他页新建')), 'main', marks(['b', 'o'], ['o']))
    await editAndUnload(page, data(bm('a', '本页改名')), marks(['a'], [], ['b']))
    const { p, loaded } = await reopen()
    expect(titles(loaded)).toEqual(['本页改名', '他页改名', '他页新建'])
    const ds = marksOf(p, loaded)
    expect([...ds._dirtyIds].sort()).toEqual(['a', 'b', 'o'])
    expect(ds._deletedIds.size).toBe(0)
  })

  it('那次保存其实写完了：以数据库为准，记录清掉', async () => {
    await editAndUnload(page, data(bm('a', '改名')), marks(['a']))
    const rec = localStorage.getItem(MARK)!
    vi.restoreAllMocks()
    const raw = await page.storage.idbGet(KEY)
    await page.storage.idbSet(KEY, { ...raw, ...data(bm('a', '更晚写完')), _writeSeq: 999, _savedBy: JSON.parse(rec).by })
    expect(titles((await reopen()).loaded)).toEqual(['更晚写完'])
    expect(localStorage.getItem(MARK)).toBeNull()
  })

  it('只是切后台、保存随后完成：记录自动作废', async () => {
    const d = data(bm('a', '改名'))
    const saving = page.persist.saveData(d, 'main', marks(['a']))
    page.persist.saveBeforeUnload(d, 'main', marks(['a']), false)
    expect(localStorage.getItem(MARK)).not.toBeNull()
    await saving
    await page.persist.saveData(d, 'main', marks(['a']))
    expect(localStorage.getItem(MARK)).toBeNull()
  })

  it('私密空间不留任何明文；账号已换仓时也不写', () => {
    localStorage.clear()
    page.persist.saveBeforeUnload(data(bm('a', '私密')), 'vault', marks(['a']), true)
    expect(localStorage.length).toBe(0)
    page.owner.getInstanceOwner()
    localStorage.setItem(page.owner.K_DATA_OWNER, 'other')
    page.persist.saveBeforeUnload(data(bm('a', '旧账号')), 'main', marks(['a']), true)
    expect(localStorage.getItem(MARK)).toBeNull()
  })

  it('记录损坏时照常启动', async () => {
    localStorage.setItem(MARK, '{坏的')
    expect(titles((await reopen()).loaded)).toEqual(['原名', 'b'])
    expect(localStorage.getItem(MARK)).toBeNull()
  })
})
