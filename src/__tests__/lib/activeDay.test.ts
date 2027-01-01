/** 登录用户来访记录：10 分钟内只记一次、不带任何参数、失败不刷屏、换账号不串 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const rpc = vi.hoisted(() => vi.fn())
const allowed = vi.hoisted(() => vi.fn((_uid: string) => true))
vi.mock('../../lib/dbApi.js', () => ({ dbRpc: rpc }))
vi.mock('../../lib/dataOwner.js', async (orig) => ({ ...(await orig<object>()), isSyncAllowedFor: allowed }))

import { _setReportingOverrideForTest } from '../../lib/errorReporter.js'

const setVisible = (v: string) => Object.defineProperty(document, 'visibilityState', { value: v, configurable: true })
const setWebdriver = (v: boolean) => Object.defineProperty(navigator, 'webdriver', { value: v, configurable: true })
let mod: typeof import('../../lib/activeDay.js')

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-30T15:00:00Z')) // 北京时间 23:00
  vi.resetModules()
  localStorage.clear()
  rpc.mockReset().mockResolvedValue({ data: true, error: null })
  allowed.mockReset().mockReturnValue(true)
  setVisible('visible')
  setWebdriver(false)
  mod = await import('../../lib/activeDay.js')
  ;(await import('../../lib/errorReporter.js'))._setReportingOverrideForTest(true)
  return () => { vi.useRealTimers(); _setReportingOverrideForTest(null) }
})

describe('recordActiveDay', () => {
  it('隔 10 分钟再来会更新最后时间；旧版存下的天数不挡新记录', async () => {
    localStorage.setItem(mod.ACTIVE_DAY_KEY, '20817')
    await mod.recordActiveDay('A')
    vi.setSystemTime(new Date('2026-12-30T15:09:00Z'))
    await mod.recordActiveDay('A')
    expect(rpc).toHaveBeenCalledTimes(1)
    vi.setSystemTime(new Date('2026-12-30T15:11:00Z'))
    await mod.recordActiveDay('A')
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('刚记过不重复记，北京时间过零点后立刻再记；请求里没有任何内容', async () => {
    vi.setSystemTime(new Date('2026-12-30T15:55:00Z'))
    await mod.recordActiveDay('A')
    await mod.recordActiveDay('A')
    expect(rpc.mock.calls).toEqual([['record_my_active_day']])
    vi.setSystemTime(new Date('2026-12-30T16:01:00Z'))
    await mod.recordActiveDay('A')
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('没记成：10 分钟内不重试，之后再试；抛错也不外泄', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'x' } }).mockRejectedValueOnce(new Error('offline'))
    await mod.recordActiveDay('A')
    await mod.recordActiveDay('A')
    expect(rpc).toHaveBeenCalledTimes(1)
    vi.setSystemTime(new Date('2026-12-30T15:11:00Z'))
    await mod.recordActiveDay('A')
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(localStorage.getItem(mod.ACTIVE_DAY_KEY)).toBeNull()
  })

  it('未登录、后台标签页、自动化、非线上环境、本机数据属于别的账号时都不记', async () => {
    await mod.recordActiveDay(undefined)
    setVisible('hidden'); await mod.recordActiveDay('A'); setVisible('visible')
    setWebdriver(true); await mod.recordActiveDay('A'); setWebdriver(false)
    allowed.mockReturnValue(false); await mod.recordActiveDay('A'); allowed.mockReturnValue(true)
    ;(await import('../../lib/errorReporter.js'))._setReportingOverrideForTest(false)
    await mod.recordActiveDay('A')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('等待期间换了账号：不替新账号落标记', async () => {
    rpc.mockImplementationOnce(async () => { allowed.mockReturnValue(false); return { data: true, error: null } })
    await mod.recordActiveDay('A')
    expect(localStorage.getItem(mod.ACTIVE_DAY_KEY)).toBeNull()
    allowed.mockReturnValue(true)
    await mod.recordActiveDay('B')
    expect(rpc).toHaveBeenCalledTimes(2)
  })
})
