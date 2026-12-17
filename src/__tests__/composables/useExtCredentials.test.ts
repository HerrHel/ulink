/**
 * useExtCredentials — 扩展 2.1「在网页上保存密码」主站侧编排
 * 锁死：前提不满足时密码直接丢弃；锁定先解锁；写入表单必带 _requireEncryption；
 * 同意必须记上云端记录，记不上就让扩展撤回授权；关闭先停扩展再记撤回。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => ({
  post: vi.fn(),
  record: vi.fn(async (_g: boolean, _v: string) => true),
  toast: vi.fn(),
  openBmModal: vi.fn(async (_id?: string) => {}),
  autoFetch: vi.fn(),
  exact: null as null | { id: string },
  form: { url: '', username: '', password: '', _requireEncryption: false },
}))

vi.mock('../../composables/extPanelChannel.js', () => ({ postToExtension: h.post }))
vi.mock('../../lib/extConsent.js', () => ({ recordSiteCredentialsConsent: h.record }))
vi.mock('../../lib/toast.js', () => ({ toast: h.toast }))
vi.mock('../../lib/dataReady.js', () => ({ whenDataReady: async () => {} }))
vi.mock('../../composables/domain/useBookmark.js', () => ({
  bmForm: h.form,
  openBmModal: h.openBmModal,
  autoFetchFromUrl: h.autoFetch,
  findDuplicateBookmarks: () => ({ exact: h.exact, suffix: null }),
}))

import {
  disableSiteCredentials,
  handleConsentResult,
  openCredentialSave,
  pickCredentialTarget,
  requestSiteCredentialsConsent,
  siteCredentialsPrereq,
} from '../../composables/useExtCredentials.js'
import { useAuthStore } from '../../stores/auth.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useExtPanelStore } from '../../stores/extPanel.js'
import { useDataStore } from '../../stores/data.js'
import type { Bookmark } from '../../types.js'

const bmForm = h.form

const bm = (id: string, url: string, extra: Partial<Bookmark> = {}) => ({ id, url, title: id, parentId: null, deletedAt: null, ...extra }) as Bookmark
const cred = { url: 'https://github.com/login', username: 'me@x.com', password: 's3cret' }

function setReady({ login = true, e2e = true, unlocked = true } = {}) {
  const auth = useAuthStore()
  auth.user = login ? ({ id: 'u1', email: 'me@x.com' } as never) : null
  const e = useE2EStore()
  e.setEnabled(e2e)
  e.setUnlocked(unlocked)
}

beforeEach(() => {
  vi.clearAllMocks()
  h.record.mockResolvedValue(true)
  h.exact = null
  Object.assign(bmForm, { url: '', username: '', password: '', _requireEncryption: false })
})

describe('前提', () => {
  it('未登录 → login；未开 E2E → e2e；都满足 → null', () => {
    setReady({ login: false })
    expect(siteCredentialsPrereq()).toBe('login')
    setReady({ e2e: false })
    expect(siteCredentialsPrereq()).toBe('e2e')
    setReady()
    expect(siteCredentialsPrereq()).toBeNull()
  })
})

describe('pickCredentialTarget：保存到哪条书签', () => {
  const list = [bm('home', 'https://github.com/'), bm('docs', 'https://docs.github.com/'), bm('sub', 'https://github.com/x', { parentId: 'home' })]
  it('网址完全一致优先', () => {
    const exact = bm('exact-id', 'https://github.com/login')
    expect(pickCredentialTarget([...list, exact], exact.url, exact.id)).toEqual({ id: exact.id })
  })
  it('网址归一化命中也不能把密码存给不同来源', () => {
    expect(pickCredentialTarget(list, 'https://www.github.com/login', 'home')).toEqual({ newUrl: 'https://www.github.com/' })
    expect(pickCredentialTarget(list, 'https://github.com:8443/login', 'home')).toEqual({ newUrl: 'https://github.com:8443/' })
    expect(pickCredentialTarget(list, 'http://github.com/login', 'home')).toEqual({ newUrl: 'http://github.com/' })
  })
  it('同主机只有一条顶层书签：用它（登录页常是 /login）', () => {
    expect(pickCredentialTarget(list, 'https://github.com/login', null)).toEqual({ id: 'home' })
  })
  it('同主机有多条或没有：新建，网址取网站首页', () => {
    const two = [...list, bm('home2', 'https://github.com/settings')]
    expect(pickCredentialTarget(two, 'https://github.com/login?x=1', null)).toEqual({ newUrl: 'https://github.com/' })
    expect(pickCredentialTarget(list, 'https://gitlab.com/users/sign_in', null)).toEqual({ newUrl: 'https://gitlab.com/' })
  })
})

describe('openCredentialSave', () => {
  it('未登录：提示并丢弃，不打开弹窗、表单不留密码', async () => {
    setReady({ login: false })
    await openCredentialSave(cred)
    expect(h.openBmModal).not.toHaveBeenCalled()
    expect(bmForm.password).toBe('')
    expect(h.toast).toHaveBeenCalledWith(expect.any(String), false)
  })

  it('未开 E2E：提示并丢弃', async () => {
    setReady({ e2e: false })
    await openCredentialSave(cred)
    expect(h.openBmModal).not.toHaveBeenCalled()
    expect(bmForm.password).toBe('')
  })

  it('已锁定：先请求解锁；用户取消则丢弃', async () => {
    setReady({ unlocked: false })
    const e2e = useE2EStore()
    const p = openCredentialSave(cred)
    await Promise.resolve()
    expect(e2e.pendingUnlock).toHaveLength(1)
    e2e.pendingUnlock.splice(0)[0](false)
    await p
    expect(h.openBmModal).not.toHaveBeenCalled()
    expect(bmForm.password).toBe('')
  })

  it('新建：网址取首页，填入账号密码并要求加密，触发标题补全', async () => {
    setReady()
    useDataStore().bookmarks = []
    await openCredentialSave(cred)
    expect(h.openBmModal).toHaveBeenCalledWith()
    expect(bmForm).toMatchObject({ url: 'https://github.com/', username: 'me@x.com', password: 's3cret', _requireEncryption: true })
    expect(h.autoFetch).toHaveBeenCalled()
  })

  it('已有同站书签：打开编辑并覆盖账号密码，不改网址', async () => {
    setReady()
    useDataStore().bookmarks = [bm('home', 'https://github.com/')]
    await openCredentialSave(cred)
    expect(h.openBmModal).toHaveBeenCalledWith('home')
    expect(bmForm).toMatchObject({ username: 'me@x.com', password: 's3cret', _requireEncryption: true })
    expect(h.autoFetch).not.toHaveBeenCalled()
  })
})

describe('同意 / 撤回', () => {
  it('同意并开启：通知扩展申请权限，等待中', () => {
    requestSiteCredentialsConsent()
    expect(h.post).toHaveBeenCalledWith({ type: 'consent-request' })
    expect(useExtPanelStore().consentPending).toBe(true)
  })

  it('浏览器已授权且云端记录成功：开启', async () => {
    setReady()
    await handleConsentResult({ type: 'consent', granted: true, version: '2.1.0', source: 'dialog' })
    expect(h.record).toHaveBeenCalledWith(true, '2.1.0')
    expect(useExtPanelStore().caps.granted).toBe(true)
    expect(h.post).not.toHaveBeenCalledWith({ type: 'consent-revoke' })
  })

  it('云端记录失败：让扩展撤回授权，不开启', async () => {
    setReady()
    h.record.mockResolvedValue(false)
    await handleConsentResult({ type: 'consent', granted: true, version: '2.1.0', source: 'dialog' })
    expect(h.post).toHaveBeenCalledWith({ type: 'consent-revoke' })
    expect(useExtPanelStore().caps.granted).toBe(false)
  })

  it('授权时已不满足前提（如刚退出登录）：不记、撤回', async () => {
    setReady({ login: false })
    await handleConsentResult({ type: 'consent', granted: true, version: '2.1.0', source: 'dialog' })
    expect(h.record).not.toHaveBeenCalled()
    expect(h.post).toHaveBeenCalledWith({ type: 'consent-revoke' })
  })

  it('用户在浏览器授权框里拒绝：不记录，提示未开启', async () => {
    setReady()
    await handleConsentResult({ type: 'consent', granted: false, version: '2.1.0', source: 'dialog' })
    expect(h.record).not.toHaveBeenCalled()
    expect(h.toast).toHaveBeenCalledWith(expect.any(String), false)
  })

  it('用户在浏览器设置里撤掉权限：记一笔撤回', async () => {
    setReady()
    useExtPanelStore().caps = { ...useExtPanelStore().caps, siteCredentials: true, granted: true, version: '2.1.0' }
    await handleConsentResult({ type: 'consent', granted: false, version: '2.1.0', source: 'browser' })
    expect(h.record).toHaveBeenCalledWith(false, '2.1.0')
    expect(useExtPanelStore().caps.granted).toBe(false)
  })

  it('关闭：先让扩展停止识别，再记撤回', async () => {
    setReady()
    useExtPanelStore().caps = { ...useExtPanelStore().caps, siteCredentials: true, granted: true, version: '2.1.0' }
    await disableSiteCredentials()
    expect(h.post).toHaveBeenCalledWith({ type: 'consent-revoke' })
    expect(h.record).toHaveBeenCalledWith(false, '2.1.0')
    expect(h.post.mock.invocationCallOrder[0]).toBeLessThan(h.record.mock.invocationCallOrder[0])
    expect(useExtPanelStore().caps.granted).toBe(false)
  })
})
