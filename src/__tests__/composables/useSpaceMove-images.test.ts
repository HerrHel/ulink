/**
 * useSpaceMove-images.test.ts — 移入私密空间 / 远端删除合并不得清理组笔记图片
 *
 * 回归：permanentDeleteGroup 会调 cleanupGroupImagesOnDelete 删除对象存储里 <uid>/<groupId>/ 下的图片。
 * 移入私密空间的组副本沿用同一 id 与同一份笔记 HTML，清图会让私密空间里的图片全部失效；
 * 其他设备拉到这条远端删除时同样不能清（见 docs/VAULT_CLOUD_SYNC_DESIGN.md §5.4）。
 * 只有本机主动彻底删除才清图。
 */
import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useDataStore } from '../../stores/data.js'
import { useSpaceMove } from '../../composables/domain/useSpaceMove.js'
import { _permanentDeleteWithoutEcho } from '../../composables/domain/syncLocalMerge.js'
import { preloadSearchLibs } from '../../lib/search.js'
import { unlockVaultForTest, decryptStoredVault, VAULT_IDB_KEY } from '../helpers/vaultTestKit.js'

const cleanupSpy = vi.hoisted(() => vi.fn(async () => {}))

vi.mock('../../lib/imageStorage.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../lib/imageStorage.js')>()
  return { ...mod, cleanupGroupImagesOnDelete: cleanupSpy }
})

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

const NOTES = '<p>带图笔记</p><img src="https://example.test/storage/v1/object/public/note-images/u1/g1/a.png">'

function addGroupWithImage(ds: ReturnType<typeof useDataStore>, id = 'g1', categoryId = 'all') {
  ds.addBookmark({ id: `${id}-b`, title: '成员', url: 'https://m.test', categoryId } as any)
  ds.addGroup({
    id, name: '带图组', categoryId, icon: '', order: 0, isExpanded: false, attributes: {},
    bookmarkIds: [`${id}-b`], notes: NOTES, useCount: 0,
  } as any)
  ds._syncMaps()
}

describe('组笔记图片：只有本机主动彻底删除才清理', () => {
  let ds: ReturnType<typeof useDataStore>

  beforeEach(async () => {
    setActivePinia(createPinia())
    _mem.clear()
    await unlockVaultForTest()
    ds = useDataStore()
    cleanupSpy.mockClear()
  })

  it('moveGroupsToVault：不清图，私密副本保留原笔记 HTML', async () => {
    addGroupWithImage(ds)
    await useSpaceMove().moveGroupsToVault(['g1'])
    expect(ds.groupMap['g1']).toBeUndefined()
    expect(cleanupSpy).not.toHaveBeenCalled()
    const vault = await readVault()
    expect(vault.siblingGroups.find((g: any) => g.id === 'g1').notes).toBe(NOTES)
  })

  it('moveCategoryToVault：整分类连组移入不清图', async () => {
    ds.addCategory({ id: 'cat1', name: '工作', icon: 'work', color: '#fff', order: 1 } as any)
    addGroupWithImage(ds, 'g1', 'cat1')
    await useSpaceMove().moveCategoryToVault('cat1')
    expect(ds.groupMap['g1']).toBeUndefined()
    expect(cleanupSpy).not.toHaveBeenCalled()
  })

  it('moveBookmarksToVault：成员全部移走导致整组随迁时不清图', async () => {
    addGroupWithImage(ds)
    await useSpaceMove().moveBookmarksToVault(['g1-b'])
    expect(cleanupSpy).not.toHaveBeenCalled()
  })

  it('远端删除合并（_permanentDeleteWithoutEcho）不清图', () => {
    addGroupWithImage(ds)
    _permanentDeleteWithoutEcho(ds as any, 'group', 'g1')
    expect(ds.groupMap['g1']).toBeUndefined()
    expect(cleanupSpy).not.toHaveBeenCalled()
  })

  it('本机主动彻底删除仍然清图', () => {
    addGroupWithImage(ds)
    ds.permanentDeleteGroup('g1')
    expect(cleanupSpy).toHaveBeenCalledTimes(1)
    expect(cleanupSpy).toHaveBeenCalledWith('g1', NOTES)
  })
})
