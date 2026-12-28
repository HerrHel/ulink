/**
 * 注销与换号回归（2026-12-27 审查）：
 *  - 账号在别处注销后，本机不再上传，退出登录，并先问再清空本机数据
 *  - 注销请求超时但云端已删完，按成功处理
 *  - 换号时昵称 / 头像不串到对方的分仓
 *  - 注销清空本机时，不动其他账号的数据
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => ({
  emit: (_s: unknown): void => {},
  confirm: vi.fn(async (_m: string) => true),
  toast: vi.fn(),
}))
vi.mock('../../lib/authDriver.js', async (load) => ({
  ...(await load<Record<string, unknown>>()),
  getApiToken: async () => 'tok',
  getAuthDriver: () => ({
    getSession: async () => ({ session: null, error: null }),
    refreshSession: async () => ({ session: null, error: null }),
    onAuthStateChange: (f: (s: unknown) => void) => { h.emit = f },
    signOut: async () => ({ error: null }),
    claimLegacyIdentity: async () => ({ claimed: false, error: null }),
  }),
}))
vi.mock('../../lib/toast.js', async (load) => ({
  ...(await load<Record<string, unknown>>()), showConfirm: h.confirm, toast: h.toast,
}))

import { useAuthStore } from '../../stores/auth.js'
import { useDataStore } from '../../stores/data.js'
import { saveAppData } from '../../stores/app.js'
import { clearAllLocalData, clearAllSyncOps, idbGet, idbSet } from '../../stores/storage.js'
import { __resetInitialSync, createMemorySyncPort, setSyncRemotePort, useCloudSync } from '../../composables/domain/useCloudSync.js'
import { checkClosedAccount, purgeAccount } from '../../composables/domain/useAccountDeletion.js'
import {
  ACCOUNT_SCOPED_KEYS, __resetDataOwnerForTest, __setReloadHandlerForTest, ensureOwnerFor, getDataOwner, K_DATA_OWNER, readStash, readStashIndex, STASH_PREFIX,
} from '../../lib/dataOwner.js'

const session = (id: string, nickName: string) => ({ user: { id, email: `${id}@t.test`, user_metadata: { nickName, avatarUrl: `av-${id}` } } })
const bm = (id: string) => ({
  id, title: id, url: `https://${id}.example`, username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized',
  parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 2,
})
const reload = vi.fn()
/** 每个用例用不同账号，避开一分钟查询缓存 */
let n = 0
let A = ''

function newPage() {
  setActivePinia(createPinia())
  __resetDataOwnerForTest()
  __setReloadHandlerForTest(reload)
  __resetInitialSync()
}
async function deviceOf(owner: string, user: string) {
  localStorage.setItem(K_DATA_OWNER, owner)
  __resetDataOwnerForTest()
  __setReloadHandlerForTest(reload)
  const ds = useDataStore()
  ds.bookmarks.push(bm('a1') as never, bm('a2') as never)
  ds._syncMaps()
  await saveAppData()
  useAuthStore().user = { id: user } as never
  return ds
}

beforeEach(async () => {
  A = `closed-${++n}`
  localStorage.clear()
  vi.unstubAllGlobals()
  await clearAllSyncOps()
  await idbSet('linkvault_v2', null)
  newPage()
  reload.mockClear()
  h.toast.mockClear()
  h.confirm.mockReset().mockResolvedValue(true)
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
})

