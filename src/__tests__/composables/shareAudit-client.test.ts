/**
 * 分享功能审查复现（前端，只用假数据）。
 * 断言写的是「现状」：用例通过 = 问题确实存在；修复后应把对应断言改过来。
 */
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const db = vi.hoisted(() => ({ updateError: null as unknown }))
vi.mock('../../lib/dbApi.js', () => {
  // 云端桩：update 命中 0 行也不报错（与 PostgREST 一致），select 查不到行
  const chain = (result: () => unknown) => {
    const c: Record<string, unknown> = {}
    for (const m of ['eq', 'select', 'delete']) c[m] = () => c
    c.maybeSingle = async () => ({ data: null, error: null })
    c.then = (ok: (v: unknown) => unknown, no: (e: unknown) => unknown) => Promise.resolve(result()).then(ok, no)
    return c
  }
  return {
    dbFrom: () => ({
      update: () => chain(() => ({ error: db.updateError })),
      select: () => chain(() => ({ data: [], error: null })),
      delete: () => chain(() => ({ error: null })),
    }),
    dbRpc: async () => ({ data: null, error: null }),
  }
})
vi.mock('../../composables/domain/useAuth.js', () => ({
  useAuth: () => ({ user: { id: 'u1' }, isLoggedIn: true }),
}))
vi.mock('../../composables/domain/useCloudSync.js', () => ({
  useCloudSync: () => ({ fullSync: async () => {}, syncImmediate: async () => true }),
}))

import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useAuthStore } from '../../stores/auth.js'
import { setGroupPublic, stopAllUserShares } from '../../composables/domain/syncShare.js'
import { forkPublicGroup } from '../../composables/domain/useDataShare.js'
import { importFromDataInternal } from '../../composables/domain/useDataIO.js'
import ShareModal from '../../components/modals/ShareModal.vue'
import type { Bookmark, SiblingGroup } from '../../types.js'

const bm = (id: string, extra: Partial<Bookmark> = {}): Bookmark => ({
  id, title: id, url: `https://${id}.test/`, icon: '', username: '', password: '', notes: '',
  categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {},
  isExpanded: false, createdAt: 1, updatedAt: 1, ...extra,
})
const grp = (id: string, extra: Partial<SiblingGroup> = {}): SiblingGroup => ({
  id, name: id, categoryId: 'uncategorized', icon: '', order: 0, isExpanded: false,
  attributes: {}, bookmarkIds: [], notes: '', useCount: 0, updatedAt: 1, ...extra,
})

let pinia: ReturnType<typeof createPinia>
beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  localStorage.clear()
  db.updateError = null
  useAuthStore().user = { id: 'u1', email: 'a@test.invalid' } as never
})

