/**
 * useFunnelStats — 访客转化统计的触发点（上报规则见 lib/funnel.ts）
 *
 * 只看从没登录过的访客：老用户天天打开不算「来访」，登录过期重新登录也不算「打开登录框」。
 */
import { ref, watch } from 'vue'
import { useAuthStore } from '../stores/auth.js'
import { useDataStore } from '../stores/data.js'
import { useUIStore } from '../stores/ui.js'
import { getDataOwner, GUEST_OWNER } from '../lib/dataOwner.js'
import { whenDataReady } from '../lib/dataReady.js'
import { markFunnel, trackFunnel } from '../lib/funnel.js'
import { hasCustomBookmarks, type WorkspacePromptKind } from '../lib/retentionPrompts.js'

export function useFunnelStats(promptKind: () => WorkspacePromptKind | undefined): void {
  const auth = useAuthStore()
  const data = useDataStore()
  const ui = useUIStore()
  const ready = ref(false)
  const isGuest = () => !auth.isLoggedIn && getDataOwner() === GUEST_OWNER

  void whenDataReady().then(() => {
    if (isGuest()) trackFunnel('visit')
    // 打开时就已有自建书签：是以前存的，不算这次的「存下第一个书签」
    if (hasCustomBookmarks(data.bookmarks)) markFunnel('first_save')
    ready.value = true
  })

  const stopSave = watch(
    () => ready.value && ui.curSpace === 'main' && hasCustomBookmarks(data.bookmarks),
    (has) => {
      if (!has) return
      if (isGuest()) trackFunnel('first_save')
      stopSave()
    },
  )
  watch(promptKind, (kind) => {
    if ((kind === 'guestLocalSync' || kind === 'guestShareSync') && isGuest()) trackFunnel('login_prompt')
  }, { immediate: true })
  watch(() => auth.authModalOpen, (open) => { if (open && isGuest()) trackFunnel('auth_open') })
}
