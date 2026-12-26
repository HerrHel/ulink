/**
 * 重复书签合并 / 撤回之后的多设备同步（2026-12-26）
 * 甲、乙各跑一整份真实代码，共用内存云端，见 helpers/twoDevices.ts。
 * 使用次数按设计各设备自己记，不比较。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createCloud, Device, settle, type Cloud } from '../helpers/twoDevices.js'

const URL_X = 'https://a.example/x'
let cloud: Cloud, a: Device, b: Device
const card = (id: string) => `<span class="group-inline-card" contenteditable="false" data-bm-id="${id}">${id}</span>`
const bm = (id: string, url: string, extra: Record<string, unknown> = {}) => ({
  id, title: id, url, username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized', parentId: null,
  order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1000, updatedAt: Date.now(), ...extra,
})
const FIELDS = ['title', 'url', 'username', 'password', 'notes', 'categoryId', 'parentId'] as const
/** 一台设备上看得到的全部内容 */
const view = (d: Device) => ({
  bookmarks: Object.fromEntries(d.ds.bookmarks.filter(x => !x.deletedAt).map(x =>
    [x.id, { ...Object.fromEntries(FIELDS.map(f => [f, x[f] || ''])), tags: Object.keys(x.attributes || {}).filter(k => x.attributes[k]).sort() }]).sort()),
  group: { ids: [...d.group('g').bookmarkIds], cards: [...(d.group('g').notes || '').matchAll(/data-bm-id="([^"]+)"/g)].map(m => m[1]), text: (d.group('g').notes || '').replace(/<[^>]+>/g, '') },
})
/** 两台一致、与云端一致、没有待办 */
async function expectSettled() {
  expect(view(a)).toEqual(view(b))
  expect([...cloud.tables.bookmarks.values()].filter(r => !r.deleted_at).map(r => r.id).sort()).toEqual(a.alive())
  for (const d of [a, b]) {
    expect(d.conflicts.map(c => c.id), d.name).toEqual([])
    expect(await d.pending(), d.name).toBe(0)
  }
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  Device.current = null
  cloud = createCloud()
  a = await Device.create('甲', cloud)
  const { ds } = a
  ds.addBookmark(bm('main', 'http://a.example/x', { useCount: 9, notes: '主备注', attributes: { t1: true } }) as never)
  ds.addBookmark(bm('dup', URL_X, { username: 'me', password: 'cHc=', notes: '副备注', useCount: 2, attributes: { t2: true } }) as never)
  ds.addBookmark(bm('kid', 'https://k.example', { parentId: 'dup' }) as never)
  ds.addBookmark(bm('other', 'https://o.example') as never)
  ds.addGroup({ id: 'g', name: '组', categoryId: 'uncategorized', icon: '', order: 0, isExpanded: false, attributes: { 'is-group': true }, bookmarkIds: ['other', 'dup'], notes: `<p>正文 ${card('dup')}</p>`, useCount: 0, updatedAt: Date.now() } as never)
  await a.sync()
  b = await Device.create('乙', cloud)
  await settle(a, b)
  await expectSettled()
})
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('只有一台在动', () => {
  it('甲合并后，乙得到同样的结果：补上的内容、组、子书签都对', async () => {
    a.merge('main', 'dup')
    const want = view(a)
    await settle(a, b)
    await expectSettled()
    expect(view(b)).toEqual(want)
    expect(view(b).bookmarks.main).toMatchObject({ url: URL_X, username: 'me', password: 'cHc=', notes: '主备注\n副备注', tags: ['t1', 't2'] })
    expect(view(b).group).toMatchObject({ ids: ['other', 'main'], cards: ['main'] })
    expect(b.bm('kid').parentId).toBe('main')
    expect(b.duplicates()).toEqual([])
  })

  it.each([['两台都同步过之后', true], ['还没上传之前', false]])('甲%s再撤回，两台都回到合并前', async (_n, synced) => {
    const before = view(a)
    const undo = a.merge('main', 'dup')
    if (synced) await settle(a, b)
    expect(await undo()).toEqual({ restored: 1, kept: 0 })
    await settle(a, b)
    await expectSettled()
    expect(view(b)).toEqual(before)
  })

  it('甲合并已上传、乙还没收到，甲就撤回：两台都回到合并前', async () => {
    const before = view(a)
    const undo = a.merge('main', 'dup')
    await a.sync()
    await undo()
    await settle(a, b)
    await expectSettled()
    expect(view(b)).toEqual(before)
  })

  it('乙从回收站还原被合并的那条，甲也看到，补过去的内容不丢', async () => {
    a.merge('main', 'dup')
    await settle(a, b)
    b.ds.restoreBookmark('dup')
    await settle(b, a)
    await expectSettled()
    expect(a.bm('dup').deletedAt).toBeFalsy()
    expect(a.bm('main').username).toBe('me')
  })
})