describe('取消 / 开启分享', () => {
  it('云端取消失败：本机仍显示已分享，「全部停止」如实报失败', async () => {
    const ds = useDataStore()
    ds.addGroup(grp('g1', { isPublic: true }))
    db.updateError = { message: 'network' }
    expect(await setGroupPublic('g1', false)).toBe(false)
    expect(ds.groupMap.g1.isPublic).toBe(true)
    expect(await stopAllUserShares()).toBe(false)
    expect(ds.groupMap.g1.isPublic).toBe(true)
  })

  it('云端没有这一行（更新 0 行）不报「已开启」', async () => {
    useDataStore().addGroup(grp('g2'))
    expect(await setGroupPublic('g2', true)).toBe(false)
    expect(useDataStore().groupMap.g2.isPublic).toBeFalsy()
  })

  it('回收站里的公开组：「全部停止」能覆盖到（正常项）', async () => {
    const ds = useDataStore()
    ds.addGroup(grp('g3', { isPublic: true }))
    ds.deleteGroup('g3')
    await stopAllUserShares()
    expect(ds.groupMap.g3.isPublic).toBe(false)
  })

  it('导入备份里 isPublic=true 的组进来后不公开', () => {
    importFromDataInternal(
      { categories: [], bookmarks: [], customAttributes: [], siblingGroups: [grp('g4', { isPublic: true })] },
      'backup',
    )
    expect(useDataStore().groupMap.g4?.isPublic).toBe(false)
  })

  it('公开组移进回收站再恢复，本机也变回不公开', () => {
    const ds = useDataStore()
    ds.addGroup(grp('g4r', { isPublic: true }))
    ds.deleteGroup('g4r')
    ds.restoreGroup('g4r')
    expect(ds.groupMap.g4r.isPublic).toBe(false)
  })

  it('点「开启分享」不改组内书签及子书签的分类', async () => {
    const ds = useDataStore()
    ds.addCategory({ id: 'work', name: '工作', icon: '', color: '', order: 0 } as never)
    ds.addCategory({ id: 'home', name: '私事', icon: '', color: '', order: 1 } as never)
    ds.addBookmark(bm('m1', { categoryId: 'home' }))
    ds.addBookmark(bm('m2', { categoryId: 'home', parentId: 'm1' }))
    ds.addGroup(grp('g5', { categoryId: 'work', bookmarkIds: ['m1'] }))
    useUIStore().openShareModal('group', 'g5')
    const wrapper = mount(ShareModal, { global: { plugins: [pinia] } })
    await wrapper.find('.share-disabled-section .btn-primary').trigger('click')
    await flushPromises()
    expect(ds.bookmarkMap.m1.categoryId).toBe('home')
    expect(ds.bookmarkMap.m2.categoryId).toBe('home')
    wrapper.unmount()
  })
})

describe('保存别人的分享', () => {
  const shared = () => grp('src', { name: '清单', bookmarkIds: ['r1', 'r2'] })

  it('本机已有的网址在新组里引用本机那条；再点一次不重复生成', async () => {
    const ds = useDataStore()
    ds.addBookmark(bm('mine', { url: 'https://r1.test/' }))
    const first = await forkPublicGroup(shared(), [bm('r1'), bm('r2')], { quiet: true })
    expect(ds.groupMap[first].bookmarkIds).toHaveLength(2)
    expect(ds.groupMap[first].bookmarkIds).toContain('mine')
    expect(ds.bookmarks).toHaveLength(2)
    expect(await forkPublicGroup(shared(), [bm('r1'), bm('r2')], { quiet: true })).toBe(first)
  })

  it('分享里两条只差 #锚点的书签，两条都存下', async () => {
    const ds = useDataStore()
    const gid = await forkPublicGroup(
      shared(),
      [bm('r1', { url: 'https://doc.test/a#one' }), bm('r2', { url: 'https://doc.test/a#two' })],
      { quiet: true },
    )
    expect(ds.groupMap[gid].bookmarkIds).toHaveLength(2)
  })

  it('带来标签名时：同名用本机标签，没有的按原名新建', async () => {
    const ds = useDataStore()
    ds.addAttribute({ id: 'mine_attr', name: '常用', type: 'boolean' })
    const gid = await forkPublicGroup(
      grp('src3', { bookmarkIds: ['t2'] }), [bm('t2', { attributes: { their_a: true, their_b: true } })],
      { quiet: true, attributeDefs: [{ id: 'their_a', name: '常用' }, { id: 'their_b', name: '新标签' }] },
    )
    expect(ds.bookmarkMap[ds.groupMap[gid].bookmarkIds[0]].attributes).toEqual({ mine_attr: true, their_b: true })
    expect(ds.attributeMap.their_b?.name).toBe('新标签')
  })

  it('没带标签名时原样保留编号', async () => {
    const ds = useDataStore()
    const gid = await forkPublicGroup(
      grp('src2', { bookmarkIds: ['t1'] }), [bm('t1', { attributes: { attr_x: true } })], { quiet: true },
    )
    expect(ds.bookmarkMap[ds.groupMap[gid].bookmarkIds[0]].attributes).toEqual({ attr_x: true })
    expect(ds.attributeMap.attr_x).toBeUndefined()
  })
})
