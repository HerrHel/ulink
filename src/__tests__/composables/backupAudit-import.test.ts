/**
 * 备份恢复审查（2026-12-26）· 导入部分的问题复现
 *
 * 断言的是**现状**（有问题的行为）：用例通过 = 问题存在。修复时应改成期望行为。
 * 全部用假数据；不连任何真实账号或云端。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const toasts = vi.hoisted(() => [] as string[])
const downloads = vi.hoisted(() => [] as string[])
vi.mock('../../lib/toast.js', () => ({
  toast: vi.fn((m: string) => { toasts.push(m) }),
  toastWithUndo: vi.fn(),
  showConfirm: vi.fn(async () => true),
}))
vi.mock('../../lib/download.js', () => ({
  downloadFile: vi.fn((_n: string, c: string) => { downloads.push(c) }),
  dateStamp: () => '20261226',
}))

import { useDataStore } from '../../stores/data.js'
import { useE2EStore } from '../../stores/e2e.js'
import { flushSaveAppData } from '../../stores/app.js'
import { __testStorage } from '../../stores/storage.js'
import {
  importFromDataInternal, exportData, exportCSV, exportHTML, setExportKeepSensitive, importData,
} from '../../composables/domain/useDataIO.js'
import { parseBookmarkHTMLWithFolders, parseCSV } from '../../lib/importParse.js'

const bm = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `t-${id}`, url: `https://${id}.example`, username: '', password: '', notes: '', icon: '',
  categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {},
  isExpanded: false, createdAt: 1000, updatedAt: 1000, ...extra,
}) as any
const grp = (id: string, ids: string[], extra: Record<string, unknown> = {}) => ({
  id, name: `g-${id}`, categoryId: 'uncategorized', icon: '', order: 0, isExpanded: false,
  attributes: {}, bookmarkIds: ids, notes: '', useCount: 0, updatedAt: 1000, ...extra,
}) as any
const cat = (id: string, name = id) => ({ id, name, icon: 'star', color: '', order: 2, updatedAt: 1000 }) as any
const backup = (p: Record<string, unknown>) => ({
  categories: [], bookmarks: [], siblingGroups: [], customAttributes: [], ...p,
}) as any

beforeEach(async () => {
  setActivePinia(createPinia())
  toasts.length = 0
  downloads.length = 0
  await __testStorage.clearAll()
  const ds = useDataStore()
  ds.categories = [
    { id: 'all', name: '全部', icon: 'grid', color: '', order: 0 },
    { id: 'uncategorized', name: '未分类', icon: 'bookmark', color: '', order: 1 },
  ] as any
  ds.bookmarks = []; ds.siblingGroups = []; ds.customAttributes = []
  ds._syncMaps()
})

describe('1. 回收站里的条目挡住导入恢复', () => {
  it('书签 / 组 / 分类 / 标签软删后导入备份：一条都不恢复，还提示「都已存在」', () => {
    const ds = useDataStore()
    const file = backup({
      categories: [cat('c1')],
      bookmarks: [bm('b1', { categoryId: 'c1' })],
      siblingGroups: [grp('g1', ['b1'], { notes: '<p>备份里的笔记</p>' })],
      customAttributes: [{ id: 'a1', name: '标签一', type: 'boolean' }],
    })
    importFromDataInternal(file, '备份')
    ds.deleteBookmark('b1'); ds.deleteGroup('g1'); ds.deleteCategory('c1'); ds.deleteAttribute('a1')
    toasts.length = 0

    importFromDataInternal(file, '备份')

    expect(ds.bookmarkMap.b1.deletedAt).toBeTruthy()
    expect(ds.groupMap.g1.deletedAt).toBeTruthy()
    expect(ds.categoryMap.c1.deletedAt).toBeTruthy()
    expect(ds.attributeMap.a1.deletedAt).toBeTruthy()
    expect(toasts.join()).toContain('所有数据已存在')
  })

  it('3. 分类已在回收站时，备份里该分类的新书签挂到看不见的分类上，重载后落到未分类', () => {
    const ds = useDataStore()
    ds.addCategory(cat('c1'))
    ds.deleteCategory('c1')

    importFromDataInternal(backup({ categories: [cat('c1')], bookmarks: [bm('b9', { categoryId: 'c1' })] }), '备份')

    expect(ds.bookmarkMap.b9.categoryId).toBe('c1')
    expect(ds.categoryMap.c1.deletedAt).toBeTruthy()
    ds._syncMaps() // 下次启动加载时执行
    expect(ds.bookmarkMap.b9.categoryId).toBe('uncategorized')
  })
})

describe('4. 书签按网址去重后，导入的组丢成员', () => {
  it('组只剩空壳，笔记里的书签卡片仍指向不存在的 id，提示里没有说明', () => {
    const ds = useDataStore()
    ds.addBookmark(bm('local', { url: 'https://same.example' }))

    importFromDataInternal(backup({
      bookmarks: [bm('old', { url: 'https://same.example' })],
      siblingGroups: [grp('g1', ['old'], { notes: '<div data-bookmark-id="old">卡片</div>' })],
    }), '备份')

    expect(ds.groupMap.g1.bookmarkIds).toEqual([])
    expect(ds.groupMap.g1.notes).toContain('data-bookmark-id="old"')
    expect(ds.bookmarkMap.old).toBeUndefined()
    expect(toasts.join()).not.toMatch(/跳过|成员/)
  })
})

describe('6. 导出 → 清空 → 导入 的字段对比', () => {
  it('书签、组、分类、标签逐字段比对', async () => {
    const ds = useDataStore()
    setExportKeepSensitive(true)
    ds.addCategory(cat('c1', '工作'))
    ds.categoryMap.c1.color = '#123456'
    ds.addAttribute({ id: 'a1', name: '标签一', type: 'boolean' } as any)
    ds.appendBookmarks([
      bm('p', {
        categoryId: 'c1', username: 'u', password: 'pw', notes: 'n', icon: 'https://i.example/a.png',
        iconDark: 'https://i.example/d.png', order: 7, useCount: 5, attributes: { a1: true },
        isExpanded: true, pinnedAt: 2000,
      }),
      bm('child', { parentId: 'p', order: 8 }),
    ])
    ds.addGroup(grp('g1', ['p', 'child'], {
      categoryId: 'c1', order: 3, pinnedAt: 3000, isPublic: true, useCount: 9, notes: '<p>x</p>',
    }))
    const pick = () => JSON.parse(JSON.stringify({
      b: ds.bookmarkMap.p, c: ds.bookmarkMap.child, g: ds.groupMap.g1, cat: ds.categoryMap.c1,
    }))
    const before = pick()
    exportData()
    const file = JSON.parse(downloads[0])

    ds.bookmarks = []; ds.siblingGroups = []; ds.customAttributes = []
    ds.categories = ds.categories.filter(c => c.id !== 'c1')
    ds._syncMaps()
    importFromDataInternal(file, '备份')
    const after = pick()

    const diff: string[] = []
    for (const k of ['b', 'c', 'g', 'cat'] as const) {
      for (const f of new Set([...Object.keys(before[k]), ...Object.keys(after[k])])) {
        if (JSON.stringify(before[k][f]) !== JSON.stringify(after[k][f])) diff.push(`${k}.${f}`)
      }
    }
    // updatedAt 是导入时刻，单独忽略
    const lost = diff.filter(d => !d.endsWith('.updatedAt')).sort()
    console.info('[往返差异]', lost.join(', '), JSON.stringify({ order: [before.c.order, after.c.order], cat: [before.cat.order, after.cat.order] }))
    // 书签排序只保证相对顺序（整体排到现有书签之后）
    expect(lost).toEqual(['b.order', 'c.order'])
    expect(after.b.order).toBeLessThan(after.c.order)
  })

  it('默认导出（不保留敏感内容）：备注从备份里消失，但组笔记保留', () => {
    const ds = useDataStore()
    setExportKeepSensitive(false)
    ds.appendBookmarks([bm('p', { notes: '我的备注', username: 'u', password: 'pw' })])
    ds.addGroup(grp('g1', ['p'], { notes: '<p>组笔记</p>' }))
    exportData()
    const file = JSON.parse(downloads[0])
    expect(file.bookmarks[0].notes).toBe('')
    expect(file.bookmarks[0].password).toBe('')
    expect(file.siblingGroups[0].notes).toContain('组笔记')
  })
})

describe('7. 组的公开状态', () => {
  it('isPublic 原样导入', () => {
    const ds = useDataStore()
    importFromDataInternal(backup({ siblingGroups: [grp('g1', [], { isPublic: true })] }), '别人的文件')
    expect(ds.groupMap.g1.isPublic).toBe(true)
  })
})

describe('8. 导入前的「自动备份」', () => {
  it('写进的是主缓存键，紧接着的保存就把它覆盖掉', async () => {
    const ds = useDataStore()
    ds.addBookmark(bm('keep'))
    importFromDataInternal(backup({ bookmarks: [bm('incoming')] }), '备份')
    await flushSaveAppData()
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
    const withData = keys.filter(k => (localStorage.getItem(k) || '').includes('t-keep'))
    expect(withData).toHaveLength(1) // 只有主缓存这一份
    expect(localStorage.getItem(withData[0])).toContain('t-incoming') // 内容已是导入之后的
  })
})

describe('5. 主密码与加密备份', () => {
  const canary = (n: number) => ({ canary: `c${n}.x.y`, salt: [n, n, n], it: 600000 })
  const cipher = { encrypted: true, data: 'ZGF0YQ==', iv: 'aXY=', salt: 'c2FsdA==' }

  it('本机主密码不同：密文照样导入，没有任何提示', () => {
    const ds = useDataStore()
    localStorage.setItem('lv_e2e_canary', JSON.stringify(canary(1)))
    importFromDataInternal(backup({ bookmarks: [bm('b1', { password: cipher })], __e2eCanary: canary(2) }), '备份')
    expect(ds.bookmarkMap.b1.password).toEqual(cipher)
    expect(JSON.parse(localStorage.getItem('lv_e2e_canary')!).canary).toBe('c1.x.y')
    expect(toasts.join()).not.toMatch(/主密码|解密|打不开/)
  })

  it('本机没开加密：导入即开启加密（校验数据在合并之前就写入）', () => {
    const ds = useDataStore()
    ds.appendBookmarks = (() => { throw new Error('模拟合并中途失败') }) as any
    expect(() => importFromDataInternal(
      backup({ bookmarks: [bm('b1')], __e2eCanary: canary(2) }), '备份',
    )).toThrow()
    expect(useE2EStore().isE2EEnabled).toBe(true)
    expect(localStorage.getItem('lv_e2e_canary')).toBeTruthy()
    expect(ds.bookmarks).toHaveLength(0)
  })

  it('默认导出的备份不带校验数据，组笔记之外的密码账号为空', () => {
    setExportKeepSensitive(false)
    localStorage.setItem('lv_e2e_canary', JSON.stringify(canary(1)))
    exportData()
    expect(JSON.parse(downloads[0]).__e2eCanary).toBeUndefined()
  })
})

describe('通用格式', () => {
  const readImport = async (name: string, content: string) => {
    importData(new File([content], name))
    await new Promise(r => setTimeout(r, 60))
  }

  it('CSV 导出：以 = 开头的标题原样写出，表格软件会当公式执行', () => {
    const ds = useDataStore()
    ds.appendBookmarks([bm('b1', { title: '=HYPERLINK("https://evil.example","点我")' })])
    exportCSV()
    expect(downloads[0].split('\n')[1].startsWith('"=HYPERLINK')).toBe(true)
  })

  it('CSV：账号、密码、层级、置顶、组都不在文件里；分类与标签能往返', () => {
    const ds = useDataStore()
    ds.addCategory(cat('c1', '工作'))
    ds.addAttribute({ id: 'a1', name: '甲, 乙', type: 'boolean' } as any)
    ds.appendBookmarks([bm('p', { categoryId: 'c1', password: 'pw', attributes: { a1: true } }), bm('c', { parentId: 'p' })])
    exportCSV()
    const rows = parseCSV(downloads[0])
    expect(rows.map(r => r.parentId)).toEqual([null, null])
    expect(rows[0].password).toBe('')
    // 标签名含逗号时拆成两个
    expect(Object.keys(rows[0].attributes)).toHaveLength(2)
  })

  it('CSV 按非 UTF-8（GBK）保存时中文变乱码，且照样导入', async () => {
    // 「书签」的 GBK 字节
    const head = new TextEncoder().encode('title,url\n')
    const gbk = new Uint8Array([0xca, 0xe9, 0xc7, 0xa9])
    const tail = new TextEncoder().encode(',https://gbk.example\n')
    importData(new File([head, gbk, tail], 'a.csv'))
    await new Promise(r => setTimeout(r, 60))
    expect(useDataStore().bookmarks[0].title).toContain('\uFFFD')
  })

  it('HTML 导出再导入：分类只保留一层，父子层级丢失', () => {
    const ds = useDataStore()
    ds.addCategory(cat('c1', '工作'))
    ds.appendBookmarks([bm('p', { categoryId: 'c1' }), bm('c', { categoryId: 'c1', parentId: 'p' })])
    ds.addGroup(grp('g1', ['p']))
    exportHTML()
    const r = parseBookmarkHTMLWithFolders(downloads[0])
    expect(r.folders).toEqual(['工作', '工作'])
    expect(r.bookmarks.every(b => b.parentId === null)).toBe(true)
  })

  it('危险链接：JSON / CSV 导入原样入库（HTML 导入会丢弃）', async () => {
    const ds = useDataStore()
    await readImport('x.json', JSON.stringify(backup({ bookmarks: [bm('j', { url: 'javascript:alert(1)' })] })))
    await readImport('x.csv', 'title,url\nbad,javascript:alert(document.cookie)\n')
    expect(ds.bookmarks.map(b => b.url)).toEqual(['javascript:alert(1)', 'javascript:alert(document.cookie)'])
    const h = parseBookmarkHTMLWithFolders('<DL><DT><A HREF=" JavaScript:alert(1)">x</A></DL>')
    console.info('[HTML 大写协议]', h.bookmarks.map(b => b.url))
  })

  it('笔记里的脚本原样入库（显示时是否清理另看渲染层）', () => {
    const ds = useDataStore()
    importFromDataInternal(backup({ siblingGroups: [grp('g1', [], { notes: '<img src=x onerror=alert(1)>' })] }), '文件')
    expect(ds.groupMap.g1.notes).toContain('onerror')
  })

  it('损坏的文件：有提示，不改数据', async () => {
    const ds = useDataStore()
    ds.addBookmark(bm('keep'))
    await readImport('x.json', '{"bookmarks":[{"id":')
    expect(ds.bookmarks).toHaveLength(1)
    expect(toasts.join()).toContain('导入失败')
  })

  it('同一份备份导入两次：第二次不产生重复', () => {
    const ds = useDataStore()
    const f = backup({ categories: [cat('c1')], bookmarks: [bm('b1')], siblingGroups: [grp('g1', ['b1'])] })
    importFromDataInternal(f, '备份'); importFromDataInternal(f, '备份')
    expect([ds.bookmarks.length, ds.siblingGroups.length, ds.categories.filter(c => c.id === 'c1').length]).toEqual([1, 1, 1])
  })

  it('浏览器导出的书签 HTML 导入两次：第二次不产生重复', async () => {
    const html = '<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><DT><A HREF="https://a.example">A &amp; B</A></DL>'
    await readImport('b.html', html); await readImport('b.html', html)
    expect(useDataStore().bookmarks.map(b => b.title)).toEqual(['A & B'])
  })
})
