import { describe, it, expect, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { parseMiMoReply } from '../../lib/ai/mimoReply.js'
import { parseTurnContentSegments } from '../../lib/ai/chatStreamParser.js'
import { saveCandidate } from '../../lib/ai/candidateSave.js'
import { useDataStore } from '../../stores/data.js'
import { getTagNames } from '../../utils.js'

describe('AI 推荐卡存入', () => {
  beforeEach(() => { setActivePinia(createPinia()) })

  it('流式和完整回复保留相同的描述、分类及标签，仅存入时建标签', () => {
    const ds = useDataStore()
    const card = { title: 'Example', url: 'https://example.org/', notes: ' ', description: '本地处理照片',
      tags: ['#Free', 'free', '本地处理', null], suggestedCategory: '工具' }
    const raw = '```ulink-card\n' + JSON.stringify(card) + '\n```'
    ds.categories = [{ id: 'tools', name: '工具', order: 1, icon: '', color: '' }]
    ds.customAttributes = [{ id: 'f', name: 'FREE', type: 'boolean' }]
    ds._syncMaps()
    const first = parseTurnContentSegments(raw, ds.categories, ds.customAttributes).allCandidates[0]
    const second = parseMiMoReply(raw, ds.categories, ds.customAttributes).candidates[0]
    expect(first).toEqual(second)
    expect(ds.customAttributes).toHaveLength(1)
    const bm = saveCandidate(ds, first)!
    expect(bm.notes).toBe('本地处理照片')
    expect(bm.categoryId).toBe('tools')
    expect(getTagNames(bm, ds.customAttributes)).toEqual(['FREE', '本地处理'])
    saveCandidate(ds, { ...second, url: 'https://second.example/' })
    expect(ds.customAttributes).toHaveLength(2)
  })

  it('不把展示胶囊、已删除标签、保留字段或标题当作备注和标签', () => {
    const ds = useDataStore()
    ds.customAttributes = [{ id: 'old', name: '已删', type: 'boolean', deletedAt: 1 },
      { id: 'is-group', name: '笔记', type: 'boolean' }]
    const bm = saveCandidate(ds, { title: 'A', url: 'https://example.org/', notes: '', highlight: 'A',
      tag: '智能推荐', tags: ['已删', '笔记'], suggestedAttrIds: ['old', 'is-group', 'dead-link'] })!
    expect(bm.notes).toBe('')
    expect(bm.attributes).toEqual({})
    expect(ds.customAttributes).toHaveLength(2)
  })
})
