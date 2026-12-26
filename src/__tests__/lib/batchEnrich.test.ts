import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => ({ ask: vi.fn(), enabled: true }))
vi.mock('../../lib/ai/mimoClient.js', async (orig) => ({
  ...(await orig<typeof import('../../lib/ai/mimoClient.js')>()),
  askMiMoRaw: h.ask,
  getMiMoConfig: () => ({ enabled: h.enabled, model: 'x' }),
}))
vi.mock('../../composables/domain/useEntitlement.js', async (orig) => ({
  ...(await orig<typeof import('../../composables/domain/useEntitlement.js')>()),
  refreshAiAccessSoon: vi.fn(),
}))

import {
  planBatchEnrich, parseEnrichReply, cleanTag, buildEnrichMessages, _resetEnrichTried,
  ENRICH_BATCH_SIZE, ENRICH_MAX_BATCHES, MAX_NEW_TAGS,
} from '../../lib/ai/batchEnrich.js'
import { applyDraftDiff } from '../../lib/ai/draftDiff.js'
import { createEnrichDraftDiff } from '../../lib/ai/enrichApply.js'
import { parseEnrichIntent } from '../../lib/ai/siteIntents.js'
import { dispatchSiteCommand } from '../../lib/ai/siteCommander.js'
import { popUndoAction, clearUndoStack, getUndoStackDepth } from '../../lib/ai/siteUndoStack.js'
import { createAiAgentToolRunner } from '../../composables/domain/useAiChatAgent.js'
import { inferToolExecStatus } from '../../lib/ai/toolResult.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { setLocale } from '../../i18n/index.js'
import type { Bookmark } from '../../types.js'

const bm = (i: number, extra: Partial<Bookmark> = {}): Bookmark => ({
  id: `b${i}`, title: `站点${i}`, url: `https://s${i}.example.com/secret/path?token=1`, icon: '', username: '', password: '',
  notes: '', categoryId: 'uncategorized', parentId: null, order: i, useCount: 0, attributes: {}, isExpanded: false,
  createdAt: 1, updatedAt: 1, ...extra,
} as Bookmark)

type Msgs = Array<{ role: string; content: string }>
/** 按消息里的条数逐条作答 */
const answer = (fn: (i: number, title: string) => { d?: string; t?: string[] }) => async (messages: Msgs) => {
  const lines = messages[1].content.split('\n').filter((l) => /^\d+\. /.test(l))
  return JSON.stringify(lines.map((l, k) => ({ i: k + 1, d: '', t: [], ...fn(k + 1, l.replace(/^\d+\. /, '')) })))
}
const both = { notes: true, tags: true }
let ds: ReturnType<typeof useDataStore>
const app = { save: vi.fn() } as never

function seed(list: Bookmark[], attrs: Array<{ id: string; name: string }> = []) {
  ds.bookmarks = list
  ds.customAttributes = attrs.map((a) => ({ ...a, type: 'boolean' as const }))
  ds._syncMaps()
}

beforeEach(() => {
  h.ask.mockReset()
  h.enabled = true
  _resetEnrichTried()
  clearUndoStack()
  setLocale('zh-CN')
  ds = useDataStore()
  seed([])
})