describe('账号已在别处注销', () => {
  it('确认后清空本机并退出；已注销的数据不再上传', async () => {
    const ds = await deviceOf(A, A)
    const port = createMemorySyncPort({ accountClosed: true, upsertError: () => ({ message: 'account_closed' }) })
    setSyncRemotePort(port)
    await useCloudSync().initialSync()
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
    expect(port.upserts).toEqual([])
    expect(useAuthStore().isLoggedIn).toBe(false)
    expect(h.confirm).toHaveBeenCalledTimes(1)
    expect(ds.bookmarks).toEqual([])
    expect(await idbGet('linkvault_v2')).toBeNull()
  })

  it('选择保留：退出登录，本机数据（含云端已没有备份的 AI 对话）和归属都不动', async () => {
    const ds = await deviceOf(A, A)
    localStorage.setItem('lv_ai_sessions_v1', '["chat"]')
    h.confirm.mockResolvedValue(false)
    setSyncRemotePort(createMemorySyncPort({ accountClosed: true }))
    expect(await checkClosedAccount(A)).toBe(true)
    expect(useAuthStore().isLoggedIn).toBe(false)
    expect(ds.bookmarks).toHaveLength(2)
    expect(localStorage.getItem('lv_ai_sessions_v1')).toBe('["chat"]')
    expect(await idbGet('linkvault_v2')).toBeTruthy()
    expect(getDataOwner()).toBe(A)
    expect(reload).not.toHaveBeenCalled()
  })

  it('游客数据不并进已注销账号，也不清空', async () => {
    const ds = await deviceOf('', A)
    setSyncRemotePort(createMemorySyncPort({ accountClosed: true }))
    expect(await useCloudSync().ensureLocalOwner()).toBe(false)
    expect(getDataOwner()).toBe('')
    expect(ds.bookmarks).toHaveLength(2)
    expect(h.confirm).not.toHaveBeenCalled()
    expect(h.toast).toHaveBeenCalledTimes(1)
  })

  it('本机现在是别的账号的数据：只清已注销账号的分仓', async () => {
    const ds = await deviceOf('other', A)
    await idbSet(STASH_PREFIX + A, { v: 1, owner: A })
    for (const k of [`linkvault_corrupt:${A}:1`, `linkvault_preimport:${A}`]) await idbSet(k, 'x')
    localStorage.setItem('lv_ai_sessions_v1', '["other"]')
    localStorage.setItem('lv_acct_stash_index', JSON.stringify({ [A]: { savedAt: 1, count: 1 }, keep: { savedAt: 1, count: 1 } }))
    setSyncRemotePort(createMemorySyncPort({ accountClosed: true }))
    expect(await checkClosedAccount(A)).toBe(true)
    expect(await readStash(A)).toBeNull()
    for (const k of [`linkvault_corrupt:${A}:1`, `linkvault_preimport:${A}`]) expect(await idbGet(k), k).toBeNull()
    expect(localStorage.getItem('lv_ai_sessions_v1')).toBe('["other"]')
    expect(Object.keys(readStashIndex())).toEqual(['keep'])
    expect(ds.bookmarks).toHaveLength(2)
    expect(getDataOwner()).toBe('other')
  })

  it('没注销、或查不到结果时什么都不做', async () => {
    const ds = await deviceOf(A, A)
    const port = createMemorySyncPort()
    setSyncRemotePort(port)
    expect(await checkClosedAccount(A)).toBe(false)
    port.isAccountClosed = async () => ({ data: null, error: { message: 'function not found' } })
    expect(await checkClosedAccount(A, true)).toBe(false)
    expect(useAuthStore().isLoggedIn).toBe(true)
    expect(ds.bookmarks).toHaveLength(2)
  })
})

