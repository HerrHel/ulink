import { describe, it, expect, beforeEach, vi } from 'vitest'
import { classifyWithLlm, mapLlmClassifyReply } from '../../lib/ai/inboxLlmClassify.js'
import {
  createNewCategoryResolver,
  sanitizeNewCategoryName,
  toNewCategoryId,
  MAX_NEW_CATEGORIES,
  MIN_NEW_CATEGORY_ITEMS,
} from '../../lib/ai/inboxNewCategory.js'
import { createInboxZeroDraftDiff, applyDraftDiff } from '../../lib/ai/draftDiff.js'
import { popUndoAction, clearUndoStack } from '../../lib/ai/siteUndoStack.js'
import type { Category } from '../../types.js'

// 2026-12-10 实测：账号只剩「免费工具合集」等宽泛分类时，/inbox 只许在现有分类里挑，
// 27 条演示书签里 21 条被塞进「免费工具合集」。改为可建议新分类（确认应用时才建，可撤销）。

const askMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/ai/mimoClient.js', () => ({
  askMiMoRaw: askMock,
  getMiMoConfig: () => ({ enabled: true }),
}))

/** 最小数据层：只实现解析器与 applyDraftDiff 用到的方法 */
function makeStore(categories: Category[], bookmarks: any[] = []) {
  const ds: any = {
    categories: [...categories],
    bookmarks,
    siblingGroups: [],
    get bookmarkMap() {
      return Object.fromEntries(ds.bookmarks.map((b: any) => [b.id, b]))
    },
    addCategory: vi.fn((c: Category) => { ds.categories.push(c) }),
    restoreCategory: vi.fn((id: string) => {
      const c = ds.categories.find((x: Category) => x.id === id)
      if (c) delete c.deletedAt
    }),
    deleteCategory: vi.fn((id: string) => {
      const c = ds.categories.find((x: Category) => x.id === id)
      if (c) c.deletedAt = Date.now()
    }),
    updateBookmark: vi.fn((id: string, ch: any) => Object.assign(ds.bookmarks.find((b: any) => b.id === id), ch)),
    updateGroup: vi.fn(),
  }
  return ds
}

describe('mapLlmClassifyReply — 现有分类与新分类建议', () => {
  const sendable = Array.from({ length: 16 }, (_, i) => ({ id: `b${i + 1}`, text: `站点${i + 1}` }))
  const byName = new Map([['免费工具合集', 'tools']])

  it('现有分类名命中现有 id；新名字返回哨兵 id，同名（忽略大小写）合并', () => {
    const reply = JSON.stringify([
      { i: 1, c: '免费工具合集' },
      { i: 2, c: '邮箱', n: 1 },
      { i: 3, c: 'AI', n: 1 },
      { i: 4, c: 'ai' },
      { i: 5, c: '邮箱' },
    ])
    const m = mapLlmClassifyReply(reply, sendable, byName)
    expect(m.get('b1')).toBe('tools')
    expect(m.get('b2')).toBe(toNewCategoryId('邮箱'))
    expect(m.get('b5')).toBe(toNewCategoryId('邮箱'))
    expect(m.get('b3')).toBe(toNewCategoryId('AI'))
    expect(m.get('b4')).toBe(toNewCategoryId('AI'))
  })

  it(`新分类至少 ${MIN_NEW_CATEGORY_ITEMS} 条才建，只有 1 条的留在未分类`, () => {
    const reply = JSON.stringify([{ i: 1, c: '视频', n: 1 }, { i: 2, c: '音乐', n: 1 }, { i: 3, c: '游戏', n: 1 }, { i: 4, c: '游戏', n: 1 }])
    const m = mapLlmClassifyReply(reply, sendable, byName)
    expect(m.has('b1')).toBe(false)
    expect(m.has('b2')).toBe(false)
    expect(m.get('b3')).toBe(toNewCategoryId('游戏'))
  })

  it(`新分类最多 ${MAX_NEW_CATEGORIES} 个：按条数多的优先，不再先到先得`, () => {
    // 先出现的 4 组各 2 条，后出现的 3 组各 3 条：上限 5 个时 3 条的三组全部入选，2 条的只留前两组
    const plan: Array<[string, number]> = [['甲', 2], ['乙', 2], ['丙', 2], ['丁', 2], ['邮箱', 3], ['游戏', 3]]
    const items: Array<{ i: number; c: string; n: number }> = []
    let i = 1
    for (const [c, n] of plan) for (let k = 0; k < n; k++) items.push({ i: i++, c, n: 1 })
    const m = mapLlmClassifyReply(JSON.stringify(items), sendable, byName)
    const names = new Set([...m.values()])
    expect(names.size).toBe(MAX_NEW_CATEGORIES)
    expect(names.has(toNewCategoryId('邮箱'))).toBe(true)
    expect(names.has(toNewCategoryId('游戏'))).toBe(true)
    expect(names.has(toNewCategoryId('甲'))).toBe(true)
    expect(names.has(toNewCategoryId('乙'))).toBe(true)
    expect(names.has(toNewCategoryId('丙'))).toBe(true)
    expect(names.has(toNewCategoryId('丁'))).toBe(false)
  })

  it('清洗新分类名：去引号与首尾标点；保留名与空名丢弃', () => {
    expect(sanitizeNewCategoryName('「学习」')).toBe('学习')
    expect(sanitizeNewCategoryName('  游戏。 ')).toBe('游戏')
    expect(sanitizeNewCategoryName('未分类')).toBe('')
    expect(sanitizeNewCategoryName('“”')).toBe('')
    const m = mapLlmClassifyReply(JSON.stringify([{ i: 1, c: '未分类', n: 1 }, { i: 2, c: '全部' }]), sendable, byName)
    expect(m.size).toBe(0)
  })
})