describe('甲合并时，乙离线也改了', () => {
  it('乙改了保留那条的标题：两边的改动都在', async () => {
    b.ds.updateBookmark('main', { title: '乙改的标题' })
    a.merge('main', 'dup')
    await settle(a, b)
    await expectSettled()
    expect(view(a).bookmarks.main).toMatchObject({ title: '乙改的标题', username: 'me', notes: '主备注\n副备注' })
  })

  it('乙改了保留那条的备注：要问乙，不能静默丢掉一边', async () => {
    b.ds.updateBookmark('main', { notes: '乙改的备注' })
    a.merge('main', 'dup')
    await settle(a, b)
    expect(b.conflicts.map(c => c.id)).toEqual(['main'])
    expect(b.bm('main').notes).toBe('乙改的备注')
  })

  it('乙改了被合并那条的备注：乙写的内容不能静默消失', async () => {
    b.ds.updateBookmark('dup', { notes: '乙新写的备注' })
    a.merge('main', 'dup')
    await settle(a, b)
    const asked = b.conflicts.some(c => c.id === 'dup')
    const kept = b.ds.bookmarks.some(x => !x.deletedAt && x.notes?.includes('乙新写的备注'))
    expect(asked || kept, JSON.stringify({ dup: b.bm('dup'), cloud: cloud.tables.bookmarks.get('dup') })).toBe(true)
  })

  it('乙只是点开过被合并的那条：不弹冲突，也不把它带回来', async () => {
    b.ds.updateBookmark('dup', { useCount: 3 })
    a.merge('main', 'dup')
    await settle(a, b)
    await expectSettled()
    expect(a.alive()).toEqual(['kid', 'main', 'other'])
  })

  it('乙给被合并的那条加了子书签：新子书签仍然看得到', async () => {
    b.ds.addBookmark(bm('kid2', 'https://k2.example', { parentId: 'dup' }) as never)
    a.merge('main', 'dup')
    await settle(a, b)
    await expectSettled()
    for (const d of [a, b]) {
      const kid = d.bm('kid2')
      expect(kid?.deletedAt, d.name).toBeFalsy()
      expect(d.listed(), d.name).toContain('kid2')
    }
  })

  it('乙在组里打字：正文保留，卡片仍换成保留的那条', async () => {
    b.ds.updateGroup('g', { notes: `<p>正文乙写的 ${card('dup')}</p>` })
    a.merge('main', 'dup')
    await settle(a, b)
    const v = view(b)
    expect(v.group.text).toContain('乙写的')
    if (!b.conflicts.length) {
      await expectSettled()
      expect(v.group.cards, '卡片指向已删除的书签').toEqual(['main'])
    }
  })

  it('乙把被合并的那条放进另一个组：那个组里不能只剩失效的成员', async () => {
    b.ds.addGroup({ id: 'g2', name: '组2', categoryId: 'uncategorized', icon: '', order: 1, isExpanded: false, attributes: { 'is-group': true }, bookmarkIds: ['dup'], notes: `<p>${card('dup')}</p>`, useCount: 0, updatedAt: Date.now() } as never)
    a.merge('main', 'dup')
    await settle(a, b)
    for (const d of [a, b]) expect(d.group('g2').bookmarkIds.filter(id => !d.alive().includes(id)), `${d.name} 的 g2 里有已删除的成员`).toEqual([])
  })
})

