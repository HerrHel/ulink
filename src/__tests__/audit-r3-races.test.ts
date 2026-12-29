/** 第三轮审查修复（2026-12-29）：AI 同步途中换账号、死链检测停止后立刻再开。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), invoke: vi.fn() }))
vi.mock('../lib/dbApi.js', () => ({ dbRpc: mocks.rpc, dbFrom: vi.fn() }))
vi.mock('../lib/cloudbase.js', async (original) => ({ ...(await original<Record<string, unknown>>()), invokeCbFunction: mocks.invoke }))
vi.mock('../lib/authDriver.js', async (original) => ({ ...(await original<Record<string, unknown>>()), getApiToken: async () => 'token' }))
vi.mock('../stores/app.js', async (original) => ({ ...(await original<Record<string, unknown>>()), saveAppData: vi.fn(), debouncedSaveAppData: vi.fn() }))

import { syncAiData, wipeCloudAiData } from '../composables/domain/useAiSync.js'
import { setDetectionPerspective, useDeadLinkChecker } from '../composables/domain/useDeadLinkChecker.js'
import { addManualEntry, loadProfile } from '../lib/ai/aiProfile.js'
import { readAiSyncState, writeAiSyncState } from '../lib/ai/aiSyncBus.js'
import { createNewSession, updateSession } from '../lib/ai/chatSessions.js'
import { __resetDataOwnerForTest, ensureOwnerFor } from '../lib/dataOwner.js'
import { useAuthStore } from '../stores/auth.js'
import { useDataStore } from '../stores/data.js'

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
  __resetDataOwnerForTest()
  mocks.rpc.mockReset()
  mocks.invoke.mockReset()
})

describe('AI 同步途中换账号', () => {
  const login = async (id: string) => {
    useAuthStore().user = { id } as never
    await ensureOwnerFor(id)
  }
  /** 第 n 次调用 rpc 名为 target 的请求时，先换成账号 B 再返回 */
  const switchDuring = (target: string, n: number, reply: (name: string, count: number) => unknown) => {
    const seen: Record<string, number> = {}
    mocks.rpc.mockImplementation(async (name: string) => {
      seen[name] = (seen[name] || 0) + 1
      const data = reply(name, seen[name])
      if (name === target && seen[name] === n) await login('B')
      return { data, error: null }
    })
  }
  const pull = { cursor: 5, sessions: [] }

  beforeEach(async () => {
    await login('A')
    const s = createNewSession()
    updateSession(s.id, [{ id: 't', role: 'user', content: 'A 的话', timestamp: 1 }])
    addManualEntry('A 的偏好')
  })

  it('推送返回时已是 B：不改 B 的游标', async () => {
    switchDuring('ai_sync_push', 1, (name) => (name === 'ai_sync_pull' ? pull : { ok: true, cursor: 999 }))
    expect(await syncAiData(true)).toBe(false)
    expect(readAiSyncState().cursor).toBe(0)
  })

  it('冲突重拉返回时已是 B：不写 B 的个人记忆，也不再推送', async () => {
    const remote = { version: 1, entries: [{ id: 'r', kind: 'explicit', text: 'A 的云端偏好', createdAt: 1, updatedAt: 9 }], tombstones: [], clearedAt: 0, updatedAt: 9 }
    switchDuring('ai_sync_pull', 2, (name, n) => (name === 'ai_sync_pull' ? (n === 1 ? pull : { ...pull, profile: remote }) : { ok: true, cursor: 6, profileConflict: true }))
    expect(await syncAiData(true)).toBe(false)
    expect(loadProfile().entries).toEqual([])
    expect(mocks.rpc.mock.calls.filter((c) => c[0] === 'ai_sync_push')).toHaveLength(1)
  })

  it('清空云端返回时已是 B：保留 B 的同步标记', async () => {
    mocks.rpc.mockImplementation(async () => {
      await login('B')
      writeAiSyncState({ ...readAiSyncState(), cursor: 42 })
      return { data: { ok: true }, error: null }
    })
    expect(await wipeCloudAiData('all')).toBe(false)
    expect(readAiSyncState().cursor).toBe(42)
  })

  it('没换账号：照常推进游标', async () => {
    mocks.rpc.mockImplementation(async (name: string) => ({ data: name === 'ai_sync_pull' ? pull : { ok: true, cursor: 7 }, error: null }))
    expect(await syncAiData(true)).toBe(true)
    expect(readAiSyncState().cursor).toBe(7)
  })
})

describe('死链检测停止后立刻再开', () => {
  beforeEach(() => { useDeadLinkChecker()._resetDeadLinkCache(); setDetectionPerspective('cn') })
  afterEach(() => setDetectionPerspective(null))

  function seed(n: number) {
    const ds = useDataStore()
    ds.bookmarks = Array.from({ length: n }, (_, i) => ({
      id: 'b' + i, title: 't', url: `https://s${i}.example`, username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized',
      parentId: null, order: i, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1,
    })) as never
    ds._syncMaps()
    mocks.invoke.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30))
      return { data: { fetch_outcome: 'ok', http_status: 200 }, error: null }
    })
  }

  it('旧任务停下，只有新任务跑完全部', async () => {
    seed(20)
    const dl = useDeadLinkChecker()
    const first = dl.checkAll(5, 10)
    await new Promise((r) => setTimeout(r, 15))
    dl.abort()
    const second = dl.checkAll(5, 10)
    await first
    expect(dl.checking.value).toBe(true)
    await second
    expect(dl.checking.value).toBe(false)
    expect(dl.progress.value.done).toBe(20)
    expect(mocks.invoke.mock.calls.length).toBeLessThanOrEqual(25)
  })

  it('连点两次只跑一次', async () => {
    seed(5)
    const dl = useDeadLinkChecker()
    await Promise.all([dl.checkAll(5, 0), dl.checkAll(5, 0)])
    expect(mocks.invoke).toHaveBeenCalledTimes(5)
  })
})