describe('planBatchEnrich', () => {
  it('656 条：一次最多 6 批、共用同一个提问编号，首批先单独完成，其余如实报剩余；接着再来补剩下的', async () => {
    seed(Array.from({ length: 656 }, (_, i) => bm(i)))
    let running = 0
    let firstDone = false
    let overlapFirst = false
    let peak = 0
    h.ask.mockImplementation(async (m: Msgs) => {
      running++
      peak = Math.max(peak, running)
      if (!firstDone && running > 1) overlapFirst = true
      await new Promise((r) => setTimeout(r, 1))
      running--
      firstDone = true
      return answer(() => ({ d: '示例网站的说明', t: ['开发'] }))(m)
    })
    const progress: number[] = []
    const plan = await planBatchEnrich(ds, both, { onProgress: (n) => progress.push(n) })
    const cap = ENRICH_BATCH_SIZE * ENRICH_MAX_BATCHES
    expect(h.ask).toHaveBeenCalledTimes(ENRICH_MAX_BATCHES)
    expect(new Set(h.ask.mock.calls.map((c) => c[1].turnId)).size).toBe(1)
    expect(h.ask.mock.calls[0][1].turnId).toMatch(/^[A-Za-z0-9_-]{8,64}$/)
    expect(overlapFirst).toBe(false)
    expect(peak).toBeLessThanOrEqual(3)
    expect(plan).toMatchObject({ total: 656, reviewed: cap, remaining: 656 - cap, error: '' })
    expect(progress[0]).toBe(0)
    expect(progress[progress.length - 1]).toBe(cap)

    const again = await planBatchEnrich(ds, both)
    const firstIds = new Set(plan.suggestions.map((s) => s.bookmark.id))
    expect(again.suggestions.some((s) => firstIds.has(s.bookmark.id))).toBe(false)
  })

  it('只发标题与域名；单条消息不超过服务端 4000 字上限', async () => {
    seed(Array.from({ length: 60 }, (_, i) => bm(i, { title: '很长的标题'.repeat(30) + i, username: 'me@x.io', password: 'pw-123' })),
      Array.from({ length: 200 }, (_, i) => ({ id: `a${i}`, name: `标签名字${i}` })))
    h.ask.mockImplementation(answer(() => ({ d: '说明' })))
    await planBatchEnrich(ds, both)
    for (const [m] of h.ask.mock.calls as Array<[Msgs]>) {
      for (const x of m) expect(x.content.length).toBeLessThanOrEqual(4000)
      expect(m[1].content).not.toMatch(/secret|token|me@x\.io|pw-123/)
    }
  })

  it('已有备注不动、已有标签不动；内网地址与密文不外发', async () => {
    seed([
      bm(1, { notes: '我写的' }),
      bm(2, { attributes: { dev: true } }),
      bm(3, { notes: '有', attributes: { dev: true } }),
      bm(4, { deletedAt: 5 }),
      bm(5, { title: '', url: 'http://192.168.1.1/' }),
    ], [{ id: 'dev', name: '开发' }])
    h.ask.mockImplementation(answer(() => ({ d: '新备注', t: ['开发'] })))
    const plan = await planBatchEnrich(ds, both)
    expect(plan.total).toBe(2)
    expect(plan.suggestions.map((s) => [s.bookmark.id, s.notes, s.tags])).toEqual([
      ['b1', undefined, ['开发']], ['b2', '新备注', undefined],
    ])
  })

  it('认不出的留空并计数；与分类同名的标签不建议', async () => {
    seed([bm(1), bm(2, { categoryId: 'c' })])
    ds.categories = [{ id: 'c', name: '设计', icon: '', color: '', order: 0 }]
    h.ask.mockImplementation(answer((i) => (i === 1 ? {} : { t: ['设计'] })))
    const plan = await planBatchEnrich(ds, both)
    expect(plan).toMatchObject({ unknown: 2, remaining: 0, suggestions: [] })
  })

  it('新标签有上限，零散的不建，现有标签沿用原来的写法', async () => {
    seed(Array.from({ length: 50 }, (_, i) => bm(i)), [{ id: 'x', name: 'GitHub' }])
    h.ask.mockImplementation(answer((i) => ({ t: i === 1 ? ['github'] : i === 2 ? ['只用一次'] : [`类${i % 12}`] })))
    const plan = await planBatchEnrich(ds, both)
    expect(plan.newTags.length).toBe(MAX_NEW_TAGS)
    expect(plan.newTags).not.toContain('只用一次')
    expect(plan.suggestions[0].tags).toEqual(['GitHub'])
  })

  it('中途停止：保留已完成的批次', async () => {
    seed(Array.from({ length: 200 }, (_, i) => bm(i)))
    const c = new AbortController()
    let n = 0
    h.ask.mockImplementation(async (m: Msgs, o: { signal: AbortSignal }) => {
      if (n++ === 0) return answer(() => ({ d: '说明' }))(m)
      c.abort()
      expect(o.signal.aborted).toBe(true)
      throw new Error('aborted')
    })
    const plan = await planBatchEnrich(ds, both, { signal: c.signal })
    expect(plan).toMatchObject({ aborted: true, error: '', reviewed: 50, remaining: 150 })
    expect(plan.suggestions).toHaveLength(50)
  })

  it('首批失败就停；后面某批失败时保留其余并报原因', async () => {
    seed(Array.from({ length: 150 }, (_, i) => bm(i)))
    h.ask.mockRejectedValueOnce(new Error('次数用完'))
    expect(await planBatchEnrich(ds, both)).toMatchObject({ error: '次数用完', reviewed: 0, remaining: 150 })
    expect(h.ask).toHaveBeenCalledTimes(1)
    h.ask.mockReset()
    h.ask.mockImplementation(answer(() => ({ d: '说明' })))
    h.ask.mockImplementationOnce(answer(() => ({ d: '说明' }))).mockRejectedValueOnce(new Error('断网'))
    expect(await planBatchEnrich(ds, both)).toMatchObject({ error: '断网', reviewed: 100, remaining: 50 })
  })

  it('AI 关闭时不发请求', async () => {
    h.enabled = false
    seed([bm(1)])
    expect((await planBatchEnrich(ds, both)).error).toBe('disabled')
    expect(h.ask).not.toHaveBeenCalled()
  })
})

