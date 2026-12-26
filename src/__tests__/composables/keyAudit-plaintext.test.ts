/**
 * 私密空间内容不得以明文留在本机、AI 不得未经同意外发（2026-12-25）。假数据。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { freshDevice, bookmark, put } from '../helpers/keyAuditKit.js'
import { unlockVaultForTest, VAULT_IDB_KEY } from '../helpers/vaultTestKit.js'
vi.mock('../../lib/dbApi.js', async () => {
  const kit = await import('../helpers/keyAuditCloud.js')
  return { dbFrom: kit.fakeDbFrom, dbRpc: async () => ({ data: null, error: null }) }
})
vi.mock('../../composables/domain/useSyncRealtime.js', () => ({ subscribeRealtime: vi.fn(), unsubscribeRealtime: vi.fn() }))
import { useVaultStore } from '../../stores/vault.js'
import { useUIStore } from '../../stores/ui.js'
import { useToastStore } from '../../stores/toast.js'
import { flushSaveAppData } from '../../stores/app.js'
import { idbSet } from '../../stores/storage.js'
import { saveData } from '../../stores/persist.js'
import { fetchHistory, restoreFromHistory } from '../../composables/domain/useSyncHistory.js'
import { useAiChatSessions } from '../../composables/domain/useAiChatSessions.js'
import { K_AI_SESSIONS, loadSessions, updateSession, type ChatTurn } from '../../lib/ai/chatSessions.js'
import { recordAiOutcome, listCorrections } from '../../lib/ai/habitProfile.js'
import { isAiEnabled } from '../../lib/ai/aiEnabled.js'
import { ensurePrivateAi } from '../../lib/ai/privateAi.js'
import { ref } from 'vue'
import { setPrivateSpace } from '../../lib/privateSpace.js'

const MARK = 'PRIV-标记'
const ls = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) + '=' + localStorage.getItem(localStorage.key(i)!)).filter(x => x.includes(MARK))
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const turn = (content: string) => ({ id: content, role: 'user', content, timestamp: 1 }) as ChatTurn
const chat = () => useAiChatSessions({ aiQuery: ref(''), aiLoading: ref(false), t: (k: string) => k } as never)

async function device(vaultBms: unknown[] = []) {
  const ds = freshDevice()
  const dk = await unlockVaultForTest()
  if (vaultBms.length) await saveData({ bookmarks: vaultBms, siblingGroups: [], categories: [], customAttributes: [] } as never, 'vault')
  put(ds, [bookmark('m')])
  await flushSaveAppData()
  return { ds, dk }
}
/** 锁定后再用同一把钥匙回来 */
async function leave(ds: Awaited<ReturnType<typeof device>>['ds']) { await ds.switchSpace('main'); useVaultStore().lock() }
async function back(ds: Awaited<ReturnType<typeof device>>['ds'], dk: never) {
  useVaultStore().setKey(dk); useVaultStore().setUnlocked(true)
  await ds.switchSpace('vault'); await wait(60)
}

beforeEach(async () => { setPrivateSpace(false); await idbSet('linkvault_v2', null); await idbSet(VAULT_IDB_KEY, null) })

describe('版本历史', () => {
  it('私密条目的历史以密文保存，锁定再进来仍能查看和恢复', async () => {
    const { ds, dk } = await device([bookmark('v', { title: MARK })])
    await ds.switchSpace('vault')
    ds.updateBookmark('v', { title: '改过' })
    await wait(600)
    expect(localStorage.getItem('lv_hist:v')).toBeTruthy()
    expect(ls()).toEqual([])
    await leave(ds)
    expect(ls()).toEqual([])
    await back(ds, dk as never)
    const h = await fetchHistory('v')
    expect((h[0].data as { title: string }).title).toBe(MARK)
    expect(await restoreFromHistory(h[0].id, 'v', 'bookmark')).toBe(true)
    expect(ds.bookmarkMap.v.title).toBe(MARK)
  })

  it('旧版本留下的明文历史进入后换成密文，内容还在；主页的历史不动', async () => {
    const { ds } = await device([bookmark('v')])
    localStorage.setItem('lv_hist:v', JSON.stringify([{ id: 1, data: { title: MARK }, created_at: '2026-01-01' }]))
    localStorage.setItem('lv_hist:m', JSON.stringify([{ id: 2, data: { title: '主页旧标题' }, created_at: '2026-01-01' }]))
    await ds.switchSpace('vault'); await wait(100)
    expect(ls()).toEqual([])
    expect((await fetchHistory('v'))[0].data).toEqual({ title: MARK })
    expect(localStorage.getItem('lv_hist:m')).toContain('主页旧标题')
  })
})

