<template>
  <div class="chat-user-wrap">
    <div class="chat-user-bubble">
      <div v-if="turn.attachedCards && turn.attachedCards.length > 0" class="chat-user-attachments">
        <span
          v-for="c in turn.attachedCards"
          :key="c.id"
          class="user-attachment-pill"
          :class="`pill-${c.type}`"
        >
          <span class="pill-badge">{{ c.type === 'group' ? t('cards.note') : t('cards.bookmark') }}</span>
          <span class="pill-text">{{ displayText(c.title) }}</span>
        </span>
      </div>
      <!-- 附加的文件、图片与视频 -->
      <div v-if="turn.attachedFiles && turn.attachedFiles.length > 0" class="chat-user-attachments chat-user-files">
        <span
          v-for="f in turn.attachedFiles"
          :key="f.id"
          class="user-attachment-pill user-file-pill"
          :class="`pill-file-${f.type}`"
          :title="`${f.name} (${f.sizeFormatted})`"
        >
          <img v-if="f.type === 'image' && f.dataUrl" :src="f.dataUrl" :alt="f.name" loading="lazy" decoding="async" class="user-file-thumb" />
          <span v-else class="pill-badge file-badge" aria-hidden="true" v-html="f.type === 'image' ? I.image : (f.type === 'video' ? I.link : I.note)"></span>
          <span class="pill-text">{{ f.name }}</span>
          <span class="pill-filesize">{{ f.sizeFormatted }}</span>
        </span>
      </div>
      <div class="chat-user-text">{{ turn.content }}</div>
    </div>
    <!-- 发送前透明摘要：本次实际发给 AI 的数据构成（条数/字段/截断情况），可展开（隐私透明） -->
    <div v-if="turn.sendSummary" class="chat-send-summary">
      <button
        type="button"
        class="send-summary-toggle"
        :aria-expanded="summaryOpen"
        @click="summaryOpen = !summaryOpen"
      >
        <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        </svg>
        <span>{{ t('ai.sendSummaryTitle') }}</span>
        <span class="send-summary-arrow" :class="{ open: summaryOpen }">
          <svg viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </span>
      </button>
      <!-- 折叠体：容器先长高、内容后浮现（与左侧点带同一套动效语言） -->
      <div class="motion-collapse" :class="{ 'is-open': summaryOpen }" :aria-hidden="!summaryOpen">
        <div class="motion-collapse-inner">
          <div class="send-summary-body">
            <div v-for="(line, lIdx) in summaryLines" :key="lIdx" class="send-summary-line">{{ line }}</div>
            <div class="send-summary-note">{{ t('ai.sendSummaryNote') }}</div>
          </div>
        </div>
      </div>
    </div>
    <div class="chat-msg-actions user-actions">
      <button
        class="chat-msg-act-btn"
        :class="{ 'is-copied': copiedActionKey === `user-${turn.id}` }"
        @click="controller.copyMessage(turn.content, `user-${turn.id}`)"
        :title="copiedActionKey === `user-${turn.id}` ? t('ai.copied') : t('ai.copyContent')"
        :aria-label="copiedActionKey === `user-${turn.id}` ? t('ai.copied') : t('ai.copyContent')"
      >
        <svg v-if="copiedActionKey === `user-${turn.id}`" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="20 6 9 17 4 12" />
        </svg>
        <svg v-else viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
          <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
        </svg>
      </button>
      <button
        class="chat-msg-act-btn"
        @click="controller.revokeUserMessage(turn)"
        :title="t('ai.revokeEdit')"
        :aria-label="t('ai.revokeEdit')"
      >
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9 14 4 9l5-5" />
          <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" />
        </svg>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 对话流中的用户消息：气泡（关联卡片 / 附件胶囊 + 正文）、发送前透明摘要、复制 / 撤回微操作。
 * 发送摘要展开态是本组件内部状态：随该轮卸载一起回收，不再需要父级按 turn.id 记账（原审计 #18）。
 */
import { computed, ref } from 'vue'
import type { ChatTurn } from '../../../lib/ai/chatSessions.js'
import { formatSendSummaryLines } from '../../../lib/ai/sendSummary.js'
import type { ChatStreamController } from '../chatStreamController.js'
import { useI18n } from '../../../i18n/index.js'
import { I } from '../../../config/icons.js'
import { displayText } from '../../../utils.js'

const props = defineProps<{
  turn: ChatTurn
  copiedActionKey: string | null
  controller: ChatStreamController
}>()

const { t } = useI18n()
const summaryOpen = ref(false)
const summaryLines = computed(() => (props.turn.sendSummary ? formatSendSummaryLines(props.turn.sendSummary, t) : []))
</script>