describe('两台各自合并同一对', () => {
  it('保留的是同一条：结果一致，次数不翻倍', async () => {
    a.merge('main', 'dup'); b.merge('main', 'dup')
    await settle(a, b)
    await expectSettled()
    expect(a.alive()).toEqual(['kid', 'main', 'other'])
    expect(view(a).bookmarks.main).toMatchObject({ username: 'me', notes: '主备注\n副备注' })
  })

  it('保留的不是同一条：不能两条都没了', async () => {
    a.merge('main', 'dup'); b.merge('dup', 'main')
    await settle(a, b)
    const left = (d: Device) => d.alive().filter(id => id === 'main' || id === 'dup')
    const asked = [...a.conflicts, ...b.conflicts].map(c => c.id)
    expect({ 甲: left(a).length > 0, 乙: left(b).length > 0 }, `冲突：${asked}`).toEqual({ 甲: true, 乙: true })
  })
})

describe('两台反向合并之后，按横幅处理', () => {
  it.each([[true, '保留本地'], [false, '使用云端']])('选「%s」%s：最后至少留一条，账号还在', async (keep) => {
    a.merge('main', 'dup'); b.merge('dup', 'main')
    await settle(a, b)
    const log: string[] = []
    for (let i = 0; i < 6 && (a.conflicts.length || b.conflicts.length); i++) {
      for (const d of [a, b]) for (const c of [...d.conflicts]) { log.push(`${d.name}:${c.id}`); d.resolve(c.id, keep) }
      await settle(a, b)
    }
    await expectSettled()
    const left = a.ds.bookmarks.filter(x => !x.deletedAt && ['main', 'dup'].includes(x.id))
    expect({ 剩: left.map(x => x.id), 有账号: left.some(x => x.username === 'me'), 两份备注: ['主备注', '副备注'].filter(n => left.some(x => x.notes?.includes(n))) }, log.join(' '))
      .toMatchObject({ 有账号: true, 两份备注: ['主备注', '副备注'] })
  })
})

describe('反向合并：怎么选都至少留一条', () => {
  const left = () => a.alive().filter(id => ['main', 'dup'].includes(id))

  it('乙先改过 main 并上传，甲没收到就把 main 并进 dup，乙又把 dup 并进 main：不用问，两条都留下', async () => {
    b.ds.updateBookmark('main', { title: '乙改的标题' })
    await b.sync()
    a.merge('dup', 'main')
    b.merge('main', 'dup')
    await settle(a, b)
    await expectSettled()
    expect(left()).toEqual(['dup', 'main'])
    expect(view(b).bookmarks.main.title).toBe('乙改的标题')
  })

  it.each([true, false])('两台直接反向合并：只问还在的那条，选本地=%s 都留得住', async (keep) => {
    a.merge('main', 'dup'); b.merge('dup', 'main')
    await settle(a, b)
    expect([...a.conflicts, ...b.conflicts].map(c => c.id)).toEqual(['dup'])
    b.resolve('dup', keep)
    await settle(a, b)
    await expectSettled()
    expect(left()).toContain('main')
    expect(view(a).bookmarks.main.username).toBe('me')
  })

  it('甲合并掉的那条，乙同时改了备注并先上传：留下乙那版，不弹冲突', async () => {
    b.ds.updateBookmark('dup', { notes: '乙新写的备注' })
    a.merge('main', 'dup')
    await b.sync()
    await settle(a, b)
    await expectSettled()
    expect(view(a).bookmarks.dup.notes).toBe('乙新写的备注')
  })

  it('普通删除不受影响：他端同时改过仍然问用户', async () => {
    b.ds.updateBookmark('dup', { notes: '乙新写的备注' })
    a.ds.deleteBookmark('dup')
    await b.sync()
    await settle(a, b)
    expect(a.conflicts.map(c => c.id)).toEqual(['dup'])
  })
})

