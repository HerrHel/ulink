/**
 * useSpaceMove.test.ts — 移入私密空间逻辑测试
 */
import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useSpaceMove } from '../../composables/domain/useSpaceMove.js'
import { preloadSearchLibs } from '../../lib/search.js'
import { unlockVaultForTest, decryptStoredVault, VAULT_IDB_KEY } from '../helpers/vaultTestKit.js'

// 隔离 IDB（jsdom 无 IndexedDB）
const _mem = vi.hoisted(() => new Map<string, unknown>())
vi.mock('../../stores/storage.js', () => ({
  idbGet: vi.fn(async (k: string) => (_mem.has(k) ? structuredClone(_mem.get(k)) : null)),
  idbRead: vi.fn(async (k: string) => (_mem.has(k) ? structuredClone(_mem.get(k)) : null)),
  idbSet: vi.fn(async (k: string, v: unknown) => { _mem.set(k, structuredClone(v)); return true }),
  localHistoryKey: vi.fn(() => 'lv_history_test'),
}))
/** 读回私密数据集（加密 2.0：落盘是信封密文，需真实解密） */
async function readVault(): Promise<any | null> {
  return decryptStoredVault(_mem.get(VAULT_IDB_KEY))
}

beforeAll(async () => {
  await preloadSearchLibs()
})

