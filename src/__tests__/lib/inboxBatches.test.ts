/** 整理未分类：一次整理自动分批、共用一个提问标识（服务端只扣一次 AI 次数） */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ask = vi.hoisted(() => vi.fn())
vi.mock('../../lib/ai/mimoClient.js', () => ({ askMiMoRaw: ask, getMiMoConfig: () => ({ enabled: true }) }))

import { classifyWithLlm, LLM_CLASSIFY_MAX_BATCHES, LLM_CLASSIFY_MAX_ITEMS } from '../../lib/ai/inboxLlmClassify.js'
import { MAX_NEW_CATEGORIES } from '../../lib/ai/inboxNewCategory.js'
import type { Category } from '../../types.js'

const cats = [{ id: 'c1', name: '工具' }] as Category[]
const items = (n: number) => Array.from({ length: n }, (_, i) => ({ id: 'b' + i, title: '站' + i }))
type Call = [Array<{ content: string }>, { turnId?: string }]
const lines = (c: Call) => c[0][1].content.split('书签：\n')[1].split('\n').length
const all = (c: Call, name: string) => JSON.stringify(Array.from({ length: lines(c) }, (_, i) => ({ i: i + 1, c: name })))
const turnIds = () => new Set((ask.mock.calls as unknown as Call[]).map((c) => c[1].turnId))

describe('整理未分类分批', () => {
  beforeEach(() => { ask.mockReset(); ask.mockImplementation(async (...c: unknown[]) => all(c as Call, '工具')) })

  it('200 条分几批看完，各批带同一个标识；不同次整理标识不同；报告进度', async () => {
    const progress: number[] = []
    const r = await classifyWithLlm(items(200), cats, { onProgress: (d) => progress.push(d) })
    expect(ask).toHaveBeenCalledTimes(Math.ceil(200 / LLM_CLASSIFY_MAX_ITEMS))
    expect(r.assignments.size).toBe(200)
    expect(r).toMatchObject({ sentCount: 200, unsentIds: [] })
    expect(progress[0]).toBe(0)
    expect(progress[progress.length - 1]).toBe(200)
    expect(turnIds().size).toBe(1)
    expect([...turnIds()][0]).toMatch(/^[A-Za-z0-9_-]{8,64}$/)
    await classifyWithLlm(items(1), cats)
    expect(turnIds().size).toBe(2)
  })

  it('由对话发起时沿用那次提问的标识', async () => {
    await classifyWithLlm(items(100), cats, { turnId: 'trace-12345678' })
    expect([...turnIds()]).toEqual(['trace-12345678'])
  })

  it('超过一次整理的上限：只跑到上限，其余如实报没轮到', async () => {
    const cap = LLM_CLASSIFY_MAX_ITEMS * LLM_CLASSIFY_MAX_BATCHES
    const r = await classifyWithLlm(items(cap + 7), cats)
    expect(ask).toHaveBeenCalledTimes(LLM_CLASSIFY_MAX_BATCHES)
    expect(r.unsentIds).toHaveLength(7)
  })

  it('首批失败就停，不重复请求', async () => {
    ask.mockRejectedValue(new Error('次数用完'))
    const r = await classifyWithLlm(items(200), cats)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({ error: '次数用完' })
    expect(r.assignments.size).toBe(0)
  })

  it('后面某批失败：已看完的照用，失败那批算没轮到', async () => {
    let n = 0
    ask.mockImplementation(async (...c: unknown[]) => { if (++n === 2) throw new Error('断网'); return all(c as Call, '工具') })
    const r = await classifyWithLlm(items(240), cats)
    expect(r.error).toBeUndefined()
    expect(r.assignments.size).toBe(160)
    expect(r.unsentIds).toHaveLength(80)
  })

  it('新分类跨批沿用同名、合计不超上限，条数门槛按整次算', async () => {
    let n = 0
    ask.mockImplementation(async (...c: unknown[]) => {
      const k = n++
      if (k === 0) return all(c as Call, '影音')
      expect((c as Call)[0][1].content).toContain('影音')
      // 每批各有 1 条「游戏」，单看哪一批都不够 2 条；另外冒出一堆不同的新分类
      return JSON.stringify([{ i: 1, c: '影音' }, { i: 2, c: '游戏' }, ...Array.from({ length: 6 }, (_, j) => [{ i: 3 + j * 2, c: `新类${k}${j}` }, { i: 4 + j * 2, c: `新类${k}${j}` }]).flat()])
    })
    const r = await classifyWithLlm(items(240), cats)
    const names = new Set(r.assignments.values())
    expect(names.size).toBeLessThanOrEqual(MAX_NEW_CATEGORIES)
    expect(names).toContain('newcat:影音')
    expect(names).toContain('newcat:游戏')
  })

  it('中途停止：不再发新的批次，已看完的保留', async () => {
    const ac = new AbortController()
    ask.mockImplementationOnce(async (...c: unknown[]) => { ac.abort(); return all(c as Call, '工具') })
    const r = await classifyWithLlm(items(240), cats, { signal: ac.signal })
    expect(ask).toHaveBeenCalledTimes(1)
    expect(r.assignments.size).toBe(80)
    expect(r.unsentIds).toHaveLength(160)
  })
})