describe('保留的那条在另一台没了', () => {
  const dead = (d: Device) => d.group('g').bookmarkIds.filter(id => !d.alive().includes(id))
  const resolveAll = async (keep: boolean) => {
    for (let i = 0; i < 6 && (a.conflicts.length || b.conflicts.length); i++) {
      for (const d of [a, b]) for (const c of [...d.conflicts]) d.resolve(c.id, keep)
      await settle(a, b)
    }
  }
  it('甲把副本并进 main，乙把 main 并进第三条：组里没有已删除的成员', async () => {
    a.ds.addBookmark(bm('dup2', `${URL_X}/`, { notes: '三备注' }) as never)
    await settle(a, b)
    a.merge('main', 'dup')
    b.merge('dup2', 'main')
    await settle(a, b)
    await resolveAll(true)
    await expectSettled()
    expect(a.alive()).toContain('dup2')
    expect([dead(a), dead(b)]).toEqual([[], []])
  })

  it('不合并，甲把书签加进组、乙删掉它：组里不留，从回收站还原又回到组里', async () => {
    a.ds.updateGroup('g', { bookmarkIds: ['other', 'dup', 'main'] })
    b.ds.deleteBookmark('main')
    await settle(a, b)
    await resolveAll(true)
    await expectSettled()
    expect([dead(a), dead(b)]).toEqual([[], []])
    b.ds.restoreBookmark('main')
    await settle(b, a)
    await expectSettled()
    expect(a.group('g').bookmarkIds).toContain('main')
  })
})

describe('甲合并并同步之后，乙接着改，甲再撤回', () => {
  it('乙改过备注：乙的修改留着，被合并的那条回来', async () => {
    const undo = a.merge('main', 'dup')
    await settle(a, b)
    b.ds.updateBookmark('main', { notes: '乙后来写的' })
    await settle(b, a)
    await undo()
    await settle(a, b)
    await expectSettled()
    expect(view(b).bookmarks.main).toMatchObject({ notes: '乙后来写的', username: '' })
    expect(view(b).bookmarks.dup).toMatchObject({ username: 'me', notes: '副备注' })
  })

  it('甲还没收到乙的新备注就撤回：要么问，要么乙的修改留着', async () => {
    const undo = a.merge('main', 'dup')
    await settle(a, b)
    b.ds.updateBookmark('main', { notes: '乙后来写的' })
    await b.sync()
    await undo()
    await settle(a, b)
    const asked = [...a.conflicts, ...b.conflicts].some(c => c.id === 'main')
    expect(asked || a.bm('main').notes === '乙后来写的').toBe(true)
    expect(a.alive()).toContain('dup')
  })

  it('乙删了保留的那条：撤回后被合并的那条回来，内容完整', async () => {
    const undo = a.merge('main', 'dup')
    await settle(a, b)
    b.ds.deleteBookmark('main')
    await settle(b, a)
    await undo()
    await settle(a, b)
    await expectSettled()
    expect(view(b).bookmarks.dup).toMatchObject({ username: 'me', password: 'cHc=', notes: '副备注' })
    expect(b.alive()).not.toContain('main')
  })

  it('乙彻底删除了被合并的那条，甲再撤回：补过去的账号留在保留的那条上，重建同步后也在', async () => {
    const undo = a.merge('main', 'dup')
    await settle(a, b)
    b.ds.permanentDeleteBookmark('dup')
    await settle(b, a)
    expect(await undo()).toEqual({ restored: 0, kept: 1 })
    await settle(a, b)
    await a.resync(); await settle(a, b)
    await expectSettled()
    expect(view(a).bookmarks.main).toMatchObject({ username: 'me', password: 'cHc=', notes: '主备注\n副备注', url: URL_X })
  })

  it('连不上云端时：已上传的合并先不撤，联网后能撤；还没上传的照常撤', async () => {
    const before = view(a)
    const undo = a.merge('main', 'dup')
    cloud.offline.value = true
    expect(await undo()).toEqual({ restored: 1, kept: 0 })
    expect(view(a)).toEqual(before)
    const again = a.merge('main', 'dup')
    await settle(a, b)
    const merged = view(a)
    expect(await again()).toBeNull()
    expect(view(a)).toEqual(merged)
    cloud.offline.value = false
    expect(await again()).toEqual({ restored: 1, kept: 0 })
    await settle(a, b)
    await expectSettled()
    expect(view(b)).toEqual(before)
  })
})