describe('useSpaceMove', () => {
  let dataStore: ReturnType<typeof useDataStore>
  let uiStore: ReturnType<typeof useUIStore>
  let spaceMove: ReturnType<typeof useSpaceMove>

  beforeEach(async () => {
    setActivePinia(createPinia())
    _mem.clear()
    await unlockVaultForTest()
    dataStore = useDataStore()
    uiStore = useUIStore()
    spaceMove = useSpaceMove()
    // 私密空间无历史数据（localStorage.clear 由 setup.ts 处理）
  })

  describe('moveBookmarksToVault', () => {
    it('单书签移入私密空间：从主页删除、私密空间建立副本', async () => {
      dataStore.addBookmark({ id: 'b1', title: '测试', url: 't', categoryId: 'all' } as any)
      dataStore._syncMaps()
      await spaceMove.moveBookmarksToVault(['b1'])
      // 主页书签已删除（permanentDelete 使 bookmarkMap 清空）
      expect(dataStore.bookmarkMap['b1']).toBeUndefined()
      // 私密空间 localStorage 应有 vault 键数据
      const vaultData = await readVault()
      expect(vaultData).not.toBeNull()
      expect(vaultData.bookmarks.some((b: any) => b.id === 'b1')).toBe(true)
      // 移入的书签应挂到未分类
      const moved = vaultData.bookmarks.find((b: any) => b.id === 'b1')
      expect(moved.categoryId).toBe('uncategorized')
    })

    it('批量书签移入：全部从主页删除、私密空间含全部副本', async () => {
      dataStore.addBookmark({ id: 'b1', title: 'a', url: 'a', categoryId: 'all' } as any)
      dataStore.addBookmark({ id: 'b2', title: 'b', url: 'b', categoryId: 'all' } as any)
      dataStore._syncMaps()
      await spaceMove.moveBookmarksToVault(['b1', 'b2'])
      expect(dataStore.bookmarkMap['b1']).toBeUndefined()
      expect(dataStore.bookmarkMap['b2']).toBeUndefined()
      const vaultData = await readVault()
      expect(vaultData.bookmarks.some((b: any) => b.id === 'b1')).toBe(true)
      expect(vaultData.bookmarks.some((b: any) => b.id === 'b2')).toBe(true)
    })

    it('子书签递归移入：父+子书签一起迁入私密', async () => {
      dataStore.addBookmark({ id: 'p1', title: '父', url: 'p', categoryId: 'all' } as any)
      dataStore.addBookmark({ id: 'c1', title: '子', url: 'c', categoryId: 'all', parentId: 'p1' } as any)
      dataStore._syncMaps()
      await spaceMove.moveBookmarksToVault(['p1'])
      // 子书签也应从主页删除
      expect(dataStore.bookmarkMap['c1']).toBeUndefined()
      const vaultData = await readVault()
      expect(vaultData.bookmarks.some((b: any) => b.id === 'p1')).toBe(true)
      expect(vaultData.bookmarks.some((b: any) => b.id === 'c1')).toBe(true)
    })

    it('在私密空间内调用无意义（已私密）：不报错、不重复移入', async () => {
      // 用真实存在的书签：原用例只传不存在的 id 且无断言，「错误地照样移动」也会通过
      dataStore.addBookmark({ id: 'b1', title: '已在私密空间', url: 'v', categoryId: 'all' } as any)
      dataStore._syncMaps()
      uiStore.curSpace = 'vault'
      await spaceMove.moveBookmarksToVault(['b1', 'nonexistent'])
      // 当前空间数据原封不动，也不额外写私密空间存储
      expect(dataStore.bookmarkMap['b1']).toBeDefined()
      expect(dataStore.bookmarks.filter((b) => !b.deletedAt)).toHaveLength(1)
      expect(_mem.has(VAULT_IDB_KEY)).toBe(false)
    })
  })

  describe('moveCategoryToVault', () => {
    it('整分类移入：分类+书签从主页删除、私密空间含分类结构', async () => {
      dataStore.addCategory({ id: 'cat1', name: '工作', icon: 'work', color: '#fff', order: 1 } as any)
      dataStore.addBookmark({ id: 'b1', title: '工书', url: 'w', categoryId: 'cat1' } as any)
      dataStore.addBookmark({ id: 'b2', title: '工书2', url: 'w2', categoryId: 'cat1' } as any)
      dataStore._syncMaps()
      await spaceMove.moveCategoryToVault('cat1')
      // 主页：分类和书签均已删除
      expect(dataStore.categoryMap['cat1']).toBeUndefined()
      expect(dataStore.bookmarkMap['b1']).toBeUndefined()
      expect(dataStore.bookmarkMap['b2']).toBeUndefined()
      // 私密空间：含分类和书签
      const vaultData = await readVault()
      expect(vaultData.categories.some((c: any) => c.id === 'cat1')).toBe(true)
      expect(vaultData.bookmarks.some((b: any) => b.id === 'b1')).toBe(true)
      expect(vaultData.bookmarks.some((b: any) => b.id === 'b2')).toBe(true)
    })

    it('分类下子书签若父级留在主页（未随迁），移入私密后 parentId 自动置 null 避免孤儿不可见', async () => {
      dataStore.addCategory({ id: 'cat1', name: '工作', icon: 'work', color: '#fff', order: 1 } as any)
      dataStore.addBookmark({ id: 'b_parent_main', title: '主页父书签', url: 'pm', categoryId: 'other' } as any)
      dataStore.addBookmark({ id: 'b_child_cat1', title: '子书签', url: 'cc', categoryId: 'cat1', parentId: 'b_parent_main' } as any)
      dataStore._syncMaps()
      await spaceMove.moveCategoryToVault('cat1')
      const vaultData = await readVault()
      const childInVault = vaultData.bookmarks.find((b: any) => b.id === 'b_child_cat1')
      expect(childInVault).toBeDefined()
      expect(childInVault.parentId).toBeNull()
    })

    it('不可移入虚拟分类（CAT_ALL/CAT_UNCATEGORIZED）', async () => {
      // 与生产一致：「全部」随默认数据加载进 categories（config/constants.ts 默认分类），
      // 不经 addCategory（后者会拒收虚拟分类 id）。若测试里没有这个条目，守卫失效时后续
      // `if (!cat) return` 也会兜住，测试测不出差别（变异测试 M18 曾因此存活）。
      dataStore.categories = [{ id: 'all', name: '全部', icon: 'grid', color: '#122E8A', order: 0 } as any]
      dataStore.addBookmark({ id: 'bA', title: '全部下', url: 'a', categoryId: 'all' } as any)
      dataStore.addBookmark({ id: 'bU', title: '未分类下', url: 'u', categoryId: 'uncategorized' } as any)
      dataStore._syncMaps()
      await spaceMove.moveCategoryToVault('all')
      await spaceMove.moveCategoryToVault('uncategorized')
      // 虚拟分类不可整体移入：其下书签留在主页，私密空间不被写入
      expect(dataStore.categoryMap['all']).toBeDefined()
      expect(dataStore.bookmarkMap['bA']).toBeDefined()
      expect(dataStore.bookmarkMap['bU']).toBeDefined()
      expect(_mem.has(VAULT_IDB_KEY)).toBe(false)
    })
  })

  describe('moveGroupsToVault', () => {
    it('组+成员书签移入私密空间', async () => {
      dataStore.addBookmark({ id: 'b1', title: '成员', url: 'b', categoryId: 'all' } as any)
      dataStore.addGroup({ id: 'g1', name: '测试组', categoryId: 'all', icon: '', order: 0, isExpanded: false, attributes: {}, bookmarkIds: ['b1'], notes: '', useCount: 0 } as any)
      dataStore._syncMaps()
      await spaceMove.moveGroupsToVault(['g1'])
      // 组和成员都从主页删除
      expect(dataStore.groupMap['g1']).toBeUndefined()
      expect(dataStore.bookmarkMap['b1']).toBeUndefined()
      // 私密空间含组和成员
      const vaultData = await readVault()
      expect(vaultData.siblingGroups.some((g: any) => g.id === 'g1')).toBe(true)
      expect(vaultData.bookmarks.some((b: any) => b.id === 'b1')).toBe(true)
      // 组若在主页挂在未迁入私密的分类，移入私密后应回落至 uncategorized，避免在私密空间指向幽灵分类
      const gInVault = vaultData.siblingGroups.find((g: any) => g.id === 'g1')
      expect(gInVault.categoryId).toBe('uncategorized')
    })
  })
})
