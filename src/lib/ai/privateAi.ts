/**
 * privateAi.ts — 在私密空间里用 AI 前征得同意：提问和相关内容会离开这台设备。
 * 每次进入私密空间问一次；返回 false 表示用户不同意，调用方不要发请求。
 */
import { isAiSettingOn } from './aiEnabled.js'
import { allowPrivateAi, inPrivateSpace, isPrivateAiBlocked, onLeavePrivateSpace } from '../privateSpace.js'
import { showConfirm } from '../toast.js'
import { useToastStore } from '../../stores/toast.js'
import { t } from '../../i18n/index.js'

let asking = false
// 询问框还开着就离开（多半是自动锁定）：当作不同意，别让人回到主页后再点「同意」
onLeavePrivateSpace(() => { if (asking) useToastStore().resolveConfirm(false) })

export async function ensurePrivateAi(): Promise<boolean> {
  if (!isPrivateAiBlocked() || !isAiSettingOn()) return true
  asking = true
  const ok = await showConfirm(t('vaultModal.aiConfirm')).finally(() => { asking = false })
  if (!ok || !inPrivateSpace()) return false
  allowPrivateAi()
  return true
}
