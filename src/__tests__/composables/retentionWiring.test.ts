import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'

const _auth = vi.hoisted(() => ({ state: null as { isLoggedIn: boolean; loading: boolean; authModalOpen: boolean } | null }))
vi.mock('../../composables/domain/useAuth.js', () => ({ useAuth: () => _auth.state }))

const _share = vi.hoisted(() => ({
  fetchPublicGroup: vi.fn(),
  forkPublicGroup: vi.fn(async () => 'g-forked'),
  forkPublicCategory: vi.fn(async () => 'cat-forked'),
}))
vi.mock('../../composables/domain/useDataShare.js', async (orig) => {
  const real = await orig<typeof import('../../composables/domain/useDataShare.js')>()
  return {
    ...real,
    fetchPublicGroup: _share.fetchPublicGroup,
    forkPublicGroup: _share.forkPublicGroup,
    forkPublicCategory: _share.forkPublicCategory,
  }
})
vi.mock('../../lib/toast.js', () => ({
  toast: vi.fn(),
  toastWithAction: vi.fn(),
  toastWithUndo: vi.fn(),
  showConfirm: vi.fn(() => Promise.resolve(true)),
}))
vi.mock('../../lib/search.js', () => ({ clearSearchCache: vi.fn() }))
vi.mock('../../stores/app.js', () => ({ saveAppData: vi.fn(), debouncedSaveAppData: vi.fn() }))

import { useShareStore } from '../../stores/share.js'
import { importFromDataInternal } from '../../composables/domain/useDataIO.js'
import type { Bookmark } from '../../types.js'
import {
  __resetRetentionPromptsForTest,
  guestShareSavedState,
  recentImportCountState,
} from '../../lib/retentionPrompts.js'

describe('retention wiring (share.fork & useDataIO.import)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    __resetRetentionPromptsForTest()
    _share.fetchPublicGroup.mockReset().mockResolvedValue({
      group: { id: 'gs1', name: 'Tool pack', notes: '<p>hi</p>', bookmarkIds: ['b1'], categoryId: 'c1', isPublic: true },
      bookmarks: [{ id: 'b1', title: 'Tool', url: 'https://tool.example', categoryId: 'c1' }],
    })
  })

  it('未登录访客 fork 分享后设置 guestShareSavedState；已登录用户不设置', async () => {
    _auth.state = reactive({ isLoggedIn: false, loading: false, authModalOpen: false })
    const share = useShareStore()
    await share.enter('gs1')
    await share.fork()
    expect(guestShareSavedState.value).toBe(true)

    localStorage.clear()
    __resetRetentionPromptsForTest()
    _auth.state = reactive({ isLoggedIn: true, loading: false, authModalOpen: false })
    await share.enter('gs1')
    await share.fork()
    expect(guestShareSavedState.value).toBe(false)
  })

  it('批量导入 >=10 个新书签时记录 recentImportCountState，<10 个不触发', () => {
    const mk = (n: number, prefix: string): Bookmark[] =>
      Array.from({ length: n }, (_, i) => ({
        id: `${prefix}-${i}`,
        title: `Site ${prefix} ${i}`,
        url: `https://${prefix}-${i}.example.com`,
        username: '',
        password: '',
        notes: '',
        icon: '',
        categoryId: 'uncategorized',
        parentId: null,
        order: i,
        useCount: 0,
        attributes: {},
        isExpanded: false,
        createdAt: 1,
        updatedAt: 1,
      }))

    importFromDataInternal({ bookmarks: mk(5, 'few') }, 'HTML')
    expect(recentImportCountState.value).toBe(0)

    importFromDataInternal({ bookmarks: mk(12, 'many') }, 'HTML')
    expect(recentImportCountState.value).toBe(12)
  })
})