/** mulberry32：固定种子，失败可复现 */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const SEEDS = Number(process.env.LV_FUZZ_N) || 30
const FROM = Number(process.env.LV_FUZZ_FROM) || 1

describe('随机场景：两台随意合并、撤回、改标题、同步', () => {
  it.each(Array.from({ length: SEEDS }, (_, i) => i + FROM))('种子 %d：最后一致、至少留一条、组里没有失效成员；没问过用户就不丢内容', async (seed) => {
    const rand = rng(seed)
    const pick = <T,>(l: readonly T[]): T => l[Math.floor(rand() * l.length)]
    a.ds.addBookmark(bm('dup2', `${URL_X}/`, { notes: '三备注' }) as never)
    await settle(a, b)
    const ids = ['main', 'dup', 'dup2'], log: string[] = []
    const undos = new Map<Device, Array<() => Promise<unknown>>>([[a, []], [b, []]])
    for (let k = 0; k < 14; k++) {
      const d = pick([a, b]), what = pick(['merge', 'merge', 'undo', 'title', 'sync', 'sync'])
      vi.setSystemTime(Date.now() + 2000)
      const live = d.alive().filter(id => ids.includes(id))
      if (what === 'merge' && live.length > 1) {
        const keep = pick(live), dup = pick(live.filter(x => x !== keep))
        undos.get(d)!.push(d.merge(keep, dup)); log.push(`${d.name}:${dup}→${keep}`)
      } else if (what === 'undo' && undos.get(d)!.length) { await undos.get(d)!.pop()!(); log.push(`${d.name}:撤回`) }
      else if (what === 'title') { d.ds.updateBookmark('other', { title: `${d.name}${k}` }); await d.sync(); log.push(`${d.name}:改标题`) }
      else if (what === 'sync') { await d.sync(); log.push(`${d.name}:同步`) }
    }
    await settle(a, b)
    // 冲突一律选「保留本地」：用户没有主动放弃任何内容
    for (let i = 0; i < 8 && (a.conflicts.length || b.conflicts.length); i++) {
      for (const d of [a, b]) for (const c of [...d.conflicts]) { log.push(`${d.name}:冲突 ${c.id}`); d.resolve(c.id, true); await settle(a, b) }
    }
    const at = log.join(' | ')
    expect(view(a), at).toEqual(view(b))
    expect([...a.conflicts, ...b.conflicts].map(c => c.id), at).toEqual([])
    const missing = (list: Array<{ notes?: string }>) => ['主备注', '副备注', '三备注'].filter(n => !list.some(x => x.notes?.includes(n)))
    expect(missing(a.ds.bookmarks), `回收站里也没有：${at}`).toEqual([])
    expect(a.alive().some(id => ids.includes(id)), at).toBe(true)
    expect(a.group('g').bookmarkIds.filter(id => !a.alive().includes(id)), at).toEqual([])
    // 横幅上选过「保留本地」的，另一边补进来的内容以选的为准
    if (log.some(x => x.includes('冲突'))) return
    expect(missing(a.ds.bookmarks.filter(x => !x.deletedAt)), at).toEqual([])
  })
})
