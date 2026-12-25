/** 导入文件自带的标签要能在界面上显示：HTML(TAGS) / CSV(tags) / Raindrop(tags) 都落成真正的标签定义 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('../../lib/toast.js', () => ({ toast: h.toast, toastWithUndo: vi.fn(), showConfirm: vi.fn(), showChoice: vi.fn(async () => 'flat') }))
vi.mock('../../lib/search.js', () => ({ clearSearchCache: vi.fn() }))
vi.mock('../../stores/app.js', () => ({ saveAppData: vi.fn(), debouncedSaveAppData: vi.fn() }))

import { importData } from '../../composables/domain/useDataIO.js'
import { useDataStore } from '../../stores/data.js'

let ds: ReturnType<typeof useDataStore>
const run = async (name: string, body: string) => {
  h.toast.mockClear()
  importData(new File([body], name))
  await vi.waitFor(() => expect(h.toast).toHaveBeenCalled())
}
/** 书签上能显示出来的标签名 */
const tagsOf = (title: string) => {
  const b = ds.bookmarks.find((x) => x.title === title && !x.deletedAt)!
  return Object.keys(b.attributes).map((id) => ds.attributeMap[id]).filter((a) => a && !a.deletedAt).map((a) => a.name)
}
const live = () => ds.customAttributes.filter((a) => !a.deletedAt).map((a) => a.name)

const files: Array<[string, string, string]> = [
  ['HTML', 'b.html', '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n<DT><A HREF="https://x.example/" TAGS="设计,Web Dev">x</A>\n</DL><p>'],
  ['CSV', 'b.csv', 'title,url,tags\nx,https://x.example/,设计;Web Dev'],
  ['Raindrop', 'b.json', JSON.stringify({ items: [{ title: 'x', link: 'https://x.example/', tags: ['设计', 'Web Dev', 5, ' '] }] })],
]

beforeEach(() => {
  ds = useDataStore()
  ds.bookmarks = []
  ds.customAttributes = []
  ds._syncMaps()
})

describe.each(files)('%s 导入标签', (_n, name, body) => {
  it('建出标签并保留原来的大小写与空格', async () => {
    await run(name, body)
    expect(tagsOf('x')).toEqual(['设计', 'Web Dev'])
    expect(live()).toHaveLength(2)
  })

  it('本地已有同名标签（不分大小写）就沿用', async () => {
    ds.addAttribute({ id: 'mine', name: 'web dev', type: 'boolean' })
    await run(name, body)
    expect(tagsOf('x')).toEqual(['设计', 'web dev'])
    expect(live()).toEqual(['web dev', '设计'])
  })

  it('书签已存在被跳过时，不留下没人用的标签', async () => {
    await run(name, body)
    for (const a of [...ds.customAttributes]) ds.deleteAttribute(a.id)
    await run(name, body)
    expect(live()).toEqual([])
  })

  it('同名标签删过之后再导入，仍能显示', async () => {
    await run(name, body)
    for (const a of [...ds.customAttributes]) ds.deleteAttribute(a.id)
    ds.bookmarks = []
    ds._syncMaps()
    await run(name, body)
    expect(tagsOf('x')).toEqual(['设计', 'Web Dev'])
  })
})
