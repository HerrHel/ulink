/** 会员「连续补齐剩下的」：扣次上限、直接写入、停止 / 出错保留、整批撤销 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ ask: vi.fn(), pro: true, confirm: vi.fn(async (_m: string) => true) }))
vi.mock('../../lib/ai/llmClient.js', async (orig) => ({
  ...(await orig<typeof import('../../lib/ai/llmClient.js')>()),
  askLlmRaw: h.ask,
  getLlmConfig: () => ({ enabled: true, model: 'x' }),
}))
vi.mock('../../composables/domain/useEntitlement.js', async (orig) => ({
  ...(await orig<typeof import('../../composables/domain/useEntitlement.js')>()),
  refreshAiAccessSoon: vi.fn(),
  useEntitlement: () => ({ checkAiEnrichQuota: () => ({ isPro: h.pro }) }),
}))
vi.mock('../../lib/toast.js', async (orig) => ({ ...(await orig<typeof import('../../lib/toast.js')>()), showConfirm: h.confirm }))

import { _resetEnrichTried } from '../../lib/ai/batchEnrich.js'
import { MAX_NEW_TAGS_PER_RUN } from '../../lib/ai/siteCommands/enrichAll.js'
import { parseEnrichIntent } from '../../lib/ai/siteIntents.js'
import { dispatchSiteCommand } from '../../lib/ai/siteCommander.js'
import { clearUndoStack, getUndoStackDepth, popUndoAction } from '../../lib/ai/siteUndoStack.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { setLocale, t } from '../../i18n/index.js'
import type { Bookmark } from '../../types.js'

const ALL = '连续补齐剩下的备注和标签'
const bm = (i: number, extra: Partial<Bookmark> = {}) => ({
  id: `b${i}`, title: `站点${i}`, url: `https://s${i}.example.com/`, icon: '', username: '', password: '', notes: '', categoryId: 'uncategorized',
  parentId: null, order: i, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1, ...extra,
}) as Bookmark
type Msgs = Array<{ content: string }>
const answer = (fn: (title: string) => { d?: string; t?: string[] }) => async (m: Msgs) =>
  JSON.stringify(m[1].content.split('\n').filter((l) => /^\d+\. /.test(l)).map((l, k) => ({ i: k + 1, d: '', t: [], ...fn(l) })))
const good = answer(() => ({ d: '说明', t: ['开发'] }))
const fail = (message: string, extra: object) => Object.assign(new Error(message), extra)
const turns = () => new Set(h.ask.mock.calls.map((c) => c[1].turnId)).size

let ds: ReturnType<typeof useDataStore>
const save = vi.fn(async (): Promise<boolean> => true)
const run = (q = ALL, signal?: AbortSignal, onProgress?: (a: number, b: number) => void) =>
  dispatchSiteCommand(q, { ds, app: { save } as never, ui: useUIStore(), signal, onProgress })
function seed(n: number, extra: (i: number) => Partial<Bookmark> = () => ({})) {
  ds.bookmarks = Array.from({ length: n }, (_, i) => bm(i, extra(i)))
  ds.customAttributes = []
  ds._syncMaps()
}
const filled = () => ds.bookmarks.filter((b) => b.notes === '说明').length

beforeEach(() => {
  h.ask.mockReset().mockImplementation(good)
  h.confirm.mockReset().mockResolvedValue(true)
  h.pro = true
  save.mockReset().mockResolvedValue(true)
  _resetEnrichTried()
  clearUndoStack()
  setLocale('zh-CN')
  ds = useDataStore()
})
afterEach(() => { vi.useRealTimers() })

describe('连续补齐', () => {
  it('按钮的说法都认得（中英文），重写不能连续', () => {
    for (const lang of ['zh-CN', 'en-US'] as const) {
      setLocale(lang)
      expect(parseEnrichIntent(t('aiCmd.enrichAllBoth'))).toEqual({ notes: true, tags: true, rewrite: false, auto: true })
      expect(parseEnrichIntent(t('aiCmd.enrichAllNotes'))).toMatchObject({ notes: true, tags: false, auto: true })
      expect(parseEnrichIntent(t('aiCmd.enrichAllTags'))).toMatchObject({ notes: false, tags: true, auto: true })
    }
    expect(parseEnrichIntent('连续重写所有备注')).toBeNull()
  })

  it('700 条：说明最多 3 次、实际 3 次；已有备注不动；整批一次撤销', async () => {
    seed(700, (i) => (i === 3 ? { notes: '我写的' } : {}))
    const progress: number[][] = []
    const r = await run(ALL, undefined, (a, b) => progress.push([a, b]))
    expect(h.confirm.mock.calls[0][0]).toMatch(/700 个书签[\s\S]*最多用 3 次/)
    expect(turns()).toBe(3)
    expect(filled()).toBe(699)
    expect(ds.bookmarkMap.b3.notes).toBe('我写的')
    expect(r.reply).toContain('已为 700 个书签补上内容')
    expect(r.suggestedReplies).toEqual([])
    expect(progress[progress.length - 1]).toEqual([700, 700])
    expect(getUndoStackDepth()).toBe(1)
    await popUndoAction()!.revert()
    expect(filled()).toBe(0)
    expect(ds.bookmarks.every((b) => !Object.keys(b.attributes).length)).toBe(true)
    expect(ds.bookmarkMap.b3.notes).toBe('我写的')
  })

  it('点了取消：不发请求、不改数据', async () => {
    seed(10)
    h.confirm.mockResolvedValue(false)
    expect((await run()).reply).toContain('没有开始')
    expect(h.ask).not.toHaveBeenCalled()
  })

  it('免费用户只按普通的一批出预览', async () => {
    h.pro = false
    seed(310)
    const r = await run()
    expect(r.actionCard?.type).toBe('draft_diff')
    expect(r.reply).toContain('会员功能')
    expect(turns()).toBe(1)
    expect(filled()).toBe(0)
  })

  it('普通补齐：会员应用后才出现「连续补齐」，免费没有', async () => {
    seed(310)
    const next = async () => ((await run('补齐备注和标签')).actionCard!.payload as { diff?: { nextReplies?: string[] } } & { nextReplies?: string[] })
    expect(JSON.stringify(await next())).toContain(ALL)
    _resetEnrichTried()
    h.pro = false
    expect(JSON.stringify(await next())).not.toContain(ALL)
  })

  it('AI 老是漏答：不超过说好的次数，剩下的如实报', async () => {
    seed(600)
    h.ask.mockImplementation(async () => '[{"i":1,"d":"说明","t":[]}]')
    const r = await run()
    expect(turns()).toBe(2)
    expect(r.reply).toContain('还有 588 个没处理')
    expect(r.suggestedReplies).toEqual([ALL])
  })

  it('中途停止：停下前写好的保留，可撤销', async () => {
    seed(700)
    const c = new AbortController()
    h.ask.mockImplementation(async (m: Msgs) => {
      if (h.ask.mock.calls.length === 8) { c.abort(); throw new Error('aborted') }
      return good(m)
    })
    const r = await run(ALL, c.signal)
    expect(r.keepOnAbort).toBe(true)
    expect(r.reply).toContain('已停下')
    expect(filled()).toBe(350)
    await popUndoAction()!.revert()
    expect(filled()).toBe(0)
  })

  it('额度用完：立刻停，不等待重试', async () => {
    seed(700)
    h.ask.mockImplementation(async (m: Msgs) => {
      if (h.ask.mock.calls.length > 6) throw fail('今天的次数用完了', { status: 429, code: 'quota_exceeded' })
      return good(m)
    })
    const r = await run()
    expect(h.ask).toHaveBeenCalledTimes(7)
    expect(r.reply).toContain('今天的次数用完了')
    expect(filled()).toBe(300)
  })

  it('撞上每分钟限流：等一会儿用同一个标识再试，不多扣', async () => {
    vi.useFakeTimers()
    seed(60)
    h.ask.mockRejectedValueOnce(fail('太快了', { status: 429, code: 'Rate limit exceeded' }))
    const p = run()
    await vi.advanceTimersByTimeAsync(62000)
    expect((await p).reply).toContain('已为 60 个')
    expect(turns()).toBe(1)
  })

  it('换到另一个空间：结果不写进去，撤销也留到切回来', async () => {
    seed(700)
    const ui = useUIStore()
    h.ask.mockImplementation(async (m: Msgs) => {
      if (h.ask.mock.calls.length === 7) ui.curSpace = 'vault'
      return good(m)
    })
    await run()
    expect(filled()).toBe(300)
    expect(h.ask.mock.calls.length).toBeLessThanOrEqual(12)
    expect(await popUndoAction()!.revert()).toContain('另一个空间')
    expect(filled()).toBe(300)
    ui.curSpace = 'main'
    await popUndoAction()!.revert()
    expect(filled()).toBe(0)
  })

  it('本机存不下：停下并说明', async () => {
    seed(700)
    save.mockResolvedValue(false)
    expect((await run()).reply).toContain('本机保存失败')
    expect(turns()).toBe(1)
  })

  it('整次新建的标签有总上限', async () => {
    seed(3000)
    h.ask.mockImplementation(async (m: Msgs) => {
      const n = Math.floor((h.ask.mock.calls.length - 1) / 6)
      let k = 0
      return answer(() => ({ d: '说明', t: [`类${n}-${k++ % 8}`] }))(m)
    })
    await run()
    expect(turns()).toBe(10)
    expect(ds.customAttributes.filter((a) => !a.deletedAt).length).toBe(MAX_NEW_TAGS_PER_RUN)
  })
})