describe('AI 会话', () => {
  it('私密对话只在私密空间可见，落盘是密文，回来后还在', async () => {
    const { ds, dk } = await device()
    updateSession('session-main', [turn('主页问题')])
    const c = chat()
    expect(c.chatTurns.value[0].content).toBe('主页问题')
    await ds.switchSpace('vault'); await wait(60)
    expect(c.chatTurns.value).toEqual([])
    c.chatTurns.value = [turn(MARK)]
    const id = c.currentSessionId.value
    c.persistCurrentSession()
    await leave(ds); await wait(60)
    expect(ls()).toEqual([])
    expect(c.chatTurns.value.map(x => x.content)).toEqual(['主页问题'])
    expect(JSON.stringify(c.sessions.value)).not.toContain(MARK)
    // 迟到的回答写回：丢弃，不落进主页
    updateSession(id, [turn(MARK + '迟到')])
    expect(ls()).toEqual([])
    expect(loadSessions().some(s => s.id === id)).toBe(false)
    await back(ds, dk as never)
    expect(c.sessions.value.find(s => s.id === id)?.turns[0].content).toBe(MARK)
  })

  it('旧版本明文留下的私密对话：主页不再显示，进入后搬进密文，不会丢', async () => {
    const { ds } = await device()
    localStorage.setItem(K_AI_SESSIONS, JSON.stringify([
      { id: 'old', title: MARK, turns: [turn(MARK)], createdAt: 1, updatedAt: 1, space: 'vault' },
      { id: 'main1', title: '主页', turns: [turn('主页问题')], createdAt: 1, updatedAt: 2 },
    ]))
    const c = chat()
    expect(c.sessions.value.map(s => s.id)).toEqual(['main1'])
    c.chatTurns.value = [turn('主页问题'), turn('追问')]
    c.persistCurrentSession()
    expect(ls()).toHaveLength(1) // 还没进去过：原样留着，不能悄悄丢掉
    await ds.switchSpace('vault'); await wait(100)
    expect(ls()).toEqual([])
    expect(c.sessions.value.some(s => s.turns[0]?.content === MARK)).toBe(true)
    await leave(ds)
    expect(loadSessions()[0].turns).toHaveLength(2)
  })

  it('密文没写成功时保留原来的明文，不丢对话', async () => {
    const { ds } = await device()
    localStorage.setItem(K_AI_SESSIONS, JSON.stringify([{ id: 'old', title: MARK, turns: [turn(MARK)], createdAt: 1, updatedAt: 1, space: 'vault' }]))
    const real = localStorage.setItem.bind(localStorage)
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((k: string, v: string) => {
      if (k === 'lv_ai_vault_sessions_v1') throw new DOMException('满', 'QuotaExceededError')
      real(k, v)
    })
    await ds.switchSpace('vault'); await wait(100)
    spy.mockRestore()
    expect(ls()).toHaveLength(1)
  })
})

describe('AI 学习与外发', () => {
  it('私密空间里的修改不进「学到的习惯」', async () => {
    const { ds } = await device()
    await ds.switchSpace('vault')
    recordAiOutcome({ url: 'https://a.test', ai: { title: 'AI 标题' }, saved: { title: MARK } })
    expect(listCorrections()).toEqual([])
    await ds.switchSpace('main')
    recordAiOutcome({ url: 'https://a.test', ai: { title: 'AI 标题' }, saved: { title: '主页' } })
    expect(listCorrections()).toHaveLength(1)
  })

  it('私密空间默认不发 AI 请求；同意后放行；离开再进来重新询问', async () => {
    const { ds, dk } = await device()
    expect(isAiEnabled()).toBe(true)
    await ds.switchSpace('vault')
    expect(isAiEnabled()).toBe(false)
    const ask = vi.spyOn(useToastStore(), 'showConfirm').mockResolvedValueOnce(false).mockResolvedValue(true)
    expect(await ensurePrivateAi()).toBe(false)
    expect(isAiEnabled()).toBe(false)
    expect(await ensurePrivateAi()).toBe(true)
    expect(isAiEnabled()).toBe(true)
    await ensurePrivateAi()
    expect(ask).toHaveBeenCalledTimes(2)
    await leave(ds)
    expect(isAiEnabled()).toBe(true)
    await back(ds, dk as never)
    expect(useUIStore().curSpace).toBe('vault')
    expect(isAiEnabled()).toBe(false)
    await nextTick()
  })
})
