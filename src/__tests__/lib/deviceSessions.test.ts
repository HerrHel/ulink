/** 登录设备：列表解析、退出顺序、清除标记的写入与撤销 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  log: [] as string[], list: [] as string[], stuck: new Set<string>(), listFails: false, markFails: false,
}))
vi.mock('../../lib/cloudbase.js', () => ({
  ensureCbReady: async () => true,
  getCbOAuthClient: () => ({
    getDeviceId: async () => 'me',
    request: async (url: string, o: { method: string }) => {
      if (o.method === 'GET') {
        if (h.listFails) throw new Error('down')
        return { data: h.list.map((id) => ({ device_id: id, user_agent: 'x', created_at: '2027-01-01T00:00:00Z' })) }
      }
      const id = url.split('/').pop()!
      h.log.push('kick ' + id)
      if (!h.stuck.has(id)) h.list = h.list.filter((x) => x !== id)
      return {}
    },
  }),
}))
vi.mock('../../lib/dbApi.js', () => ({
  dbRpc: async (fn: string, p: { p_device_ids: string[] }) => {
    h.log.push(`${fn === 'request_my_device_wipe' ? 'mark' : 'unmark'} ${p.p_device_ids.join(',')}`)
    return fn === 'request_my_device_wipe' && h.markFails ? { data: null, error: { message: 'no function' } } : { data: true, error: null }
  },
}))
import { describeUserAgent, parseDevices, signOutDevices } from '../../lib/deviceSessions.js'

beforeEach(() => { h.log = []; h.list = ['me', 'a', 'b']; h.stuck.clear(); h.listFails = h.markFails = false })

describe('退出设备', () => {
  it('先写清除标记再退出，以重新读到的列表为准', async () => {
    const r = await signOutDevices(['a', 'b'], true)
    expect(h.log).toEqual(['mark a,b', 'kick a', 'kick b'])
    expect(r).toMatchObject({ ok: true, devices: [{ id: 'me' }] })
  })
  it('标记写不成就一台都不退', async () => {
    h.markFails = true
    expect(await signOutDevices(['a'], true)).toEqual({ ok: false, reason: 'wipe' })
    expect(h.log.some((x) => x.startsWith('kick'))).toBe(false)
  })
  it('没退掉的设备撤销标记，不报成功', async () => {
    h.stuck.add('b')
    expect(await signOutDevices(['a', 'b'], true)).toMatchObject({ ok: false, reason: 'partial' })
    expect(h.log[h.log.length - 1]).toBe('unmark b')
  })
  it('不清除时不碰标记；读不到列表时不下结论', async () => {
    h.listFails = true
    expect(await signOutDevices(['a'], false)).toEqual({ ok: false, reason: 'unknown' })
    expect(h.log).toEqual(['kick a'])
  })
})

describe('解析', () => {
  it('兼容数组与外层包装；认不出的回包返回 null 而不是空列表', () => {
    const row = { device_id: 'd', user_agent: 'u', created_at: 1_800_000_000 }
    for (const raw of [[row], { devices: [row] }, { total: 1, data: [row] }]) {
      expect(parseDevices(raw)).toEqual([{ id: 'd', userAgent: 'u', createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000 }])
    }
    expect(parseDevices([])).toEqual([])
    for (const raw of [null, {}, 'x', [{ id: 1 }]]) expect(parseDevices(raw)).toBeNull()
  })
  it('设备名', () => {
    expect(describeUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0')).toBe('Edge · Windows')
    expect(describeUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605 Version/18.0 Mobile Safari/604.1')).toBe('Safari · iPhone')
    expect(describeUserAgent('Mozilla/5.0 (Linux; Android 15) Chrome/140.0 Mobile Safari/537.36 MicroMessenger/8')).toBe('WeChat · Android')
    expect(describeUserAgent('curl')).toBe('')
  })
})
