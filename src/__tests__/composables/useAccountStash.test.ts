/** 合并「归属不明」的本机数据：进了私密空间、换了号、数据读不懂时都不能并，也不能当成已处理 */
import { beforeEach, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ choose: vi.fn(), toast: vi.fn(), read: vi.fn(), ack: vi.fn(), user: { id: 'me' }, save: vi.fn(async () => true) }))
vi.mock('../../lib/toast.js', () => ({ showChoice: m.choose, toast: m.toast }))
vi.mock('../../composables/domain/useAuth.js', () => ({ useAuth: () => ({ user: m.user }) }))
vi.mock('../../stores/app.js', () => ({ saveAppData: m.save }))
vi.mock('../../composables/domain/useCloudSync.js', () => ({ useCloudSync: () => ({ syncImmediate: vi.fn() }) }))
vi.mock('../../lib/dataOwner.js', () => ({
  isSyncAllowedFor: (id: string) => id === 'me', readStash: m.read, acknowledgeStash: m.ack,
  __resetDataOwnerForTest: () => {},
  ambiguousStashes: () => [{ owner: 'old', savedAt: 1, count: 1 }],
}))

import { promptAmbiguousStashes } from '../../composables/domain/useAccountStash.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { t } from '../../i18n/index.js'

const main = { bookmarks: [{ id: 'old1', title: '旧', url: 'https://old.test', categoryId: 'uncategorized', order: 0 }], siblingGroups: [] }
const merged = () => useDataStore().bookmarks.some((b) => b.id === 'old1')

beforeEach(() => {
  vi.clearAllMocks()
  m.user = { id: 'me' }
  m.choose.mockResolvedValue('merge')
  m.read.mockResolvedValue({ main })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

it('在主页：并入并不再询问', async () => {
  await promptAmbiguousStashes()
  expect(merged()).toBe(true)
  expect(m.ack).toHaveBeenCalledWith('old')
  expect(m.save).toHaveBeenCalled()
})

it('已在私密空间：不弹询问', async () => {
  useUIStore().curSpace = 'vault'
  await promptAmbiguousStashes()
  expect(m.choose).not.toHaveBeenCalled()
})

it.each([
  ['询问时进了私密空间', () => m.choose.mockImplementation(async () => { useUIStore().curSpace = 'vault'; return 'merge' })],
  ['读取时进了私密空间', () => m.read.mockImplementation(async () => { useUIStore().curSpace = 'vault'; return { main } })],
  ['读取时换了号', () => m.read.mockImplementation(async () => { m.user = { id: 'other' }; return { main } })],
])('%s：不合并，下次再问', async (_n, arrange) => {
  arrange()
  await promptAmbiguousStashes()
  expect(merged()).toBe(false)
  expect(m.ack).not.toHaveBeenCalled()
  expect(m.save).not.toHaveBeenCalled()
})

it.each([
  ['校验不过', () => m.read.mockResolvedValue({ main: { bookmarks: [{ id: 5 }], siblingGroups: [] } })],
  ['读取出错', () => m.read.mockRejectedValue(new Error('idb'))],
])('%s：提示没合并，不标记为已处理', async (_n, arrange) => {
  arrange()
  await promptAmbiguousStashes()
  expect(m.ack).not.toHaveBeenCalled()
  expect(m.toast).toHaveBeenCalledWith(t('sync.stashMergeFailed'), false)
})
