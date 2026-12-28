/**
 * 导入书签 HTML 时把文件夹变成分类：解析归属（与扩展 flattenBookmarkTree 同规则）+ importData 的选择流程
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const h = vi.hoisted(() => ({
  toast: vi.fn(),
  track: vi.fn(),
  choice: vi.fn(async (..._args: unknown[]): Promise<string | null> => 'folders'),
}))
vi.mock('../../lib/toast.js', () => ({ toast: h.toast, toastWithUndo: vi.fn(), showConfirm: vi.fn() }))
// 分类方式在导入预览里选：h.choice 模拟用户在预览里的选择，返回 null = 取消
vi.mock('../../stores/importPreview.js', () => ({
  askImportPreview: async (req: { folders?: string[]; describe: (m: string) => { signature: string } }) => {
    const folderMode = req.folders ? await h.choice(req) : 'folders'
    return folderMode && { folderMode, restore: [], signature: req.describe(folderMode).signature }
  },
}))
vi.mock('../../lib/funnel.js', () => ({ trackFunnel: h.track }))
vi.mock('../../lib/search.js', () => ({ clearSearchCache: vi.fn() }))
vi.mock('../../stores/app.js', () => ({ saveAppData: vi.fn(), debouncedSaveAppData: vi.fn() }))

import { parseBookmarkHTMLWithFolders } from '../../lib/importParse.js'
import { importData } from '../../composables/domain/useDataIO.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { CAT_UNCATEGORIZED } from '../../config/constants.js'
import type { Bookmark, Category } from '../../types.js'

const a = (host: string) => `<DT><A HREF="https://${host}.example/">${host}</A>`
const dir = (name: string, body: string, attrs = '') => `<DT><H3 ADD_DATE="1"${attrs}>${name}</H3>\n<DL><p>\n${body}\n</DL><p>\n`
const file = (body: string) => `<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n${body}\n</DL><p>`

/** { 站点: 文件夹 } */
function foldersOf(html: string): Record<string, string> {
  const { bookmarks, folders } = parseBookmarkHTMLWithFolders(html)
  expect(folders).toHaveLength(bookmarks.length)
  return Object.fromEntries(bookmarks.map((b, i) => [b.title, folders[i]]))
}

describe('parseBookmarkHTMLWithFolders 文件夹归属', () => {
  it('Chrome 导出：书签栏不算文件夹；只认第一层，更深的并入；子文件夹之后的书签回到原位', () => {
    const html = file(
      dir('书签栏', a('bar') + dir('工作', a('w1') + dir('项目', a('deep') + dir('更深', a('deeper'))) + a('w2')) + a('bar2'), ' PERSONAL_TOOLBAR_FOLDER="true"')
      + dir('学习', a('s1')) + a('top'),
    )
    expect(foldersOf(html)).toEqual({
      bar: '', w1: '工作', deep: '工作', deeper: '工作', w2: '工作', bar2: '', s1: '学习', top: '',
    })
  })

  it.each(['其他书签', 'Other bookmarks', '收藏夹栏', 'Bookmarks Toolbar', '未分类'])('最外层的「%s」是根文件夹，里面的第一层才算', (root) => {
    expect(foldersOf(file(dir(root, a('x') + dir('菜谱', a('y')))))).toEqual({ x: '', y: '菜谱' })
  })

  it('根文件夹靠属性识别，不依赖语言', () => {
    expect(foldersOf(file(
      dir('Lesezeichenleiste', a('x'), ' PERSONAL_TOOLBAR_FOLDER="true"') + dir('Andere', a('y'), ' UNFILED_BOOKMARKS_FOLDER="true"'),
    ))).toEqual({ x: '', y: '' })
  })

  it('不在最外层的同名文件夹是用户自己建的，照常算', () => {
    expect(foldersOf(file(dir('书签栏', dir('其他书签', a('x')))))).toEqual({ x: '其他书签' })
  })

  it('带 <DD> 描述的文件夹：归属不丢，描述不进备注，也不影响后面的书签', () => {
    const html = file(
      a('before')
      + `<DT><H3>资料</H3>\n<DD>文件夹描述\n<DL><p>\n${a('in')}\n<DD>书签描述\n<DT><H3>子夹</H3>\n<DD>子夹描述\n<DL><p>\n${a('sub')}\n</DL><p>\n${a('in2')}\n</DL><p>\n`
      + a('after') + dir('旅行', a('trip')),
    )
    expect(foldersOf(html)).toEqual({ before: '', in: '资料', sub: '资料', in2: '资料', after: '', trip: '旅行' })
    const { bookmarks } = parseBookmarkHTMLWithFolders(html)
    expect(bookmarks.map((b) => b.notes)).toEqual(['', '书签描述', '', '', '', ''])
  })

  it('标签都闭合、<DL> 与 <DT> 同级的写法也认；空文件夹不影响后一个', () => {
    expect(foldersOf(`<DL><DT><H3>空夹</H3></DT><DT><H3>甲</H3></DT><DD>描述</DD><DL>${a('x')}</DL>${a('y')}</DL>`))
      .toEqual({ x: '甲', y: '' })
  })
})