describe('解析与清洗', () => {
  it('回复被截断或夹杂说明时，完整的条目仍可用', () => {
    expect(parseEnrichReply('好的：```json\n[{"i":1,"d":"含 } 与 \\" 引号","t":["a"]},{"i":2,"d":"半截')).toEqual([{ i: 1, d: '含 } 与 " 引号', t: ['a'] }])
    expect(parseEnrichReply('')).toEqual([])
  })
  it('标签去掉符号，保留名不可用', () => {
    expect(cleanTag('#「设计」')).toBe('设计')
    expect(cleanTag('is-group')).toBe('')
    expect(cleanTag('全部')).toBe('')
  })
  it('只补备注时不提标签', () => {
    const m = buildEnrichMessages(['a (a.com)'], ['开发'], { notes: true, tags: false }, [])
    expect(m.map((x) => x.content).join()).not.toContain('标签')
  })
})

describe('parseEnrichIntent', () => {
  it.each([
    ['补齐备注和标签', true, true, false],
    ['帮我把所有书签的备注和标签都补齐', true, true, false],
    ['批量补全标签', false, true, false],
    ['给没有标签的书签打上标签', false, true, false],
    ['给没有标签的书签补上备注', true, false, false],
    ['请给没有备注的书签补上备注。', true, false, false],
    ['重写所有备注', true, false, true],
    ['整理备注', true, false, true],
    ['/enrich', true, true, false],
    ['/enrich notes rewrite', true, false, true],
    ['/enrich tags', false, true, false],
    ['fill in missing notes and tags', true, true, false],
    ['add tags to all my bookmarks', false, true, false],
  ])('命中：%s', (q, notes, tags, rewrite) => {
    expect(parseEnrichIntent(q)).toEqual({ notes, tags, rewrite })
  })
  it.each(['帮我打标签', '给这个书签补备注', '给 GitHub 补备注', '不要补备注', '整理标签', '备注怎么写', '补齐备注后导出', '有哪些书签没有标签', 'add tags', '新建标签', '/enrichx', '整理书签'])(
    '不命中，交给大模型：%s', (q) => expect(parseEnrichIntent(q)).toBeNull(),
  )
  it('续做按钮的每种说法都认得（中英文）', async () => {
    const { t } = await import('../../i18n/index.js')
    for (const lang of ['zh-CN', 'en-US'] as const) {
      setLocale(lang)
      expect(parseEnrichIntent(t('aiCmd.enrichNextBoth'))).toEqual({ notes: true, tags: true, rewrite: false })
      expect(parseEnrichIntent(t('aiCmd.enrichNextNotes'))).toEqual({ notes: true, tags: false, rewrite: false })
      expect(parseEnrichIntent(t('aiCmd.enrichNextTags'))).toEqual({ notes: false, tags: true, rewrite: false })
      expect(parseEnrichIntent(t('aiCmd.enrichNextRewrite'))).toEqual({ notes: true, tags: false, rewrite: true })
    }
  })
})

