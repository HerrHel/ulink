<template>
  <!-- 消息与反馈：反馈回信和版本更新按时间排在一起；只看不回，要说话点「写反馈」 -->
  <div class="modal-mask open" role="dialog" aria-modal="true" :aria-label="t('messages.title')" @mousedown="onMaskMouseDown" @click="onMaskClick">
    <div class="modal modal-sm" data-testid="lv-messages">
      <div class="modal-head">
        <h2>{{ t('messages.title') }}</h2>
        <button type="button" class="modal-close" :title="t('common.close')" :aria-label="t('common.close')" @click="close" v-html="I.close"></button>
      </div>
      <div class="modal-body msg-list">
        <p v-if="messages.failed" class="msg-failed" role="status">{{ t('messages.failed') }}</p>
        <article v-for="m in list" :key="m.key" class="msg-item" :data-kind="m.reply ? 'reply' : 'update'">
          <p class="msg-meta">
            <span v-if="m.unread" class="msg-dot" role="img" :aria-label="t('messages.unread')"></span>
            {{ m.reply ? t('messages.reply') : t('messages.update') }}<span class="msg-date">{{ m.date }}</span>
          </p>
          <template v-if="m.reply">
            <p class="msg-text">{{ m.reply.reply }}</p>
            <p class="msg-quote" :title="m.reply.message">{{ t('messages.yours') }}{{ m.reply.message }}</p>
          </template>
          <template v-else-if="m.update">
            <h3 class="msg-title">{{ m.update.title[lang] }}</h3>
            <ul class="msg-points">
              <li v-for="item in m.update.items" :key="item.en">{{ item[lang] }}</li>
            </ul>
          </template>
        </article>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn btn-primary" data-testid="lv-messages-write" @click="writeFeedback">{{ t('messages.write') }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'
import { useUIStore } from '../../stores/ui.js'
import { useAuthStore } from '../../stores/auth.js'
import { useMessagesStore, type FeedbackReply } from '../../stores/messages.js'
import { UPDATES, type UpdateNote } from '../../config/updates.js'
import { I } from '../../config/icons.js'
import { t, useI18n } from '../../i18n/index.js'

interface Row { key: string; at: number; date: string; unread: boolean; reply?: FeedbackReply; update?: UpdateNote }

const ui = useUIStore()
const messages = useMessagesStore()
const { locale } = useI18n()
const lang = computed(() => (locale.value.startsWith('zh') ? 'zh' : 'en'))
/** 打开时未读的那几封：标为已读后，圆点在这次打开期间仍留着，好认出哪封是新的 */
const fresh = ref(new Set<string>())

const day = (at: number) => new Date(at).toLocaleDateString(locale.value, { year: 'numeric', month: 'long', day: 'numeric' })

/** 没看过的回信排最前，免得被更新压在下面 */
const list = computed<Row[]>(() => [
  ...messages.replies.map((r) => ({ key: r.id, at: Date.parse(r.replied_at), unread: r.unread || fresh.value.has(r.id), reply: r })),
  // 日期按本地零点算，避免时区把日子差一天
  ...UPDATES.map((u) => ({ key: u.id, at: new Date(`${u.date}T00:00:00`).getTime(), unread: false, update: u })),
].sort((a, b) => Number(b.unread) - Number(a.unread) || b.at - a.at).map((m) => ({ ...m, date: day(m.at) })))

function close() { ui.overlays.messages = false }
const { onMaskMouseDown, onMaskClick } = useMaskClose(close)

/** 换成反馈表单：沿用打开本窗口时的那条返回记录，按返回键直接回到主界面 */
function writeFeedback() {
  close()
  ui.overlays.feedback = true
}

onMounted(async () => {
  await messages.refresh(useAuthStore().user?.id, true)
  if (!ui.overlays.messages) return
  fresh.value = new Set(messages.replies.filter((r) => r.unread).map((r) => r.id))
  await messages.markRead()
})
</script>

<style scoped>
.msg-item { padding: 16px 0; }
.msg-item:first-of-type { padding-top: 0; }
.msg-item:last-of-type { padding-bottom: 4px; }
.msg-item + .msg-item { border-top: 1px solid var(--border-light); }
.msg-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 6px;
  font-size: var(--fs-xs);
  color: var(--text-muted);
}
.msg-date { margin-left: auto; font-variant-numeric: tabular-nums; }
.msg-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
}
.msg-title { margin: 0 0 6px; font-size: var(--fs-base); font-weight: 600; }
.msg-text {
  margin: 0;
  font-size: var(--fs-sm);
  line-height: 1.7;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.msg-quote {
  margin: 8px 0 0;
  overflow: hidden;
  font-size: var(--fs-xs);
  color: var(--text-muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.msg-points {
  margin: 0;
  padding-left: 1.2em;
  font-size: var(--fs-sm);
  line-height: 1.8;
  color: var(--text-secondary);
  list-style: disc;
}
.msg-failed { margin: 0 0 14px; font-size: var(--fs-xs); color: var(--text-muted); }
</style>