describe('parseBookmarkHTMLWithFolders 子文件夹', () => {
  it('逐层由外到内；与所属文件夹或上层同名的不重复；离开子文件夹后复位', () => {
    const { bookmarks, subfolders } = parseBookmarkHTMLWithFolders(file(
      dir('书签栏', a('bar') + dir('Dev', a('d') + dir('前端', a('f') + dir('dev', a('same') + dir('组件库', a('ui')))) + a('d2')), ' PERSONAL_TOOLBAR_FOLDER="true"'),
    ))
    expect(Object.fromEntries(bookmarks.map((b, i) => [b.title, subfolders[i]]))).toEqual({
      bar: [], d: [], f: ['前端'], same: ['前端'], ui: ['前端', '组件库'], d2: [],
    })
  })
})

describe('importData 导入带文件夹的 HTML', () => {
  let ds: ReturnType<typeof useDataStore>
  const run = async (html: string) => {
    importData(new File([html], 'bookmarks.html', { type: 'text/html' }))
    await vi.waitFor(() => expect(h.toast).toHaveBeenCalled())
  }
  const live = () => ds.categories.filter((c) => !c.deletedAt)
  const byTitle = (title: string) => ds.bookmarks.find((b) => b.title === title) as Bookmark
  const catNameOf = (title: string) => ds.categoryMap[byTitle(title).categoryId]?.name

  beforeEach(() => {
    h.toast.mockClear()
    h.track.mockClear()
    ds = useDataStore()
    ds.customAttributes = []
    h.choice.mockReset()
    h.choice.mockResolvedValue('folders')
    ds.bookmarks = []
    ds.categories = [
      { id: CAT_UNCATEGORIZED, name: '未分类', icon: 'star', color: '', order: 0 },
      { id: 'cat-work', name: '工作', icon: 'star', color: '', order: 1 },
    ] as Category[]
    ds._syncMaps()
  })
  afterEach(() => { useUIStore().shareMode = null })

  const html = file(dir('书签栏', a('bar') + dir('工作', a('w')) + dir('学习', a('s') + dir('英语', a('en')))) + dir('学习', a('s2')))

  it('按文件夹：同名合用（含文件里重名的），根文件夹与嵌套文件夹不建分类，备注不带文件夹名', async () => {
    await run(html)
    expect(h.choice).toHaveBeenCalledTimes(1)
    expect((h.choice.mock.calls[0] as unknown as [{ folders: string[] }])[0].folders).toEqual(['工作', '学习'])
    expect(live().map((c) => c.name)).toEqual(['未分类', '工作', '学习'])
    expect(byTitle('w').categoryId).toBe('cat-work')
    expect(['s', 'en', 's2'].map(catNameOf)).toEqual(['学习', '学习', '学习'])
    expect(byTitle('bar').categoryId).toBe(CAT_UNCATEGORIZED)
    expect(ds.bookmarks.every((b) => b.notes === '')).toBe(true)
  })

  const tagsOf = (title: string) => Object.keys(byTitle(title).attributes).filter((id) => byTitle(title).attributes[id]).map((id) => ds.attributeMap[id]?.name)
  const events = () => h.track.mock.calls.flat()

  it('子文件夹转成标签：每层一个，同名标签合用', async () => {
    ds.customAttributes = [{ id: 'attr-en', name: '英语', type: 'boolean' }] as typeof ds.customAttributes
    ds._syncMaps()
    await run(file(dir('学习', a('s') + dir('英语', a('en') + dir('Grammar Book', a('g'))))))
    expect((h.choice.mock.calls[0] as unknown as [{ subfolders: string[] }])[0].subfolders).toEqual(['英语', 'Grammar Book'])
    expect(tagsOf('s')).toEqual([])
    expect(tagsOf('en')).toEqual(['英语'])
    expect(tagsOf('g')).toEqual(['英语', 'Grammar Book'])
    expect(byTitle('en').attributes['attr-en']).toBe(true)
    expect(ds.customAttributes.map((x) => x.name)).toEqual(['英语', 'Grammar Book'])
    expect(catNameOf('g')).toBe('学习')
    expect(events()).toEqual(['import_file', 'import_nested', 'import_nested_tags'])
  })

  it('不转标签：子文件夹并入上一层分类，不建标签', async () => {
    h.choice.mockResolvedValue('merged')
    await run(html)
    expect(catNameOf('en')).toBe('学习')
    expect(ds.customAttributes).toEqual([])
    expect(events()).toEqual(['import_file', 'import_nested'])
  })

  it('子文件夹里都是已有或文件内重复的网址：不留空标签', async () => {
    await run(file(dir('学习', a('old'))))
    h.track.mockClear()
    h.toast.mockClear()
    await run(file(dir('学习', dir('旧', a('old')) + a('x') + dir('重复', a('x')))))
    expect((h.choice.mock.calls[1] as unknown as [{ subfolders?: string[] }])[0].subfolders).toBeUndefined()
    expect(ds.customAttributes).toEqual([])
    expect(events()).toEqual(['import_file'])
  })

  it('文件夹叫「全部」：落到未分类，不挂到虚拟分类 all 上', async () => {
    ds.categories = [{ id: 'all', name: '全部', icon: 'star', color: '', order: 0 }, ...ds.categories] as Category[]
    ds._syncMaps()
    await run(file(dir('全部', a('x'))))
    expect(byTitle('x').categoryId).toBe(CAT_UNCATEGORIZED)
    expect(live()).toHaveLength(3)
  })

  it('CSV 的分类列写「全部」：同样落到未分类（迁移步骤兜底）', async () => {
    ds.categories = [{ id: 'all', name: '全部', icon: 'star', color: '', order: 0 }, ...ds.categories] as Category[]
    ds._syncMaps()
    importData(new File(['title,url,category\nx,https://x.example/,全部\nw,https://w.example/,工作'], 'b.csv', { type: 'text/csv' }))
    await vi.waitFor(() => expect(h.toast).toHaveBeenCalled())
    expect(byTitle('x').categoryId).toBe(CAT_UNCATEGORIZED)
    expect(byTitle('w').categoryId).toBe('cat-work')
    expect(live()).toHaveLength(3)
  })

  it('都放进未分类：不建分类', async () => {
    h.choice.mockResolvedValue('flat')
    await run(html)
    expect(ds.bookmarks).toHaveLength(5)
    expect(ds.bookmarks.every((b) => b.categoryId === CAT_UNCATEGORIZED)).toBe(true)
    expect(live()).toHaveLength(2)
    expect(ds.customAttributes).toEqual([])
  })

  it('取消：什么都不导入', async () => {
    h.choice.mockResolvedValue(null)
    importData(new File([html], 'bookmarks.html'))
    await vi.waitFor(() => expect(h.choice).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 0))
    expect(ds.bookmarks).toHaveLength(0)
    expect(h.toast).not.toHaveBeenCalled()
    expect(h.track).not.toHaveBeenCalled()
  })

  it('没有用户文件夹（只有书签栏）：预览里没有分类选项', async () => {
    await run(file(dir('书签栏', a('x'))))
    expect(h.choice).not.toHaveBeenCalled()
    expect(byTitle('x').categoryId).toBe(CAT_UNCATEGORIZED)
  })

  it('文件夹里全是已有书签：不为它建空分类；再导一次不再询问', async () => {
    await run(file(dir('旧夹', a('old'))))
    ds.categories = ds.categories.filter((c) => c.name !== '旧夹')
    ds._syncMaps()
    await run(file(dir('旧夹', a('old')) + dir('新夹', a('new'))))
    await vi.waitFor(() => expect(byTitle('new')).toBeTruthy())
    expect((h.choice.mock.calls[1] as unknown as [{ folders: string[] }])[0].folders).toEqual(['新夹'])
    expect(live().map((c) => c.name)).toEqual(['未分类', '工作', '新夹'])
    h.toast.mockClear()
    await run(file(dir('新夹', a('new'))))
    expect(h.choice).toHaveBeenCalledTimes(2)
  })

  it('分享只读态：不弹选择、不导入', async () => {
    useUIStore().shareMode = { kind: 'group', id: 'g' }
    importData(new File([html], 'bookmarks.html'))
    await new Promise((r) => setTimeout(r, 50))
    expect(h.choice).not.toHaveBeenCalled()
    expect(ds.bookmarks).toHaveLength(0)
  })
})
