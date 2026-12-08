/**
 * 组分享 key 缓存（20261208000005，审计 F-02 残余）：链接段 /s/<key> 由库端登记表决定，
 * 撞号（如种子组 sg_welcome）时 key ≠ 组 id。锁定：
 *  - groupShareUrl 未取到 key 时回退组 id（旧后端 / 网络失败不至于没有链接）；
 *  - loadMyGroupShareKeys 只收合法 key，坏行忽略；未登录不发请求；
 *  - resolveGroupShareKey 缓存命中不重复请求（key 永久不变）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const _auth = vi.hoisted(() => ({ user: { id: 'user-abc' } as { id: string } | null }))
vi.mock('../../composables/domain/useAuth.js', () => ({
  useAuth: () => ({ user: _auth.user, isLoggedIn: _auth.user != null }),
}))

const _db = vi.hoisted(() => ({
  calls: [] as string[],
  ret: { data: [] as unknown, error: null as unknown },
}))
vi.mock('../../lib/dbApi.js', () => ({
  dbFrom: vi.fn(),
  dbRpc: (fn: string) => {
    _db.calls.push(fn)
    return { then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(_db.ret).then(res, rej) }
  },
}))

import {
  groupShareUrl, loadMyGroupShareKeys, resolveGroupShareKey, _resetGroupShareKeysForTest,
} from '../../composables/domain/syncShare.js'
import { SHARE_BASE } from '../../config/urls.js'

beforeEach(() => {
  setActivePinia(createPinia())
  _resetGroupShareKeysForTest()
  _auth.user = { id: 'user-abc' }
  _db.calls = []
  _db.ret = { data: [], error: null }
})

describe('组分享 key', () => {
  it('未取到 key 时链接回退组 id', () => {
    expect(groupShareUrl('g-1')).toBe(`${SHARE_BASE}/g-1`)
  })

  it('取到 key 后链接用 key；非法行被忽略', async () => {
    _db.ret = {
      data: [
        { group_id: 'sg_welcome', share_key: 'sg_welcome-0123456789' },
        { group_id: 'g-bad', share_key: '../etc' },
        { group_id: 42, share_key: 'x1' },
        null,
      ],
      error: null,
    }
    expect(await loadMyGroupShareKeys()).toBe(true)
    expect(_db.calls).toEqual(['get_my_group_share_keys'])
    expect(groupShareUrl('sg_welcome')).toBe(`${SHARE_BASE}/sg_welcome-0123456789`)
    expect(groupShareUrl('g-bad')).toBe(`${SHARE_BASE}/g-bad`)
  })

  it('resolveGroupShareKey：缓存命中不再请求；RPC 出错回退组 id', async () => {
    _db.ret = { data: [{ group_id: 'g-a', share_key: 'g-a-abcdef0123' }], error: null }
    expect(await resolveGroupShareKey('g-a')).toBe('g-a-abcdef0123')
    expect(await resolveGroupShareKey('g-a')).toBe('g-a-abcdef0123')
    expect(_db.calls).toHaveLength(1)

    _db.ret = { data: null, error: { message: 'function does not exist' } }
    expect(await resolveGroupShareKey('g-old-backend')).toBe('g-old-backend')
  })

  it('未登录不发请求', async () => {
    _auth.user = null
    expect(await loadMyGroupShareKeys()).toBe(false)
    expect(_db.calls).toEqual([])
  })
})
