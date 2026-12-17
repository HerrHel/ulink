import { beforeEach, expect, it, vi } from 'vitest'
import { requestPasswordFill } from '../../composables/useExtPasswordFill.js'
import { useAuthStore } from '../../stores/auth.js'
import { useDataStore } from '../../stores/data.js'
import { useE2EStore } from '../../stores/e2e.js'
import type { Bookmark } from '../../types.js'

const mocks = vi.hoisted(() => ({
  choose: vi.fn(),
  decrypt: vi.fn(),
  post: vi.fn(),
}))
vi.mock('../../lib/dataReady.js', () => ({ whenDataReady: async () => {} }))
vi.mock('../../lib/dataOwner.js', async (original) => ({
  ...(await original<typeof import('../../lib/dataOwner.js')>()),
  getInstanceOwner: () => 'test-owner', isWriteAllowed: () => true,
}))
vi.mock('../../crypto.js', async (original) => ({
  ...(await original<typeof import('../../crypto.js')>()),
  decryptPasswordWithKey: mocks.decrypt,
}))
vi.mock('../../lib/toast.js', () => ({ showChoice: mocks.choose, toast: vi.fn() }))
vi.mock('../../composables/extPanelChannel.js', () => ({ postToExtension: mocks.post }))

const password = { encrypted: true, iv: 'test', salt: 'test', data: 'ciphertext' } as const
function bookmark(id: string, url: string, extra: Partial<Bookmark> = {}): Bookmark {
  return { id, title: id, username: id, url, password, ...extra } as Bookmark
}
const host = 'https://example.com'
const request = () => ({ type: 'fill-request' as const, id: crypto.randomUUID(), origin: host, expiresAt: Date.now() + 90000 })

beforeEach(() => {
  vi.resetAllMocks()
  useAuthStore().user = { id: 'test-owner' } as never
  const e2e = useE2EStore()
  e2e.setEnabled(true)
  e2e.setUnlocked(true)
  e2e.setKey({ type: 'secret' } as CryptoKey)
  useDataStore().bookmarks = [
    bookmark('first', host),
    bookmark('second', host + '/login'),
    bookmark('sibling', 'https://www.example.com/'),
    bookmark('port', host + ':8443'),
    bookmark('legacy', host, { password: 'bGVnYWN5' }),
    bookmark('deleted', host, { deletedAt: 123 }),
  ]
})

it('只展示同来源且有效的密文候选，选中后只解密这一条', async () => {
  const ticket = request()
  mocks.choose.mockImplementation(async (_message, candidates: Array<{ id: string }>) => {
    expect(mocks.decrypt).not.toHaveBeenCalled()
    expect(candidates.map(c => c.id)).toEqual(['first', 'second'])
    return 'second'
  })
  mocks.decrypt.mockResolvedValue(' clear password ')
  await requestPasswordFill(ticket)
  expect(mocks.decrypt).toHaveBeenCalledTimes(1)
  expect(mocks.post).toHaveBeenCalledWith({
    type: 'fill-apply', id: ticket.id, username: 'second', password: ' clear password ',
  })
})

it('取消解锁或确认后切换账号，均不交出明文', async () => {
  const e2e = useE2EStore()
  e2e.setUnlocked(false)
  const waiting = requestPasswordFill(request())
  e2e.pendingUnlock.splice(0).forEach(resolve => resolve(false))
  await waiting
  expect(mocks.choose).not.toHaveBeenCalled()

  e2e.setUnlocked(true)
  mocks.choose.mockImplementation(async () => {
    useAuthStore().user = { id: 'other-owner' } as never
    return 'first'
  })
  await requestPasswordFill(request())
  expect(mocks.decrypt).not.toHaveBeenCalled()
  expect(mocks.post).not.toHaveBeenCalled()
})

it('解密期间锁定，丢弃解密结果', async () => {
  mocks.choose.mockResolvedValue('second')
  mocks.decrypt.mockImplementation(async () => {
    useE2EStore().lock()
    return 'clear password'
  })
  await requestPasswordFill(request())
  expect(mocks.decrypt).toHaveBeenCalledTimes(1)
  expect(mocks.post).not.toHaveBeenCalled()
})
