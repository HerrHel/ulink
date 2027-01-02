/** 本机被其他设备退出的判断：证据不足一律不动作 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  list: vi.fn(), age: vi.fn(), cancel: vi.fn(async () => {}), refresh: vi.fn(), session: vi.fn(), leave: vi.fn(async () => 'wiped'), kicked: vi.fn(async () => {}),
}))
vi.mock('../../lib/deviceSessions.js', () => ({ getThisDeviceId: async () => 'me', listDevices: h.list, getWipeAge: h.age, cancelWipe: h.cancel }))
vi.mock('../../lib/deviceLeave.js', () => ({ leaveDevice: h.leave, kickedOut: h.kicked }))
vi.mock('../../lib/authDriver.js', async (load) => ({ ...(await load<Record<string, unknown>>()), getAuthDriver: () => ({ refreshSession: h.refresh, getSession: h.session }) }))
import { useAuthStore } from '../../stores/auth.js'
import { K_DATA_OWNER, __resetDataOwnerForTest } from '../../lib/dataOwner.js'
import { __resetDeviceGuardForTest, checkThisDevice } from '../../lib/deviceGuard.js'

const quiet = () => { expect(h.leave).not.toHaveBeenCalled(); expect(h.kicked).not.toHaveBeenCalled() }

beforeEach(() => {
  __resetDeviceGuardForTest()
  for (const f of Object.values(h)) f.mockClear()
  h.list.mockResolvedValue([{ id: 'other' }])
  h.age.mockResolvedValue(null)
  h.refresh.mockResolvedValue({ session: null, error: { code: 'invalid_credentials', message: '' } })
  h.session.mockResolvedValue({ session: null, error: null })
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
  localStorage.setItem(K_DATA_OWNER, 'u1')
  __resetDataOwnerForTest()
  useAuthStore().user = { id: 'u1' } as never
})

describe('登录中', () => {
  it('不在列表且续期被拒：退出登录，保留数据', async () => {
    await checkThisDevice()
    expect(h.kicked).toHaveBeenCalledTimes(1)
    expect(h.leave).not.toHaveBeenCalled()
  })
  it('不在列表且有清除标记：清除', async () => {
    h.age.mockResolvedValue(3)
    await checkThisDevice()
    expect(h.leave).toHaveBeenCalledWith('u1')
  })
  it('不在列表但续期成功：不动作，也不反复续期', async () => {
    h.refresh.mockResolvedValue({ session: { user: { id: 'u1' } }, error: null })
    await checkThisDevice(); await checkThisDevice()
    quiet()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
  it('续期报错但本机凭证还在，或读不到：不动作', async () => {
    h.session.mockResolvedValue({ session: { user: { id: 'u1' } }, error: null })
    await checkThisDevice()
    h.session.mockResolvedValue({ session: null, error: { message: 'x' } })
    await checkThisDevice()
    quiet()
  })
  it.each(['unreachable', 'sdk_load_failed'])('续期因 %s 失败：不动作', async (code) => {
    h.refresh.mockResolvedValue({ session: null, error: { code, message: '' } })
    await checkThisDevice()
    quiet()
  })
  it('列表是空的：接口异常，不续期也不退出；有清除标记仍照做', async () => {
    h.list.mockResolvedValue([])
    await checkThisDevice()
    quiet()
    expect(h.refresh).not.toHaveBeenCalled()
    h.age.mockResolvedValue(3)
    await checkThisDevice()
    expect(h.leave).toHaveBeenCalledWith('u1')
  })
  it('列表读不到：不动作', async () => {
    h.list.mockRejectedValue(new Error('down'))
    await checkThisDevice()
    quiet()
    expect(h.refresh).not.toHaveBeenCalled()
  })
  it('在列表里：旧标记取消；刚写的标记先留着', async () => {
    h.list.mockResolvedValue([{ id: 'me' }])
    h.age.mockResolvedValue(10)
    await checkThisDevice()
    expect(h.cancel).not.toHaveBeenCalled()
    h.age.mockResolvedValue(3600)
    await checkThisDevice()
    expect(h.cancel).toHaveBeenCalledWith(['me'])
    quiet()
  })
})

describe('已退出登录', () => {
  beforeEach(() => { const a = useAuthStore(); a.user = null; a.loading = false })
  it('本机数据仍归该账号：有标记才清除', async () => {
    await checkThisDevice()
    quiet()
    h.age.mockResolvedValue(9999)
    await checkThisDevice()
    expect(h.age).toHaveBeenLastCalledWith('u1', 'me')
    expect(h.leave).toHaveBeenCalledWith('u1')
  })
  it('登录态还没查清、或数据不属于任何账号：不查', async () => {
    h.age.mockResolvedValue(9999)
    useAuthStore().loading = true
    await checkThisDevice()
    useAuthStore().loading = false
    localStorage.setItem(K_DATA_OWNER, '__locked__:1')
    await checkThisDevice()
    quiet()
  })
})
