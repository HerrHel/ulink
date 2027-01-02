/** 离开账号：云端已有的才删，没上传的锁进分仓，重新登录搬回 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/authDriver.js', async (load) => ({
  ...(await load<Record<string, unknown>>()), getAuthDriver: () => ({ signOut: async () => ({ error: null }), onAuthStateChange: () => {} }),
}))
import { useAuthStore } from '../../stores/auth.js'
import { useDataStore } from '../../stores/data.js'
import { __testStorage, enqueueSyncOps, idbGet, idbSet } from '../../stores/storage.js'
import { __resetDataOwnerForTest, __setReloadHandlerForTest, ensureOwnerFor, getDataOwner, K_DATA_OWNER, readStash, STASH_PREFIX, type StashPayload } from '../../lib/dataOwner.js'
import { hasUnsynced, leaveDevice } from '../../lib/deviceLeave.js'

const A = 'acc-a'
const reload = vi.fn()
const bm = { id: 'x1', title: 'x1', url: 'https://x.example', username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 2 }
const payload = (p: Partial<StashPayload> = {}): StashPayload => ({
  v: 1, owner: A, savedAt: 1, main: {}, vault: null, ops: [], ...p, ls: { lv_sync_baseline: A, ...p.ls },
})

beforeEach(async () => {
  localStorage.clear()
  await __testStorage.clearAll()
  localStorage.setItem(K_DATA_OWNER, A)
  localStorage.setItem('lv_sync_baseline', A)
  __resetDataOwnerForTest()
  __setReloadHandlerForTest(reload)
  reload.mockClear()
  const ds = useDataStore()
  ds.bookmarks.push(bm as never)
  ds._syncMaps()
  useAuthStore().user = { id: A } as never
})

describe('有没有云端没有的内容', () => {
  it('全部同步过：没有', () => {
    expect(hasUnsynced(payload(), true)).toBe(false)
    expect(hasUnsynced(payload({ ls: { lv_sync_dirty_v1: '{"dirty":[],"added":[],"deleted":[],"fields":[]}', lv_ai_sessions_v1: '[{}]' } }), true)).toBe(false)
  })
  it.each<[string, Partial<StashPayload>]>([
    ['推送队列', { ops: [{}] as never }], ['私密空间', { vault: {} }], ['从没完成过同步', { ls: { lv_sync_baseline: '' } }],
    ['待同步标记', { ls: { lv_sync_dirty_v1: '{"dirty":["a"]}' } }], ['标记损坏', { ls: { lv_sync_dirty_v1: '{坏' } }],
    ['推送失败的修改', { ls: { lv_sync_dead_upserts: '[{}]' } }], ['没写完的编辑', { ls: { lv_unsaved_v1: '{}' } }],
    ['没同步的对话', { ls: { lv_ai_sync_state_v1: '{"dirtySessionIds":["s"]}' } }],
    ['超出云端保留数量的对话', { ls: { lv_ai_sessions_v1: JSON.stringify(Array(11).fill({})) } }],
  ])('%s：有', (_n, p) => { expect(hasUnsynced(payload(p), true)).toBe(true) })
  it('关了 AI 对话同步时，本机对话只有这一份', () => {
    expect(hasUnsynced(payload({ ls: { lv_ai_sessions_v1: '[{}]' } }), false)).toBe(true)
  })
})

describe('离开账号', () => {
  it('全部同步过：退出登录并删除本机数据', async () => {
    expect(await leaveDevice(A)).toBe('wiped')
    expect(useAuthStore().user).toBeNull()
    expect(await idbGet('linkvault_v2')).toBeNull()
    expect(await readStash(A)).toBeNull()
    expect(reload).toHaveBeenCalled()
  })
  it('有没上传的：现场清空、整份留在分仓，重新登录搬回', async () => {
    await enqueueSyncOps([{ table: 'bookmarks', itemId: 'x1', action: 'upsert', data: { id: 'x1' } }] as never)
    expect(await leaveDevice(A)).toBe('locked')
    expect(getDataOwner()).not.toBe(A)
    expect((await idbGet('linkvault_v2')).bookmarks).toEqual([])
    expect((await readStash(A))?.ops).toHaveLength(1)
    __resetDataOwnerForTest()
    __setReloadHandlerForTest(reload)
    expect(await ensureOwnerFor(A)).toBe('switched')
    expect((await idbGet('linkvault_v2')).bookmarks.map((b: { id: string }) => b.id)).toContain('x1')
  })
  it('本机现场属于别的账号：只删自己的分仓', async () => {
    await idbSet('linkvault_v2', { bookmarks: [{ id: 'b-only' }] })
    await idbSet(STASH_PREFIX + 'acc-old', { ...payload({ ls: { lv_sync_baseline: 'acc-old' } }), owner: 'acc-old' })
    useAuthStore().user = { id: 'acc-old' } as never
    expect(await leaveDevice('acc-old')).toBe('wiped')
    expect(await readStash('acc-old')).toBeNull()
    expect((await idbGet('linkvault_v2')).bookmarks[0].id).toBe('b-only')
    expect(getDataOwner()).toBe(A)
  })
})
