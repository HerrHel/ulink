import { decryptPasswordWithKey, isThreePartCipher } from '../crypto.js'
import { whenDataReady } from '../lib/dataReady.js'
import { isWriteAllowed, getInstanceOwner } from '../lib/dataOwner.js'
import { credentialOrigin, type ExtInboundMessage } from '../lib/extPanel.js'
import { showChoice, toast } from '../lib/toast.js'
import { t } from '../i18n/index.js'
import { useAuthStore } from '../stores/auth.js'
import { useDataStore } from '../stores/data.js'
import { useE2EStore } from '../stores/e2e.js'
import { useUIStore } from '../stores/ui.js'
import { postToExtension } from './extPanelChannel.js'

type FillRequest = Extract<ExtInboundMessage, { type: 'fill-request' }>
const CHOICE_LIMIT = 50
let latestRequest = ''

export async function requestPasswordFill(request: FillRequest): Promise<void> {
  latestRequest = request.id
  const auth = useAuthStore()
  const e2e = useE2EStore()
  const ui = useUIStore()
  const account = auth.user?.id
  const active = () => latestRequest === request.id && Date.now() < request.expiresAt &&
    !!account && auth.user?.id === account && e2e.isE2EEnabled && ui.curSpace === 'main' && !ui.shareMode
  if (!active()) {
    toast(t('extPanel.fillUnavailable'), false)
    return
  }
  if (!e2e.isUnlocked && !(await new Promise<boolean>(resolve => e2e.pendingUnlock.push(resolve)))) return
  await whenDataReady()
  const key = e2e.cryptoKey
  const ownsCredentials = () => isWriteAllowed() && getInstanceOwner() === account
  if (!active() || !ownsCredentials() || !e2e.isUnlocked || !key) return

  const ds = useDataStore()
  const matches = ds.bookmarks.filter(item =>
    !item.deletedAt && credentialOrigin(item.url) === request.origin &&
    (typeof item.password === 'object' ? item.password.encrypted === true : isThreePartCipher(item.password)),
  )
  if (!matches.length || matches.length > CHOICE_LIMIT) {
    toast(t(matches.length ? 'extPanel.fillTooMany' : 'extPanel.fillNoMatch'), false)
    return
  }
  // UI 先展示准确目标和账号，选中后才解密。候选和密文留在主站。
  const candidates = matches.map(item => ({
    id: item.id,
    url: item.url,
    username: item.username,
    stored: typeof item.password === 'object' ? { ...item.password } : item.password,
    label: item.username || t('extPanel.fillPasswordOnly'),
    description: item.title,
  }))
  const selected = await showChoice(t('extPanel.fillChoose', { origin: request.origin }), candidates.map(
    ({ id, label, description }) => ({ id, label: label.slice(0, 180), description: description.slice(0, 180) }),
  ), t('common.cancel'))
  const candidate = candidates.find(item => item.id === selected)
  if (!candidate) return
  const stillCurrent = () => {
    if (!active() || !ownsCredentials() || !e2e.isUnlocked || e2e.cryptoKey !== key) return false
    const current = ds.bookmarks.find(item => item.id === candidate.id && !item.deletedAt)
    return current?.url === candidate.url && current.username === candidate.username &&
      JSON.stringify(current.password) === JSON.stringify(candidate.stored)
  }
  if (!stillCurrent()) {
    toast(t('extPanel.fillFailed'), false)
    return
  }
  const password = await decryptPasswordWithKey(candidate.stored, key as CryptoKey)
  if (!stillCurrent() || !password || password.length > 4096 || candidate.username.length > 1024 ||
      /[\r\n]/.test(password) || /[\r\n]/.test(candidate.username)) {
    toast(t('extPanel.fillFailed'), false)
    return
  }
  postToExtension({ type: 'fill-apply', id: request.id, username: candidate.username, password })
}

export function notifyPasswordFillResult(ok: boolean): void {
  toast(t(ok ? 'extPanel.fillDone' : 'extPanel.fillFailed'), ok)
}
