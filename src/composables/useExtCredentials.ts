/**
 * useExtCredentials — 扩展 2.1「在网页上保存密码」的主站侧编排（侧边栏模式）
 *
 * 分工（docs/EXTENSION_ROADMAP.md「2.1」）：
 * - 扩展：识别网页登录、弹小提示框（只显示域名与用户名）、用户点「保存」后把这条登录发进侧边栏；
 *   不存密码、不碰加密与存储。
 * - 主站（本文件）：单独同意（显示条款、记云端同意记录）、开关；收到登录后用书签弹窗端到端加密保存。
 *
 * 硬约束：
 * - 必须已登录且已开启端到端加密才能开启 / 保存；E2E 锁定时先解锁，用户取消就丢弃这条密码。
 * - 写入表单的密码带 _requireEncryption：saveBm 在 E2E 未启用时拒存，绝不走 base64 旧版兼容分支。
 * - 同意弹窗里的「同意并开启」必须在点击处理里同步调用 requestSiteCredentialsConsent：
 *   外壳要借这次点击申请浏览器权限（P0b 实测：点击后立即发可以，延迟或无点击会被浏览器拒绝）。
 */
import { useExtPanelStore } from '../stores/extPanel.js'
import { useAuthStore } from '../stores/auth.js'
import { useE2EStore } from '../stores/e2e.js'
import { useDataStore } from '../stores/data.js'
import { postToExtension } from './extPanelChannel.js'
import { findDuplicateBookmarks, openBmModal, bmForm, autoFetchFromUrl } from './domain/useBookmark.js'
import { whenDataReady } from '../lib/dataReady.js'
import { recordSiteCredentialsConsent } from '../lib/extConsent.js'
import { toast } from '../lib/toast.js'
import { t } from '../i18n/index.js'
import { credentialOrigin, type ExtCredential, type ExtInboundMessage } from '../lib/extPanel.js'
import type { Bookmark } from '../types.js'

/** 开启前提：已登录且已开启端到端加密（是否解锁不影响开启，保存时再解锁） */
export function siteCredentialsPrereq(): 'login' | 'e2e' | null {
  if (!useAuthStore().isLoggedIn) return 'login'
  if (!useE2EStore().isE2EEnabled) return 'e2e'
  return null
}

let _pendingTimer: ReturnType<typeof setTimeout> | null = null

/** 用户在同意弹窗里点了「同意并开启」：必须在点击处理里同步调用 */
export function requestSiteCredentialsConsent(): void {
  const store = useExtPanelStore()
  store.consentPending = true
  postToExtension({ type: 'consent-request' })
  // 扩展没回音（旧版扩展、外壳已关）时别让按钮一直转圈
  if (_pendingTimer) clearTimeout(_pendingTimer)
  _pendingTimer = setTimeout(() => { store.consentPending = false }, 60000)
}

/** 用户关闭功能：先让扩展停止识别，再记一笔撤回 */
export async function disableSiteCredentials(): Promise<void> {
  const store = useExtPanelStore()
  postToExtension({ type: 'consent-revoke' })
  store.caps = { ...store.caps, granted: false }
  const ok = await recordSiteCredentialsConsent(false, store.caps.version)
  toast(ok ? t('extPanel.credTurnedOff') : t('extPanel.credTurnedOffNoRecord'), ok)
}

/** 扩展回报授权结果 */
export async function handleConsentResult(msg: Extract<ExtInboundMessage, { type: 'consent' }>): Promise<void> {
  const store = useExtPanelStore()
  store.consentPending = false
  if (_pendingTimer) { clearTimeout(_pendingTimer); _pendingTimer = null }

  if (msg.granted) {
    // 浏览器授权已给：云端同意记录必须记上，记不上就撤回授权，不在「无记录」状态下识别登录
    const ok = siteCredentialsPrereq() === null && await recordSiteCredentialsConsent(true, msg.version)
    if (ok) {
      store.caps = { ...store.caps, granted: true, version: msg.version || store.caps.version }
      toast(t('extPanel.credTurnedOn'))
    } else {
      postToExtension({ type: 'consent-revoke' })
      store.caps = { ...store.caps, granted: false }
      toast(t('extPanel.credRecordFailed'), false)
    }
    return
  }

  store.caps = { ...store.caps, granted: false }
  if (msg.source === 'browser') {
    // 用户在浏览器扩展设置里撤掉了权限：视同撤回，记一笔
    if (useAuthStore().isLoggedIn) await recordSiteCredentialsConsent(false, msg.version)
  } else {
    toast(t('extPanel.credDeclined'), false)
  }
}

/**
 * 选保存到哪条书签：网址完全一致的优先；否则同一 origin 下只有一条顶层书签就用它（登录页网址
 * 常是 /login，与收藏的首页不同）；都没有就新建一条，网址取网站首页。
 */
export function pickCredentialTarget(bookmarks: readonly Bookmark[], url: string, exactId: string | null): { id: string } | { newUrl: string } {
  const origin = credentialOrigin(url)
  const sameOrigin = bookmarks.filter((b) => !b.deletedAt && origin && credentialOrigin(b.url) === origin)
  if (exactId && sameOrigin.some((b) => b.id === exactId)) return { id: exactId }
  const topLevel = sameOrigin.filter((b) => !b.parentId)
  if (topLevel.length === 1) return { id: topLevel[0].id }
  return { newUrl: new URL(url).origin + '/' }
}

/** 扩展发来一条网站登录（用户已在网页提示框里点了「保存」） */
export async function openCredentialSave(cred: ExtCredential): Promise<void> {
  const auth = useAuthStore()
  const account = auth.user?.id
  const need = siteCredentialsPrereq()
  if (need) {
    // 不满足前提：密码直接丢弃，不进表单、不落任何存储
    toast(need === 'login' ? t('extPanel.credNeedLogin') : t('extPanel.credNeedE2E'), false)
    return
  }
  const e2e = useE2EStore()
  if (!e2e.isUnlocked) {
    const unlocked = await new Promise<boolean>((resolve) => { e2e.pendingUnlock.push(resolve) })
    if (!unlocked) {
      toast(t('extPanel.credCancelled'), false)
      return
    }
  }
  await whenDataReady()
  if (auth.user?.id !== account || !e2e.isE2EEnabled || !e2e.isUnlocked) return
  const ds = useDataStore()
  const exact = findDuplicateBookmarks(cred.url).exact
  const target = pickCredentialTarget(ds.bookmarks, cred.url, exact ? exact.id : null)
  if ('id' in target) {
    await openBmModal(target.id)
  } else {
    await openBmModal()
  }
  if (auth.user?.id !== account || !e2e.isE2EEnabled || !e2e.isUnlocked) return
  if (!('id' in target)) bmForm.url = target.newUrl
  bmForm.username = cred.username
  bmForm.password = cred.password
  bmForm._requireEncryption = true
  // 新建时照常让 AI / 网页元数据补标题与分类（只读网址，不会带上账号密码）
  if (!('id' in target)) autoFetchFromUrl()
}
