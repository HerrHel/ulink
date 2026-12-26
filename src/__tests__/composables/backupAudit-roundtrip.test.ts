/**
 * 备份恢复审查（2026-12-26）· 用自己的备份恢复时的问题复现
 *
 * 断言的是**现状**：用例通过 = 描述的行为存在。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const toasts = vi.hoisted(() => [] as string[])
const downloads = vi.hoisted(() => [] as string[])
vi.mock('../../lib/toast.js', () => ({
  toast: vi.fn((m: string) => { toasts.push(m) }), toastWithAction: vi.fn((m: string) => { toasts.push(m) }),
  toastWithUndo: vi.fn(), showConfirm: vi.fn(async () => true),
}))
vi.mock('../../lib/download.js', () => ({
  downloadFile: vi.fn((_n: string, c: string) => { downloads.push(c) }), dateStamp: () => '20261226',
}))

import { useDataStore } from '../../stores/data.js'
import { __testStorage } from '../../stores/storage.js'
import { exportCategory, exportData, importData, importFromDataInternal } from '../../composables/domain/useDataIO.js'
import { buildSeedDefaults } from '../../config/constants.js'
import { cloneDeep } from '../../lib/clone.js'

const bm = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `t-${id}`, url: `https://${id}.example`, username: '', password: '', notes: '', icon: '',
  categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {},
  isExpanded: false, createdAt: 1000, updatedAt: 1000, ...extra,
}) as any
const base = () => [
  { id: 'all', name: '全部', icon: 'grid', color: '', order: 0 },
  { id: 'uncategorized', name: '未分类', icon: 'bookmark', color: '', order: 1 },
] as any

function wipe() {
  const ds = useDataStore()
  ds.categories = base(); ds.bookmarks = []; ds.siblingGroups = []; ds.customAttributes = []
  ds._syncMaps()
}

beforeEach(async () => {
  setActivePinia(createPinia())
  toasts.length = 0; downloads.length = 0
  await __testStorage.clearAll()
  wipe()
})

describe('完整备份里的回收站内容', () => {
  it('导入后仍在回收站，不复活', () => {
    const ds = useDataStore()
    ds.addCategory({ id: 'c1', name: '旧分类', icon: 'star', color: '', order: 2 } as any)
    ds.addAttribute({ id: 'a1', name: '旧标签', type: 'boolean' } as any)
    ds.appendBookmarks([bm('dead')])
    ds.addGroup({ id: 'g1', name: '旧组', categoryId: 'uncategorized', bookmarkIds: [], attributes: {}, order: 0, updatedAt: 1 } as any)
    ds.deleteBookmark('dead'); ds.deleteGroup('g1'); ds.deleteCategory('c1'); ds.deleteAttribute('a1')
    exportData()
    const file = JSON.parse(downloads[0])
    expect(file.bookmarks[0].deletedAt).toBeTruthy()

    wipe()
    importFromDataInternal(file, '备份')

    expect(ds.bookmarkMap.dead.deletedAt).toBe(file.bookmarks[0].deletedAt)
    expect(ds.groupMap.g1.deletedAt).toBeTruthy()
    expect(ds.categoryMap.c1.deletedAt).toBeTruthy()
    expect(ds.attributeMap.a1.deletedAt).toBeTruthy()
    expect(toasts.join()).toContain('4 项放回回收站')
  })
})

describe('换到一台新设备（本机已有示例数据）', () => {
  it('本机没改过的示例换成备份里改过的内容', () => {
    const ds = useDataStore()
    const seed = cloneDeep(buildSeedDefaults())
    const load = () => {
      const s = cloneDeep(seed)
      ds.categories = s.categories; ds.bookmarks = s.bookmarks; ds.siblingGroups = s.siblingGroups
      ds.customAttributes = s.customAttributes; ds._syncMaps()
    }
    load()
    const g = ds.siblingGroups[0]
    const b = ds.bookmarks[0]
    ds.updateGroup(g.id, { notes: '<p>我自己写的内容</p>' })
    ds.updateBookmark(b.id, { notes: '我加的备注', title: '我改的名字' })
    const file = JSON.parse(JSON.stringify(ds._dataSnapshot()))

    load() // 新设备首次打开
    importFromDataInternal(file, '备份')

    expect(ds.groupMap[g.id].notes).toContain('我自己写的内容')
    expect(ds.bookmarkMap[b.id].title).toBe('我改的名字')
    expect(ds.bookmarkMap[b.id].notes).toBe('我加的备注')
    expect(toasts.join()).toContain('2 项示例内容已更新')
  })
})

describe('部分损坏的备份', () => {
  it('有一条书签缺网址时只跳过它，其余照常导入', async () => {
    const file = { categories: [], siblingGroups: [], customAttributes: [], bookmarks: [bm('ok'), bm('bad', { url: null })] }
    importData(new File([JSON.stringify(file)], 'b.json'))
    // 固定等几十毫秒在慢的 CI 机器上会误报，改为等提示出现
    await vi.waitFor(() => expect(toasts.join()).toContain('1 条格式错误已跳过'), { timeout: 5000 })
    expect(useDataStore().bookmarks.map(b => b.id)).toEqual(['ok'])
    expect(toasts.join()).toContain('1 条格式错误已跳过')
  })
})

describe('单分类导出', () => {
  it('保留敏感内容时带上主密码校验数据，默认不带', async () => {
    const ds = useDataStore()
    ds.addCategory({ id: 'c1', name: '工作', icon: 'star', color: '', order: 2 } as any)
    ds.appendBookmarks([bm('a', { categoryId: 'c1' })])
    localStorage.setItem('lv_e2e_canary', JSON.stringify({ canary: 'c', salt: [1], it: 1 }))
    await exportCategory('c1')
    expect(JSON.parse(downloads[0]).__e2eCanary).toBeUndefined()
    localStorage.setItem('lv_exportKeepSensitive', '1')
    await exportCategory('c1')
    expect(JSON.parse(downloads[1]).__e2eCanary).toMatchObject({ canary: 'c' })
  })
})

describe('超长内容', () => {
  it('超过 13 万字的备注会截断（提示在导入预览里，这里走的是跳过预览的内部入口）', () => {
    importFromDataInternal({ categories: [], siblingGroups: [], customAttributes: [], bookmarks: [bm('b', { notes: 'x'.repeat(200_000) })] } as any, '备份')
    expect(useDataStore().bookmarkMap.b.notes).toHaveLength(131_072)
    expect(toasts.join()).not.toMatch(/截断/)
  })
})
