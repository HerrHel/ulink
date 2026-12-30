import { flushSaveAppData } from '../stores/app.js'
import { whenDataReady } from './dataReady.js'
import { hasActiveEdit, isReloadHeld } from './chunkLoadRecovery.js'

const canRefresh = () => !hasActiveEdit() && !isReloadHeld() && navigator.onLine

/** 新版本就绪后的整页刷新：等用户没在编辑、AI 没在处理、联网且数据已写盘。写盘失败时保留当前页面。 */
export async function refreshWhenSafe(reload: () => void = () => location.reload()): Promise<void> {
  await whenDataReady()
  if (canRefresh()) {
    if (!await flushSaveAppData()) return
    if (canRefresh()) return reload()
  }
  // 写盘期间又开始编辑或提问的，同样接着等
  window.setTimeout(() => { void refreshWhenSafe(reload).catch(() => {}) }, 1500)
}