<style scoped>
/* 用户气泡与微操作区：主站卡片式质感 */
.chat-user-wrap {
  align-self: flex-end;
  max-width: 86%;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
}

.chat-user-bubble {
  padding: 8px 12px;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: 14px 14px 3px 14px;
  font-size:var(--fs-sm);
  color: var(--text);
  line-height: 1.55;
  word-break: break-word;
  letter-spacing: -0.01em;
  box-shadow: var(--shadow-xs);
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

:global([data-theme="dark"]) .chat-user-bubble {
  background: var(--surface-hover);
  border: 1px solid var(--border);
  box-shadow: 0 1px 0 0 rgba(255, 255, 255, 0.06) inset, 0 2px 6px rgba(0, 0, 0, 0.25);
}

.chat-msg-actions {
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 0 4px;
  opacity: 0;
  transition: opacity 0.15s ease;
}

.chat-user-wrap:hover .chat-msg-actions,
.chat-user-wrap:focus-within .chat-msg-actions {
  opacity: 1;
}

@media (hover: none) {
  .chat-msg-actions {
    opacity: 0.7;
  }
}

.chat-msg-act-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  border-radius: var(--radius-xs, 4px);
  transition: all 0.15s ease;
}

.chat-msg-act-btn svg {
  display: block;
  flex-shrink: 0;
}

.chat-msg-act-btn:hover {
  color: var(--accent);
  background: var(--surface-hover);
}

.chat-msg-act-btn.is-copied {
  color: var(--green, #2e7d32);
}

.chat-msg-act-btn.is-copied:hover {
  color: var(--green, #2e7d32);
}

/* 用户气泡内关联卡片标签：主站微胶囊质感 */
.chat-user-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 6px;
  padding-bottom: 5px;
  border-bottom: 1px dashed color-mix(in srgb, var(--border) 60%, transparent);
}

.user-attachment-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1.5px 6px;
  border-radius: var(--radius-xs, 4px);
  background: var(--surface);
  border: 1px solid var(--border);
  font-size: 11px;
  color: var(--text);
  max-width: 100%;
  box-shadow: 0 1px 2px rgba(44, 40, 36, 0.02);
}

:global([data-theme="dark"]) .user-attachment-pill {
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: 0 1px 0 0 rgba(255, 255, 255, 0.05) inset;
}

.user-attachment-pill .pill-badge {
  font-size:var(--fs-2xs);
  padding: 0 3px;
  border-radius: 3px;
  background: var(--surface-hover);
  color: var(--text-muted);
}

.user-attachment-pill.pill-group .pill-badge {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}

.user-attachment-pill .pill-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 160px;
}

.user-file-thumb {
  width: 14px;
  height: 14px;
  border-radius: 2px;
  object-fit: cover;
  flex-shrink: 0;
}

.pill-filesize {
  font-size:var(--fs-2xs);
  color: var(--text-muted);
  opacity: 0.8;
  margin-left: -2px;
  flex-shrink: 0;
}

/* 发送前透明摘要：随内容流布局的隐私披露条（不遮挡正文，右对齐贴合气泡） */
.chat-send-summary {
  align-self: stretch;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  margin-top: 2px;
}

.send-summary-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  background: transparent;
  border: 1px solid transparent;
  font-size: 10px;
  color: var(--text-muted);
  cursor: pointer;
  border-radius: 9999px;
  transition: color 0.15s ease, background 0.15s ease, border-color 0.15s ease;
  line-height: 1.4;
}

.send-summary-toggle:hover {
  color: var(--accent);
  background: var(--surface-hover);
  border-color: var(--border);
}

.send-summary-arrow {
  display: inline-flex;
  align-items: center;
  transition: transform 0.16s ease;
}

.send-summary-arrow.open {
  transform: rotate(180deg);
}

.send-summary-body {
  width: 100%;
  padding: 7px 10px;
  background: var(--surface);
  border: 1px solid var(--border-light);
  border-left: 2.5px solid var(--border);
  border-radius: var(--radius-sm, 6px);
  display: flex;
  flex-direction: column;
  gap: 3px;
  text-align: left;
}

:global([data-theme="dark"]) .send-summary-body {
  background: var(--surface);
  border-color: var(--border);
  box-shadow: 0 1px 0 0 rgba(255, 255, 255, 0.04) inset;
}

.send-summary-line {
  font-size:var(--fs-2xs);
  color: var(--text-secondary);
  line-height: 1.5;
  word-break: break-word;
}

.send-summary-note {
  margin-top: 3px;
  padding-top: 4px;
  border-top: 1px dashed var(--border-light);
  font-size: 10px;
  color: var(--text-muted);
}
</style>
