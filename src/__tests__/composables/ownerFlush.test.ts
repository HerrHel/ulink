import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import * as app from '../../stores/app.js'
import { useAuthStore } from '../../stores/auth.js'
import { useCloudSync, __resetInitialSync } from '../../composables/domain/useCloudSync.js'
import * as owner from '../../lib/dataOwner.js'
import { useSyncStore } from '../../stores/sync.js'

beforeEach(() => {
  setActivePinia(createPinia())
  __resetInitialSync()
  owner.__resetDataOwnerForTest()
  localStorage.setItem(owner.K_DATA_OWNER, 'A')
  Object.assign(useAuthStore(), { user: { id: 'B' } })
})
afterEach(() => {
  vi.restoreAllMocks()
  localStorage.removeItem(owner.K_DATA_OWNER)
  owner.__resetDataOwnerForTest()
})
it.each(['false', 'reject'])('换仓前保存失败 %s 暂停，下一次可以重试', async mode => {
  const flush = vi.spyOn(app, 'flushSaveAppData')
  if (mode === 'false') flush.mockResolvedValueOnce(false)
  else flush.mockRejectedValueOnce(new Error('quota'))
  flush.mockResolvedValue(true)
  const switchTo = vi.spyOn(owner, 'ensureOwnerFor').mockResolvedValue('switched')
  const reload = vi.spyOn(owner, 'requestReload').mockImplementation(() => {})
  const sync = useCloudSync()
  await sync.initialSync()
  expect(switchTo).not.toHaveBeenCalled()
  expect(reload).not.toHaveBeenCalled()
  expect(owner.getDataOwner()).toBe('A')
  expect(useSyncStore().ownerBlocked).toBe(true)
  await sync.initialSync()
  expect(switchTo).toHaveBeenCalledWith('B')
  expect(reload).toHaveBeenCalledTimes(1)
})
it('等待落盘期间更换登录账号，旧任务不换仓', async () => {
  vi.spyOn(app, 'flushSaveAppData').mockImplementation(async () => {
    Object.assign(useAuthStore(), { user: { id: 'C' } })
    return true
  })
  const switchTo = vi.spyOn(owner, 'ensureOwnerFor').mockResolvedValue('same')
  expect(await useCloudSync().ensureLocalOwner()).toBe(false)
  expect(switchTo).not.toHaveBeenCalled()
})