describe('预览与写入', () => {
  const suggestions = () => [
    { bookmark: ds.bookmarkMap.b1, notes: '新一', tags: ['开发', '新标签'] },
    { bookmark: ds.bookmarkMap.b2, notes: '新二' },
    { bookmark: ds.bookmarkMap.b3, tags: ['新标签'] },
  ]
  beforeEach(() => seed([bm(1), bm(2, { notes: '原备注' }), bm(3)], [{ id: 'dev', name: '开发' }]))

  it('会替换已有备注的项默认不勾；原文与完整网址不进草稿', () => {
    const d = createEnrichDraftDiff(suggestions())
    expect(d.items.map((i) => i.selected)).toEqual([true, false, true])
    expect(JSON.stringify(d)).not.toMatch(/原备注|secret/)
  })

  it('应用后写入备注与标签、同名标签只建一次，撤销全部还原', async () => {
    const d = createEnrichDraftDiff(suggestions())
    expect((await applyDraftDiff(d, { ds, app })).appliedCount).toBe(2)
    const tag = ds.customAttributes.filter((a) => a.name === '新标签')
    expect(tag).toHaveLength(1)
    expect(ds.bookmarkMap.b1).toMatchObject({ notes: '新一', attributes: { dev: true, [tag[0].id]: true } })
    expect(ds.bookmarkMap.b2.notes).toBe('原备注')
    expect(ds.bookmarkMap.b3.attributes[tag[0].id]).toBe(true)
    expect(getUndoStackDepth()).toBe(1)
    await popUndoAction()!.revert()
    expect(ds.bookmarkMap.b1).toMatchObject({ notes: '', attributes: {} })
    expect(ds.bookmarkMap.b3.attributes).toEqual({})
    expect(ds.attributeMap[tag[0].id].deletedAt).toBeTruthy()
  })

  it('出预览后用户自己填了备注：不覆盖；应用后又改过：撤销不冲掉', async () => {
    const d = createEnrichDraftDiff([{ bookmark: ds.bookmarkMap.b1, notes: '新一' }, { bookmark: ds.bookmarkMap.b3, notes: '新三' }])
    ds.updateBookmark('b1', { notes: '我自己写的' })
    expect((await applyDraftDiff(d, { ds, app })).appliedCount).toBe(1)
    expect(ds.bookmarkMap.b1.notes).toBe('我自己写的')
    ds.updateBookmark('b3', { notes: '又改了' })
    await popUndoAction()!.revert()
    expect(ds.bookmarkMap.b3.notes).toBe('又改了')
  })
})

describe('/enrich 指令', () => {
  it('出预览卡片，不改数据；还有剩余时给出继续按钮', async () => {
    seed(Array.from({ length: 310 }, (_, i) => bm(i)))
    h.ask.mockImplementation(answer(() => ({ d: '说明', t: ['开发'] })))
    const r = await dispatchSiteCommand('补齐备注和标签', { ds, app, ui: {} as never })
    expect(r.actionCard?.type).toBe('draft_diff')
    expect(r.reply).toContain('还有 10 个没轮到')
    expect(r.suggestedReplies).toEqual(['继续补齐备注和标签'])
    expect(ds.bookmarks.every((b) => !b.notes)).toBe(true)
  })
  it('带着附件说的是附件，不当成整个库', async () => {
    seed([bm(1)])
    const r = await dispatchSiteCommand('补齐备注和标签', { ds, app, ui: {} as never, hasAttachments: true })
    expect(r.handled).toBe(false)
    expect(h.ask).not.toHaveBeenCalled()
  })
  it('都齐了 / 失败时如实说', async () => {
    expect((await dispatchSiteCommand('/enrich', { ds, app, ui: {} as never })).reply).toContain('没有需要补的')
    seed([bm(1)])
    h.ask.mockRejectedValue(new Error('网络断开'))
    const r = await dispatchSiteCommand('/enrich', { ds, app, ui: {} as never })
    expect(r).toMatchObject({ success: false })
    expect(r.reply).toContain('网络断开')
  })
})

