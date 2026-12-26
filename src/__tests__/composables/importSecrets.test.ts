/**
 * 备份里有密文时的处理（真实加密）：对、错、跳过、取消、未开加密、没有校验数据。
 * 任何路径都不写入打不开的密文。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  ask: vi.fn(),
  preview: vi.fn(),
  toasts: [] as string[],
}))
vi.mock('../../lib/toast.js', () => ({
  toast: (m: string) => { h.toasts.push(m) }, toastWithAction: (m: string) => { h.toasts.push(m) },
  toastWithUndo: vi.fn(), showConfirm: vi.fn(async () => true),
}))
vi.mock('../../stores/app.js', () => ({ saveAppData: vi.fn(), debouncedSaveAppData: vi.fn() }))
vi.mock('../../lib/search.js', () => ({ clearSearchCache: vi.fn() }))
vi.mock('../../stores/importPreview.js', () => ({
  askImportSecret: h.ask,
  askImportPreview: async (req: { secretLines?: string[]; describe: (m: string) => { signature: string } }) => {
    h.preview(req.secretLines)
    return { folderMode: 'folders', restore: [], signature: req.describe('folders').signature }
  },
}))

import { previewAndImport } from '../../composables/domain/useDataIO.js'
import { useDataStore } from '../../stores/data.js'
import { useE2EStore } from '../../stores/e2e.js'
import { encrypt, generateCanary, decryptPasswordWithKey } from '../../crypto.js'
import { deriveMasterKey } from '../../lib/masterKey.js'
import type { AppData, EncryptedPassword } from '../../types.js'

async function master(password: string) {
  const salt = Array.from(crypto.getRandomValues(new Uint8Array(32)))
  const key = await deriveMasterKey(password, salt, 1000)
  return { key, canary: { canary: await generateCanary(key), salt, it: 1000 } }
}
async function sealed(plain: string, key: CryptoKey) {
  const [salt, iv, data] = (await encrypt(plain, key)).split('.')
  return { encrypted: true as const, salt, iv, data }
}
const bm = (id: string, password: unknown) => ({
  id, title: id, url: `https://${id}.example/`, username: 'u', password, notes: '', icon: '',
  categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1,
})
const run = (data: object) => previewAndImport({ title: 'a.json', source: '备份', build: () => data as Partial<AppData> })
/** 模拟弹窗：输入 password 后点继续 */
const typing = (password: string, seen: boolean[] = []) => async (req: { verify: (p: string) => Promise<boolean> }) => {
  seen.push(await req.verify(password))
  return seen[seen.length - 1] ? 'ok' : 'cancel'
}

describe('导入带密文的备份', () => {
  let ds: ReturnType<typeof useDataStore>
  beforeEach(() => {
    h.ask.mockReset(); h.preview.mockClear(); h.toasts.length = 0
    ds = useDataStore()
  })

  const open = (id: string, key: CryptoKey) => decryptPasswordWithKey(ds.bookmarkMap[id].password as EncryptedPassword, key)

  async function unlocked() {
    const mine = await master('mine')
    localStorage.setItem('lv_e2e_canary', JSON.stringify(mine.canary))
    const e2e = useE2EStore()
    e2e.setEnabled(true); e2e.setKey(mine.key); e2e.setUnlocked(true)
    return mine
  }

  it('当前钥匙打得开：不打扰，原样导入', async () => {
    const mine = await unlocked()
    await run({ bookmarks: [bm('a', await sealed('pw', mine.key))], __e2eCanary: mine.canary })
    expect(h.ask).not.toHaveBeenCalled()
    expect(await open('a', mine.key)).toBe('pw')
  })

  it('另一个主密码：验证后改用当前钥匙；备份的校验数据不写入', async () => {
    const mine = await unlocked()
    const old = await master('old')
    h.ask.mockImplementation(typing('old'))
    await run({ bookmarks: [bm('a', await sealed('pw', old.key))], __e2eCanary: old.canary })
    expect(await open('a', mine.key)).toBe('pw')
    expect(JSON.parse(localStorage.getItem('lv_e2e_canary')!).canary).toBe(mine.canary.canary)
    expect(h.preview.mock.calls[0][0]).toEqual(['1 项加密内容会改用你现在的主密码保存'])
  })

  it('密码错：验证不通过；取消后什么都不导入', async () => {
    await unlocked()
    const old = await master('old')
    const seen: boolean[] = []
    h.ask.mockImplementation(typing('wrong', seen))
    await run({ bookmarks: [bm('a', await sealed('pw', old.key))], __e2eCanary: old.canary })
    expect(seen).toEqual([false])
    expect(ds.bookmarkMap.a).toBeUndefined()
    expect(h.preview).not.toHaveBeenCalled()
  })

  it('不导入密码：其余照常导入', async () => {
    await unlocked()
    const old = await master('old')
    h.ask.mockResolvedValue('skip')
    await run({ bookmarks: [bm('a', await sealed('pw', old.key))], __e2eCanary: old.canary })
    expect(ds.bookmarkMap.a.password).toBe('')
    expect(ds.bookmarkMap.a.username).toBe('u')
  })

  it('没有校验数据且打不开：不提问，计入无法解密', async () => {
    await unlocked()
    const old = await master('old')
    await run({ bookmarks: [bm('a', await sealed('pw', old.key))] })
    expect(h.ask).not.toHaveBeenCalled()
    expect(ds.bookmarkMap.a.password).toBe('')
    expect(h.preview.mock.calls[0][0]).toEqual(['1 项加密内容无法解密，不导入'])
  })

  it('本机未开加密：同意开启才写校验数据', async () => {
    const old = await master('old')
    h.ask.mockImplementation(typing('old'))
    await run({ bookmarks: [bm('a', await sealed('pw', old.key))], __e2eCanary: old.canary })
    expect(await open('a', old.key)).toBe('pw')
    expect(JSON.parse(localStorage.getItem('lv_e2e_canary')!).canary).toBe(old.canary.canary)
  })

  it('本机未开加密、选不导入密码：不开启', async () => {
    const old = await master('old')
    h.ask.mockResolvedValue('skip')
    await run({ bookmarks: [bm('a', await sealed('pw', old.key))], __e2eCanary: old.canary })
    expect(ds.bookmarkMap.a.password).toBe('')
    expect(localStorage.getItem('lv_e2e_canary')).toBeNull()
  })

  it('已开加密但锁着、备份是另一份：先解锁；放弃解锁就取消导入', async () => {
    const mine = await master('mine')
    const old = await master('old')
    localStorage.setItem('lv_e2e_canary', JSON.stringify(mine.canary))
    const e2e = useE2EStore()
    e2e.setEnabled(true)
    const done = run({ bookmarks: [bm('a', await sealed('pw', old.key))], __e2eCanary: old.canary })
    await vi.waitFor(() => expect(e2e.pendingUnlock.length).toBe(1))
    e2e.lock()
    await done
    expect(ds.bookmarkMap.a).toBeUndefined()
  })

  it('本机已有的条目里的密文不提问', async () => {
    await unlocked()
    const old = await master('old')
    ds.addBookmark(bm('a', '') as never)
    await run({ bookmarks: [bm('a', await sealed('pw', old.key))], __e2eCanary: old.canary })
    expect(h.ask).not.toHaveBeenCalled()
  })
})
