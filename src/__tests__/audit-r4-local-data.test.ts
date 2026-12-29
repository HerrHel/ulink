/**
 * 第四轮审查：本机数据被悄悄改掉的三处
 * ① 编辑弹窗打开时取消解锁，之后才解锁并保存，加密密码不得被清空；
 * ② 他端彻底删除父书签，子书签还没上云的修改要留着待同步；
 * ③ 软删的自定义属性，刷新页面后恢复仍能找回关联。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { useDataStore, DAM_KEY } from '../stores/data.js'
import { useE2EStore } from '../stores/e2e.js'
import { useUIStore } from '../stores/ui.js'
import { bmForm, closeBmModal, openBmModal, saveBm } from '../composables/domain/useBookmark.js'
import { _deleteWithoutEcho, _permanentDeleteWithoutEcho, mergeGroupMembers } from '../composables/domain/syncLocalMerge.js'
import { reloadFromOtherInstance } from '../composables/useAppLifecycle.js'
import { __testMarkDataReady, __testResetDataReady } from '../lib/dataReady.js'
import { decryptPasswordWithKey, encrypt } from '../crypto.js'
import type { Bookmark, EncryptedPassword, SiblingGroup } from '../types.js'
import BookmarkModal from '../components/modals/BookmarkModal.vue'

const persisted = vi.hoisted(() => ({ data: null as unknown }))
vi.mock('../stores/persist.js', async (orig) => {
  const mod = await orig<Record<string, unknown>>()
  return { ...mod, loadData: async () => structuredClone(persisted.data) }
})

const bm = (id: string, x: Partial<Bookmark> = {}) => ({
  id, title: id, url: `https://${id}.example/`, icon: '', username: '', password: '', notes: '', categoryId: 'uncategorized',
  parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1, ...x,
}) as Bookmark

describe('① 取消解锁后再解锁并保存', () => {
  let key: CryptoKey
  let cipher: EncryptedPassword
  let e2e: ReturnType<typeof useE2EStore>
  beforeEach(async () => {
    key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
    const [salt, iv, data] = (await encrypt('secret123', key)).split('.')
    cipher = { encrypted: true, salt, iv, data }
    const ds = useDataStore()
    ds.bookmarks = [bm('b1', { password: cipher })]
    ds._syncMaps()
    e2e = useE2EStore()
    e2e.setEnabled(true)
    // 打开编辑，弹出解锁框，用户点取消
    const opening = openBmModal('b1')
    await vi.waitFor(() => expect(e2e.pendingUnlock.length).toBe(1))
    e2e.pendingUnlock.splice(0).forEach((r) => r(false))
    await opening
    expect(bmForm.password).toBe('')
  })
  afterEach(() => { closeBmModal(); e2e.lock() })
  const unlock = () => { e2e.setKey(key); e2e.setUnlocked(true) }

  it('直接保存：保留原密文', async () => {
    unlock()
    await saveBm()
    expect(useDataStore().bookmarkMap.b1.password).toEqual(cipher)
  })

  it('弹窗里解锁：密码补进框里；这时再清空并保存才算真的清空', async () => {
    const w = mount(BookmarkModal)
    unlock()
    await vi.waitFor(() => expect(bmForm.password).toBe('secret123'))
    bmForm.password = ''
    await saveBm()
    expect(useDataStore().bookmarkMap.b1.password).toBe('')
    w.unmount()
  })

  it('解锁前后已输入新密码：以新输入的为准', async () => {
    const w = mount(BookmarkModal)
    bmForm.password = 'new-one'
    unlock()
    await flushPromises()
    await new Promise((r) => setTimeout(r, 20))
    expect(bmForm.password).toBe('new-one')
    await saveBm()
    expect(await decryptPasswordWithKey(useDataStore().bookmarkMap.b1.password as EncryptedPassword, key)).toBe('new-one')
    w.unmount()
  })
})

describe('② 父书签在他端被删', () => {
  it.each([
    ['彻底删除', _permanentDeleteWithoutEcho],
    ['移入回收站', _deleteWithoutEcho],
  ])('%s：子书签没推的修改和「新建」标记都留着，没改过的不回推', (_n, remove) => {
    const ds = useDataStore()
    ds.bookmarks = [bm('p'), bm('edited', { parentId: 'p' }), bm('fresh', { parentId: 'p' }), bm('idle', { parentId: 'p' })]
    ds._syncMaps()
    ds.updateBookmark('edited', { title: '离线改的' })
    ds._markDirty('fresh')
    ds._newIds.add('fresh')
    ds.updateBookmark('p', { title: '父也改过' })
    remove(ds, 'bookmark', 'p')
    expect(ds.bookmarkMap.edited).toMatchObject({ title: '离线改的', parentId: null })
    expect(ds._dirtyIds.has('edited')).toBe(true)
    expect(ds._changedFields.get('edited')?.has('title')).toBe(true)
    expect(ds._newIds.has('fresh')).toBe(true)
    expect(ds._dirtyIds.has('idle')).toBe(false)
    if (remove === _permanentDeleteWithoutEcho) expect(ds._dirtyIds.has('p')).toBe(false)
  })
})

describe('② 他端删除的附带改动不回推，哪怕条目自己有别的待推修改', () => {
  const group = (id: string, bookmarkIds: string[]) => ({
    id, name: id, categoryId: 'uncategorized', icon: '', order: 0, isExpanded: false, attributes: {}, bookmarkIds, notes: '',
    updatedAt: 1, createdAt: 1, useCount: 0, isPublic: false,
  }) as unknown as SiblingGroup

  it.each([
    ['彻底删除', _permanentDeleteWithoutEcho],
    ['移入回收站', _deleteWithoutEcho],
  ])('%s：只留用户改过的字段；他端同时往组里加的成员不丢', (_n, remove) => {
    const ds = useDataStore()
    ds.bookmarks = [bm('a'), bm('p'), bm('x'), bm('child', { parentId: 'p' }), bm('moved', { parentId: 'p' })]
    ds.siblingGroups = [group('g', ['a', 'p'])]
    ds._syncMaps()
    ds.updateBookmark('child', { title: '新标题' })
    ds.updateGroup('g', { name: '新组名' })
    // 用户自己改过父级的，这个字段要照推
    ds.updateBookmark('moved', { parentId: 'a' })
    remove(ds, 'bookmark', 'p')

    expect([...ds._changedFields.get('child')!]).toEqual(['title'])
    expect(Object.keys(ds._changedFields.get('child')!.base!)).toEqual(['title'])
    expect([...ds._changedFields.get('g')!]).toEqual(['name'])
    expect([...ds._changedFields.get('moved')!]).toEqual(['parentId'])
    mergeGroupMembers(ds, 'g', ['a', 'x'], '')
    expect(ds.groupMap.g.bookmarkIds).toEqual(['a', 'x'])
  })
})

describe('③ 软删属性后重新载入', () => {
  it('重新载入会读回关联，恢复后书签重新带上该属性', async () => {
    const ds = useDataStore()
    useUIStore().curSpace = 'main'
    ds.bookmarks = [bm('b', { attributes: { a1: true } })]
    ds.customAttributes = [{ id: 'a1', name: '标签', type: 'boolean' }]
    ds._syncMaps()
    ds.deleteAttribute('a1')
    expect(localStorage.getItem(DAM_KEY)).toContain('a1')
    if (ds._saveTimer) { clearTimeout(ds._saveTimer); ds._saveTimer = null }
    persisted.data = JSON.parse(JSON.stringify({
      bookmarks: ds.bookmarks, categories: ds.categories, siblingGroups: [], customAttributes: ds.customAttributes,
    }))
    ds._deletedAttrMemberships = new Map() // 新页面的内存是空的
    __testMarkDataReady()
    // 前面用例的保存可能还在落盘，此时重新载入会按设计推迟
    await vi.waitFor(async () => {
      await reloadFromOtherInstance()
      expect(ds._deletedAttrMemberships.size).toBe(1)
    })
    __testResetDataReady()
    ds.restoreAttribute('a1')
    expect(ds.bookmarkMap.b.attributes.a1).toBe(true)
  })
})