describe('本机发起注销', () => {
  const abort = () => vi.stubGlobal('fetch', async () => { throw new DOMException('x', 'AbortError') })

  it('请求超时但云端已删完：按成功处理并清空本机，不再弹「已注销」', async () => {
    const ds = await deviceOf(A, A)
    abort()
    setSyncRemotePort(createMemorySyncPort({ accountClosed: true }))
    expect(await purgeAccount({ email: 'a@t.test', verificationId: 'v', code: '123456' })).toMatchObject({ ok: true, dataDeleted: true, imagesComplete: false })
    expect(ds.bookmarks).toEqual([])
    expect(await idbGet('linkvault_v2')).toBeNull()
    expect(h.confirm).not.toHaveBeenCalled()
  })

  it('本机现在是别的账号的数据：注销自己不清对方的书签、资料和对话', async () => {
    await deviceOf('other', A)
    await idbSet(STASH_PREFIX + A, { v: 1, owner: A })
    localStorage.setItem('lv_user_nickname', '对方')
    localStorage.setItem('lv_ai_sessions_v1', '["other"]')
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ ok: true, dataDeleted: true }), { status: 200 }))
    setSyncRemotePort(createMemorySyncPort())
    expect(await purgeAccount({ email: 'a@t.test', verificationId: 'v', code: '123456' })).toMatchObject({ ok: true })
    expect(((await idbGet('linkvault_v2')) as { bookmarks: unknown[] }).bookmarks).toHaveLength(2)
    expect(localStorage.getItem('lv_user_nickname')).toBe('对方')
    expect(localStorage.getItem('lv_ai_sessions_v1')).toBe('["other"]')
    expect(getDataOwner()).toBe('other')
    expect(await readStash(A)).toBeNull()
    expect(useAuthStore().isLoggedIn).toBe(false)
  })

  it('注销成功后本机不残留任何随账号走的键', async () => {
    await deviceOf(A, A)
    for (const k of ACCOUNT_SCOPED_KEYS) localStorage.setItem(k, '{}')
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ ok: true, dataDeleted: true }), { status: 200 }))
    setSyncRemotePort(createMemorySyncPort())
    await purgeAccount({ email: 'a@t.test', verificationId: 'v', code: '123456' })
    const left = ACCOUNT_SCOPED_KEYS.filter((k) => !['', '[]', null].includes(localStorage.getItem(k)))
    expect(left).toEqual([])
  })

  it('请求超时且云端没删：报网络错误，本机不动', async () => {
    const ds = await deviceOf(A, A)
    abort()
    setSyncRemotePort(createMemorySyncPort())
    expect(await purgeAccount({ email: 'a@t.test', verificationId: 'v', code: '123456' })).toEqual({ ok: false, error: 'network' })
    expect(ds.bookmarks).toHaveLength(2)
  })

  it('清空本机只动自己的：别的账号的分仓、损坏原件、导入快照都留下', async () => {
    const other = ['lv_acct_stash:B', 'linkvault_corrupt:B:1', 'linkvault_preimport:B', `linkvault_corrupt:${A}x:1`]
    const mine = [`lv_acct_stash:${A}`, `linkvault_corrupt:${A}:1`, `linkvault_preimport:${A}`]
    for (const k of [...other, ...mine]) await idbSet(k, 'x')
    localStorage.setItem(K_DATA_OWNER, A)
    localStorage.setItem('lv_acct_stash_index', JSON.stringify({ [A]: { savedAt: 1, count: 1 }, B: { savedAt: 1, count: 1 } }))
    await clearAllLocalData()
    for (const k of other) expect(await idbGet(k), k).toBe('x')
    for (const k of mine) expect(await idbGet(k), k).toBeNull()
    expect(Object.keys(readStashIndex())).toEqual(['B'])
  })
})

describe('换号不串昵称', () => {
  it('A 的登录过期后直接登录 B（没点退出）：不显示成 A 的昵称和头像，A 的资料也不被改', async () => {
    localStorage.setItem(K_DATA_OWNER, 'A')
    localStorage.setItem('lv_user_nickname', '甲')
    localStorage.setItem('lv_user_avatar', 'av-A')
    newPage()
    const a = useAuthStore()
    await a.init()
    h.emit(session('B', '乙'))
    expect(a.displayName).toBe('乙')
    expect(a.avatar).toBe('av-B')
    expect(localStorage.getItem('lv_user_nickname')).toBe('甲')
  })

  it('A 退出 → B 登录 → 换回 A，显示的仍是 A 的昵称和头像', async () => {
    const login = async (id: string, name: string) => {
      const a = useAuthStore()
      await a.init()
      h.emit(session(id, name))
      return a
    }
    localStorage.setItem(K_DATA_OWNER, 'A')
    newPage()
    await (await login('A', '甲')).signOut()
    h.emit(session('B', '乙'))
    expect(useAuthStore().displayName).toBe('乙')
    expect(await ensureOwnerFor('B')).toBe('switched')
    expect((await readStash('A'))?.ls).not.toHaveProperty('lv_user_nickname')

    newPage()
    await (await login('B', '乙')).signOut()
    h.emit(session('A', '甲'))
    expect(await ensureOwnerFor('A')).toBe('switched')

    newPage()
    const a = await login('A', '甲')
    expect(a.displayName).toBe('甲')
    expect(a.avatar).toBe('av-A')
    expect(localStorage.getItem('lv_user_nickname')).toBe('甲')
  })
})