describe('classifyWithLlm — 没有任何现有分类也送审', () => {
  beforeEach(() => askMock.mockReset())

  it('分类列表为空时照样请求，并返回新分类建议', async () => {
    askMock.mockResolvedValue('[{"i":1,"c":"邮箱","n":1},{"i":2,"c":"邮箱","n":1}]')
    const res = await classifyWithLlm(
      [{ id: 'a', title: 'QQ邮箱', url: 'https://mail.qq.com' }, { id: 'b', title: '网易邮箱', url: 'https://mail.163.com' }],
      [],
    )
    expect(askMock).toHaveBeenCalledTimes(1)
    expect(res.assignments.get('a')).toBe(toNewCategoryId('邮箱'))
  })

  it('提示词允许建议新分类并给出上限', async () => {
    askMock.mockResolvedValue('[]')
    await classifyWithLlm([{ id: 'a', title: 'x' }], [{ id: 'tools', name: '免费工具合集' } as Category])
    const system = askMock.mock.calls[0][0][0].content as string
    expect(system).toContain('建议一个新分类')
    expect(system).toContain(String(MAX_NEW_CATEGORIES))
    expect(system).toContain(`至少要装下 ${MIN_NEW_CATEGORY_ITEMS} 条`)
    expect(system).not.toContain('不得新造')
  })
})

describe('createNewCategoryResolver — 确认应用时才落成分类', () => {
  it('同名在用分类直接复用，不新建', () => {
    const ds = makeStore([{ id: 'c1', name: '邮箱', icon: '', color: '', order: 0 } as Category])
    const r = createNewCategoryResolver(ds)
    expect(r.resolve(toNewCategoryId('邮箱'))).toBe('c1')
    expect(ds.addCategory).not.toHaveBeenCalled()
    expect(r.touched).toEqual([])
  })

  it('同名软删分类恢复使用；没有才新建，同名只建一次；非哨兵 id 原样返回', () => {
    const ds = makeStore([
      { id: 'ai', name: 'AI', icon: '', color: '', order: 0, deletedAt: 1 } as Category,
      { id: 'tools', name: '免费工具合集', icon: '', color: '', order: 1 } as Category,
    ])
    const r = createNewCategoryResolver(ds)
    expect(r.resolve(toNewCategoryId('ai'))).toBe('ai')
    expect(ds.restoreCategory).toHaveBeenCalledWith('ai')
    const a = r.resolve(toNewCategoryId('游戏'))
    const b = r.resolve(toNewCategoryId('游戏'))
    expect(a).toBe(b)
    expect(ds.addCategory).toHaveBeenCalledTimes(1)
    expect(ds.categories.find((c: Category) => c.id === a)?.name).toBe('游戏')
    expect(r.resolve('tools')).toBe('tools')
  })

  it('撤销只删本次新建 / 恢复且已经空了的分类', () => {
    const ds = makeStore([], [{ id: 'x', categoryId: 'uncategorized' }])
    const r = createNewCategoryResolver(ds)
    const empty = r.resolve(toNewCategoryId('学习'))!
    const used = r.resolve(toNewCategoryId('开发'))!
    ds.bookmarks[0].categoryId = used
    r.revert()
    expect(ds.deleteCategory).toHaveBeenCalledWith(empty)
    expect(ds.deleteCategory).not.toHaveBeenCalledWith(used)
  })
})

describe('draftDiff — 新分类建议的草稿与应用', () => {
  beforeEach(() => clearUndoStack())

  it('草稿标注「新建分类」，应用时建分类并移入，撤销后书签回未分类、空分类删除', async () => {
    const bm = { id: 'q', title: 'QQ邮箱', url: 'https://mail.qq.com', categoryId: 'uncategorized', parentId: null }
    const ds = makeStore([{ id: 'tools', name: '免费工具合集', icon: '', color: '', order: 0 } as Category], [bm])
    const app: any = { save: vi.fn() }
    const payload = createInboxZeroDraftDiff({
      assignableClusters: [{ suggestedCategoryId: toNewCategoryId('邮箱'), suggestedCategoryName: '邮箱', bookmarks: [bm as any] }],
      relations: [],
      bookmarkMap: { q: bm as any },
      categoryMap: {},
    })
    expect(payload.items[0].after?.categoryName).toBe('邮箱（新建分类）')

    const res = await applyDraftDiff(payload, { ds, app })
    expect(res.appliedCount).toBe(1)
    const created = ds.categories.find((c: Category) => c.name === '邮箱')
    expect(created).toBeTruthy()
    expect(bm.categoryId).toBe(created.id)

    await popUndoAction()!.revert()
    expect(bm.categoryId).toBe('uncategorized')
    expect(ds.deleteCategory).toHaveBeenCalledWith(created.id)
  })

  it('没勾选的新分类项不会建分类', async () => {
    const bm = { id: 'q', title: 'QQ邮箱', url: 'https://mail.qq.com', categoryId: 'uncategorized', parentId: null }
    const ds = makeStore([], [bm])
    const payload = createInboxZeroDraftDiff({
      assignableClusters: [{ suggestedCategoryId: toNewCategoryId('邮箱'), suggestedCategoryName: '邮箱', bookmarks: [bm as any] }],
      relations: [],
      bookmarkMap: { q: bm as any },
    })
    payload.items[0].selected = false
    await applyDraftDiff(payload, { ds, app: { save: vi.fn() } as any })
    expect(ds.addCategory).not.toHaveBeenCalled()
  })
})