describe('大模型在对话里调用 enrich_bookmarks', () => {
  const makeRunner = (userText?: string) => createAiAgentToolRunner({
    ds, ui: useUIStore(), t: ((k: string) => k) as never, tN: ((k: string) => k) as never, turnId: 'turn-abc-12345', userText,
  })
  const call = (field?: string) => ({ name: 'enrich_bookmarks', arguments: field ? { field } : {} })

  it('沿用那次提问的标识；一句话只跑一遍，再调被拦且不盖掉预览卡片；下一次提问可以继续', async () => {
    seed(Array.from({ length: 304 }, (_, i) => bm(i)))
    h.ask.mockImplementation(answer(() => ({ d: '说明' })))
    const runner = makeRunner()
    const turn = { steps: [], candidates: [], content: '' } as never as { actionCard?: unknown }
    await runner(turn as never, new AbortController(), call())
    expect(h.ask).toHaveBeenCalledTimes(ENRICH_MAX_BATCHES)
    expect(new Set(h.ask.mock.calls.map((c) => c[1].turnId))).toEqual(new Set(['turn-abc-12345']))
    const card = turn.actionCard
    expect(card).toBeTruthy()

    const again = await runner(turn as never, new AbortController(), call('tags'))
    expect(h.ask).toHaveBeenCalledTimes(ENRICH_MAX_BATCHES)
    expect(turn.actionCard).toBe(card)
    expect(inferToolExecStatus({ name: 'enrich_bookmarks', resultText: again })).toBe('not_executed')

    await makeRunner()(turn as never, new AbortController(), call())
    expect(h.ask.mock.calls.length).toBeGreaterThan(ENRICH_MAX_BATCHES)
  })

  it('整理未分类同样沿用提问标识，一句话只整理一遍', async () => {
    seed(Array.from({ length: 100 }, (_, i) => ({ ...bm(i), categoryId: 'uncategorized' })))
    h.ask.mockResolvedValue('[{"i":1,"c":"影音"},{"i":2,"c":"影音"}]')
    const runner = makeRunner()
    const turn = { steps: [], candidates: [], content: '' } as never as { actionCard?: unknown }
    await runner(turn as never, new AbortController(), { name: 'inbox_zero', arguments: {} })
    const n = h.ask.mock.calls.length
    expect(n).toBeGreaterThan(1)
    expect(new Set(h.ask.mock.calls.map((c) => c[1].turnId))).toEqual(new Set(['turn-abc-12345']))
    expect(turn.actionCard).toBeTruthy()
    const again = await runner(turn as never, new AbortController(), { name: 'preview_draft_diff', arguments: {} })
    expect(h.ask).toHaveBeenCalledTimes(n)
    expect(inferToolExecStatus({ name: 'inbox_zero', resultText: again })).toBe('not_executed')
  })

  it.each([
    ['帮我把备注和标签都弄好，谢谢啦', 'notes', true, true],
    ['把书签信息弄完整', 'tags', true, true],
    ['备注太少了帮我想想办法', 'notes', true, false],
    ['please sort out my missing tags somehow', 'tags', false, true],
  ])('范围以原话为准：%s（模型只传 %s）', async (text, field, notes, tags) => {
    seed([bm(1)])
    h.ask.mockImplementation(answer(() => ({ d: '说明', t: ['前端'] })))
    const turn = { steps: [], candidates: [], content: '' } as never as { actionCard?: { payload?: unknown } }
    await makeRunner(text)(turn as never, new AbortController(), call(field))
    const payload = JSON.stringify(turn.actionCard?.payload)
    expect(payload.includes('说明')).toBe(notes)
    expect(payload.includes('前端')).toBe(tags)
  })

  it('第一遍失败时允许重试', async () => {
    seed([bm(1)])
    h.ask.mockRejectedValueOnce(new Error('网络错误')).mockImplementation(answer(() => ({ d: '说明' })))
    const runner = makeRunner()
    const turn = { steps: [], candidates: [], content: '' } as never as { actionCard?: unknown }
    expect(await runner(turn as never, new AbortController(), call())).toMatch(/^未执行：/)
    await runner(turn as never, new AbortController(), call())
    expect(turn.actionCard).toBeTruthy()
  })
})
