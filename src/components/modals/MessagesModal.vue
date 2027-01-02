<template>
  <!-- 信箱：一行一封，点开是一张信纸；只看不回，要说话点「给我们写信」 -->
  <div class="modal-mask open" role="dialog" aria-modal="true" :aria-label="t('messages.title')" @mousedown="onMaskMouseDown" @click="onMaskClick">
    <div class="modal modal-sm" data-testid="lv-messages">
      <div class="modal-head">
        <button v-if="current" ref="backRef" type="button" class="modal-close msg-back" data-testid="lv-messages-back" :title="t('messages.back')" :aria-label="t('messages.back')" @click="backToList" v-html="I.back"></button>
        <h2>{{ current ? kind(current) : t('messages.title') }}</h2>
        <button type="button" class="modal-close" :title="t('common.close')" :aria-label="t('common.close')" @click="close" v-html="I.close"></button>
      </div>

      <div v-if="current" :key="current.key" class="modal-body msg-body">
        <article class="msg-paper" :data-kind="current.reply ? 'reply' : 'update'">
          <template v-if="current.reply">
            <div class="msg-yours">
              <p class="msg-yours-head">{{ t('messages.yours', { date: day(Date.parse(current.reply.sent_at)) }) }}</p>
              <p class="msg-yours-text" :class="{ 'msg-yours-text--short': isLong && !expanded }">{{ current.reply.message }}</p>
              <button v-if="isLong" type="button" class="msg-more" :aria-expanded="expanded" @click="expanded = !expanded">{{ expanded ? t('messages.less') : t('messages.more') }}</button>
            </div>
            <p class="msg-letter">{{ current.reply.reply }}</p>
            <p class="msg-sign">{{ t('common.appName') }}<br>{{ current.date }}</p>
          </template>
          <template v-else-if="current.update">
            <p class="msg-date">{{ current.date }}</p>
            <h3 class="msg-title">{{ current.title }}</h3>
            <ul class="msg-points">
              <li v-for="item in current.update.items" :key="item.en">{{ item[lang] }}</li>
            </ul>
          </template>
        </article>
      </div>

      <div v-else class="modal-body msg-body msg-body--list">
        <p v-if="messages.failed" class="msg-failed" role="status">{{ t('messages.failed') }}</p>
        <ul class="msg-list">
          <li v-for="m in list" :key="m.key">
            <button type="button" class="msg-row" :class="{ 'msg-row--new': m.unread }" :data-kind="m.reply ? 'reply' : 'update'" :data-key="m.key" @click="openLetter(m.key)">
              <span class="msg-icon" aria-hidden="true" v-html="m.reply ? I.mail : I.sparkles"></span>
              <span class="msg-main">
                <span class="msg-line">
                  <span class="msg-name">{{ m.title }}</span>
                  <span v-if="m.unread" class="msg-dot" role="img" :aria-label="t('messages.unread')"></span>
                  <span class="msg-date">{{ m.date }}</span>
                </span>
                <span class="msg-brief">{{ m.brief }}</span>
              </span>
            </button>
          </li>
        </ul>
      </div>

      <div class="modal-foot">
        <button type="button" class="btn btn-secondary" data-testid="lv-messages-write" @click="writeFeedback">{{ current?.reply ? t('messages.writeAgain') : t('messages.write') }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'
import { pushNavState } from '../../composables/interaction/navState.js'
import { useUIStore } from '../../stores/ui.js'
import { useAuthStore } from '../../stores/auth.js'
import { useMessagesStore, type FeedbackReply } from '../../stores/messages.js'
import { UPDATES, type UpdateNote } from '../../config/updates.js'
import { I } from '../../config/icons.js'
import { t, useI18n } from '../../i18n/index.js'

interface Row { key: string; at: number; date: string; title: string; brief: string; unread: boolean; reply?: FeedbackReply; update?: UpdateNote }

const ui = useUIStore()
const messages = useMessagesStore()
const { locale } = useI18n()
const lang = computed(() => (locale.value.startsWith('zh') ? 'zh' : 'en'))
/** 这次打开期间到过未读的信：看过之后仍留在最前，返回列表时不会换位置 */
const pinned = ref(new Set<string>())
const expanded = ref(false)
const backRef = ref<HTMLButtonElement | null>(null)

/** 半年内的不写年份 */
const day = (at: number) => new Date(at).toLocaleDateString(locale.value, {
  ...(Math.abs(Date.now() - at) > 180 * 86_400_000 && { year: 'numeric' }), month: 'long', day: 'numeric',
})
const kind = (m: Row) => (m.reply ? t('messages.reply') : t('messages.update'))

/** 没看过的回信排最前，免得被更新压在下面 */
const list = computed<Row[]>(() => [
  ...messages.replies.map((r) => ({ key: r.id, at: Date.parse(r.replied_at), title: t('messages.reply'), brief: r.reply, unread: r.unread, reply: r })),
  // 日期按本地零点算，避免时区把日子差一天
  ...UPDATES.map((u) => ({ key: u.id, at: new Date(`${u.date}T00:00:00`).getTime(), title: u.title[lang.value], brief: u.items[0][lang.value], unread: false, update: u })),
].sort((a, b) => Number(pinned.value.has(b.key)) - Number(pinned.value.has(a.key)) || b.at - a.at).map((m) => ({ ...m, date: day(m.at) })))

/** 正在看的那封；退出登录后回信清空，自动回到列表 */
const current = computed(() => list.value.find((m) => m.key === ui.overlays.messages))
const isLong = computed(() => {
  const text = current.value?.reply?.message ?? ''
  return text.length > 90 || text.split('\n').length > 3
})

function close() { ui.overlays.messages = false }
const { onMaskMouseDown, onMaskClick } = useMaskClose(close)

/** 先记一条返回记录，按返回键回到列表而不是直接关掉信箱 */
function openLetter(key: string) {
  pushNavState()
  ui.overlays.messages = key
}
function backToList() { ui.overlays.messages = true }

/** 换成反馈表单：沿用打开本窗口时的那条返回记录，按返回键直接回到主界面 */
function writeFeedback() {
  close()
  ui.overlays.feedback = true
}

watch(() => messages.replies.filter((r) => r.unread).map((r) => r.id), (ids) => {
  if (ids.some((id) => !pinned.value.has(id))) pinned.value = new Set([...pinned.value, ...ids])
}, { immediate: true })

// 点开才算看过；期间刷新回来又变成未读（如回信刚被修改）会再标一次
watch(() => (current.value?.unread ? current.value.key : ''), (id) => { if (id) void messages.markRead(id) }, { immediate: true })

// 换页后焦点跟过去：打开信落在返回按钮，返回后落在刚才那一行
watch(() => current.value?.key, async (key, old) => {
  expanded.value = false
  await nextTick()
  if (key) backRef.value?.focus({ preventScroll: true })
  else if (old) document.querySelector<HTMLElement>(`.msg-row[data-key="${old}"]`)?.focus()
})

// 只有一封未读时直接展开它，省一次点击。只看打开前就知道的，不等网络，免得看着列表突然跳走
const unread = messages.replies.filter((r) => r.unread)
if (ui.overlays.messages === true && unread.length === 1) openLetter(unread[0].id)

onMounted(() => {
  messages.seeUpdates()
  void messages.refresh(useAuthStore().user?.id, true)
})
</script>

<style scoped>
.modal-sm { max-width: 440px; }
/* 列表与信纸同高，来回切换时窗口不跳 */
.msg-body { display: flex; flex-direction: column; min-height: min(340px, 50dvh); }
.msg-body--list { padding: 8px; }
.msg-back { margin: 0 -6px; }

.msg-list { margin: 0; padding: 0; list-style: none; }
.msg-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  width: 100%;
  padding: 12px;
  border: 0;
  border-radius: var(--radius-md);
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color .15s ease;
}
@media (hover: hover) { .msg-row:hover { background: var(--surface-hover); } }
.msg-row:active { background: var(--surface-active); }
.msg-row:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.msg-icon {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  background: var(--surface-active);
  color: var(--text-muted);
}
.msg-icon :deep(svg) { width: 17px; height: 17px; }
.msg-row--new .msg-icon { background: var(--accent-light); color: var(--accent); }
.msg-main { flex: 1; min-width: 0; }
.msg-line { display: flex; align-items: center; gap: 8px; }
.msg-name { overflow: hidden; font-size: var(--fs-base); line-height: 1.5; text-overflow: ellipsis; white-space: nowrap; }
.msg-row--new .msg-name { font-weight: 600; }
.msg-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--accent); }
.msg-date { margin: 0; font-size: var(--fs-xs); color: var(--text-muted); white-space: nowrap; }
.msg-line .msg-date { margin-left: auto; }
.msg-brief {
  display: block;
  overflow: hidden;
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--text-muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.msg-failed { margin: 8px 12px; font-size: var(--fs-xs); color: var(--text-muted); }

.msg-paper {
  display: flex;
  flex: 1 0 auto;
  flex-direction: column;
  padding: 24px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-base);
  background: var(--bg-card);
  overflow-wrap: anywhere;
  animation: msg-open .26s var(--ease-out);
}
@keyframes msg-open { from { opacity: 0; transform: translateY(10px); } }
@media (prefers-reduced-motion: reduce) { .msg-paper { animation: none; } }
.msg-yours {
  margin-bottom: 18px;
  padding-bottom: 16px;
  border-bottom: 1px dashed var(--border-hover);
  font-size: var(--fs-sm);
  line-height: 1.7;
  color: var(--text-muted);
}
.msg-yours p { margin: 0; }
.msg-yours-head { font-size: var(--fs-xs); }
.msg-yours-text { white-space: pre-wrap; }
.msg-yours-text--short { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 3; }
.msg-more { padding: 4px 0 0; border: 0; background: none; color: var(--accent); font: inherit; font-size: var(--fs-xs); cursor: pointer; }
.msg-letter { margin: 0; font-family: var(--font-display); font-size: var(--fs-md); line-height: 2; white-space: pre-wrap; }
.msg-sign { margin: auto 0 0; padding-top: 24px; font-size: var(--fs-xs); line-height: 1.8; color: var(--text-muted); text-align: right; }
.msg-title { margin: 4px 0 14px; font-family: var(--font-display); font-size: var(--fs-lg); font-weight: 700; line-height: 1.5; }
.msg-points { margin: 0; padding: 0; font-size: var(--fs-base); line-height: 1.7; color: var(--text-secondary); list-style: none; }
.msg-points li { padding: 11px 0; border-top: 1px solid var(--border-light); }
.msg-points li:last-child { padding-bottom: 0; }
</style>
