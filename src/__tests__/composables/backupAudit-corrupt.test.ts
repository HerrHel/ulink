/**
 * 本机数据损坏后的加载：坏记录单独处理，原始内容另存，绝不回落成示例数据。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { loadData, saveData, takeDamageReport } from '../../stores/persist.js'
import { __testStorage, idbSet, idbGet } from '../../stores/storage.js'

const bm = (id: string, url: unknown = `https://${id}.example`) => ({
  id, title: `t-${id}`, url, username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized',
  parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1,
})
const lib = (bookmarks: unknown[]) => ({ categories: [], siblingGroups: [], customAttributes: [], _schemaVersion: 4, bookmarks })
const mine = () => Array.from({ length: 50 }, (_, i) => bm(`mine${i}`))

beforeEach(async () => {
  await __testStorage.clearAll()
  localStorage.clear()
  takeDamageReport()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('一条记录损坏', () => {
  it('其余全部保留，坏的那条清空坏字段；原始内容另存', async () => {
    const data = lib([...mine(), bm('broken', null), null])
    await idbSet('linkvault_v2', data)
    localStorage.setItem('linkvault_v2', JSON.stringify(data))

    const loaded = await loadData('main', true)
    expect(loaded.bookmarks).toHaveLength(51)
    expect(loaded.bookmarks.find(b => b.id === 'broken')).toMatchObject({ url: '', updatedAt: 1 })
    const report = takeDamageReport()!
    expect(report).toMatchObject({ repaired: 1, dropped: 1 })
    expect(JSON.parse(report.raw).bookmarks).toHaveLength(52)

    await saveData(loaded, 'main')
    expect((await idbGet('linkvault_v2')).bookmarks).toHaveLength(51)
  })

  it('缓存里有完好副本：直接用缓存，一条不丢', async () => {
    await idbSet('linkvault_v2', lib([bm('a', null)]))
    localStorage.setItem('linkvault_v2', JSON.stringify(lib([bm('a')])))
    const loaded = await loadData('main', true)
    expect(loaded.bookmarks[0].url).toBe('https://a.example')
  })
})

describe('整库读不出来', () => {
  it('给空库而不是示例数据', async () => {
    await idbSet('linkvault_v2', { bookmarks: 'x' })
    localStorage.setItem('linkvault_v2', '{坏掉的 JSON')
    const loaded = await loadData('main', true)
    expect(loaded.bookmarks).toEqual([])
    expect(loaded.siblingGroups).toEqual([])
    expect(takeDamageReport()).toBeTruthy()
  })
})
