/**
 * messages.ts — 信箱：管理员对反馈的站内回信 + 版本更新的未读提示
 *
 * 单向信箱：用户只能看，不能在这里回复。回信只在内存里，不落盘——换账号、退出登录即清空，
 * 也就不用进账号分仓。取不到（离线、接口未上线）时静默，不打扰用户。
 */
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { dbRpc } from '../lib/dbApi.js'
import { isSyncAllowedFor } from '../lib/dataOwner.js'
import { useAuthStore } from './auth.js'
import { safeGetItem, safeSetItem } from '../lib/storageSafe.js'

export interface FeedbackReply {
  id: string
  message: string
  sent_at: string
  reply: string
  replied_at: string
  unread: boolean
}

/** 值得亮圆点的那次更新（config/updates.ts 里的 id）；平时留空，小更新不提醒 */
export const HIGHLIGHT_UPDATE: string = ''
const SEEN_UPDATE_KEY = 'lv_update_seen'
/** 切回窗口时最多隔这么久查一次 */
const REFRESH_MS = 10 * 60_000

export const useMessagesStore = defineStore('messages', () => {
  const owner = ref('')
  const replies = ref<FeedbackReply[]>([])
  const seenUpdate = ref(safeGetItem(SEEN_UPDATE_KEY) ?? '')
  const failed = ref(false)
  let triedAt = 0

  const hasUnread = computed(() => replies.value.some((r) => r.unread)
    || (!!owner.value && !!HIGHLIGHT_UPDATE && seenUpdate.value !== HIGHLIGHT_UPDATE))

  function reset(uid: string) {
    owner.value = uid
    replies.value = []
    failed.value = false
    triedAt = 0
  }
  // 退出登录当场清空，不等下一次查询
  const auth = useAuthStore()
  watch(() => auth.user?.id, (id) => { if (!id) reset('') }, { flush: 'sync' })

  async function refresh(uid: string | undefined, force = false): Promise<void> {
    if ((uid ?? '') !== owner.value) reset(uid ?? '')
    if (!uid || !isSyncAllowedFor(uid)) return
    if (!force && Date.now() - triedAt < REFRESH_MS) return
    triedAt = Date.now()
    let list: FeedbackReply[] | null = null
    try {
      const { data, error } = await dbRpc<FeedbackReply[]>('my_feedback_replies')
      if (!error && Array.isArray(data)) list = data
    } catch { /* 按取不到处理 */ }
    // 期间换了账号，结果作废
    if (owner.value !== uid) return
    failed.value = !list
    if (list) replies.value = list
  }

  /** 打开信箱即算看过版本更新 */
  function seeUpdates(): void {
    if (HIGHLIGHT_UPDATE && seenUpdate.value !== HIGHLIGHT_UPDATE) {
      seenUpdate.value = HIGHLIGHT_UPDATE
      safeSetItem(SEEN_UPDATE_KEY, HIGHLIGHT_UPDATE)
    }
  }

  /** 点开某封回信后调用。带上看到的回信时间，期间回信被改过的仍算未读 */
  async function markRead(id: string): Promise<void> {
    const at = replies.value.find((r) => r.id === id && r.unread)?.replied_at
    if (!at) return
    const uid = owner.value
    try {
      const { error } = await dbRpc('mark_my_replies_read', { p_ids: [id], p_until: at })
      if (error || owner.value !== uid) return
      replies.value = replies.value.map((r) => (r.id === id && r.replied_at === at ? { ...r, unread: false } : r))
    } catch { /* 下次打开再标 */ }
  }

  return { owner, replies, failed, hasUnread, refresh, markRead, seeUpdates }
})
