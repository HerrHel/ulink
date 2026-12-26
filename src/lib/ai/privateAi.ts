/**
 * privateAi.ts — 在私密空间里用 AI 前征得同意：提问和相关内容会离开这台设备。
 * 每次进入私密空间问一次；返回 false 表示用户不同意，调用方不要发请求。
 */
import { isAiSettingOn } from './aiEnabled.js'
import { allowPrivateAi, isPrivateAiBlocked } from '../privateSpace.js'
import { showConfirm } from '../toast.js'
import { t } from '../../i18n/index.js'

export async function ensurePrivateAi(): Promise<boolean> {
  if (!isPrivateAiBlocked() || !isAiSettingOn()) return true
  if (!await showConfirm(t('vaultModal.aiConfirm'))) return false
  allowPrivateAi()
  return true
}
