<template>
  <div class="chat-reply-footer">
    <div class="chat-writeback-toolbar">
      <!-- 若当轮包含关联笔记，展示追加到原笔记与替换原笔记 -->
      <template v-if="controller.getAttachedNotes(turn).length > 0 && turn.content">
        <button
          v-for="note in controller.getAttachedNotes(turn)"
          :key="'append-' + note.id"
          class="writeback-btn writeback-append"
          :title="t('ai.writebackAppend') + ': ' + displayText(note.title)"
          @click="controller.handleAppendToNote(note.id, turn.content)"
        >
          <span class="writeback-btn-icon" aria-hidden="true" v-html="I.import"></span>
          <span>{{ t('ai.writebackAppend') }}</span>
        </button>
        <button
          v-for="note in controller.getAttachedNotes(turn)"
          :key="'replace-' + note.id"
          class="writeback-btn writeback-replace"
          :title="t('ai.writebackReplace') + ': ' + displayText(note.title)"
          @click="controller.handleReplaceNote(note.id, turn.content)"
        >
          <span class="writeback-btn-icon" aria-hidden="true" v-html="I.refresh"></span>
          <span>{{ t('ai.writebackReplace') }}</span>
        </button>
      </template>

      <!-- 始终提供存为新笔记（当有正文时） -->
      <button
        v-if="turn.content"
        class="writeback-btn writeback-new"
        :title="t('ai.writebackNew')"
        @click="controller.handleSaveAsNewNote(turn.content)"
      >
        <span class="writeback-btn-icon" aria-hidden="true" v-html="I.note"></span>
        <span>{{ t('ai.writebackNew') }}</span>
      </button>

      <!-- 当轮有关联卡片或笔记时，提供在主网格高亮定位 -->
      <button
        v-for="card in controller.getTurnAttachedCards(turn)"
        :key="'locate-' + card.id"
        class="writeback-btn writeback-locate"
        :title="t('ai.locateInVault') + ': ' + displayText(card.title)"
        @click="controller.handleLocateCard(card.id, card.type === 'group' ? 'group' : 'bookmark')"
      >
        <span class="writeback-btn-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="10" />
            <circle cx="12" cy="12" r="3" />
            <line x1="12" y1="2" x2="12" y2="5" />
            <line x1="12" y1="19" x2="12" y2="22" />
            <line x1="2" y1="12" x2="5" y2="12" />
            <line x1="19" y1="12" x2="22" y2="12" />
          </svg>
        </span>
        <span>{{ card.type === 'group' ? t('ai.locateAttachedNote') : t('ai.locateAttachedCard') }}</span>
      </button>
    </div>

    <!-- 助手消息操作区（复制等微操作，放置于正文后避免与用户消息混淆） -->
    <div v-if="turn.content" class="chat-msg-actions asst-actions">
      <button
        class="chat-msg-act-btn"
        :class="{ 'is-copied': copiedActionKey === `asst-${turn.id}` }"
        @click="controller.copyMessage(controller.getCleanCopyText(turn.content), `asst-${turn.id}`)"
        :title="copiedActionKey === `asst-${turn.id}` ? t('ai.copied') : t('ai.copyReply')"
        :aria-label="copiedActionKey === `asst-${turn.id}` ? t('ai.copied') : t('ai.copyReply')"
      >
        <svg v-if="copiedActionKey === `asst-${turn.id}`" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="20 6 9 17 4 12" />
        </svg>
        <svg v-else viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
          <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
        </svg>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 助手回复尾部操作行：知识沉淀（追加 / 替换关联笔记、存为新笔记、在主网格定位）+ 复制回复。
 * 复制按钮的 hover 显隐由父级 .chat-assistant-wrap 悬停驱动（见 ChatStream.vue 的 :deep 规则）。
 */
import type { ChatTurn } from '../../../lib/ai/chatSessions.js'
import type { ChatStreamController } from '../chatStreamController.js'
import { useI18n } from '../../../i18n/index.js'
import { I } from '../../../config/icons.js'
import { displayText } from '../../../utils.js'

defineProps<{
  turn: ChatTurn
  copiedActionKey: string | null
  controller: ChatStreamController
}>()

const { t } = useI18n()
</script>

<style scoped>
.chat-msg-actions {
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 0 4px;
  opacity: 0;
  transition: opacity 0.15s ease;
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

/* 回复尾部操作区（正文后）：整合知识沉淀条与消息微操作，避免与用户消息操作混淆 */
.chat-reply-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--border);
}

.chat-reply-footer .chat-writeback-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 0;
  padding-top: 0;
  border-top: none;
}

@media (hover: none) {
  .chat-reply-footer .asst-actions {
    opacity: 0.75;
  }
}

/* 知识沉淀与双向卡片定位操作条 (Knowledge Write-back & Deep Locating Toolbar) */
.chat-writeback-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed var(--border);
}

.writeback-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  font-size: 11px;
  font-weight: 500;
  border-radius: var(--radius-xs, 4px);
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-secondary);
  cursor: pointer;
  transition: all 0.15s cubic-bezier(0.16, 1, 0.3, 1);
  box-shadow: var(--shadow-xs);
  line-height: 1.4;
}

.writeback-btn:hover {
  border-color: var(--border-hover);
  color: var(--text);
  background: var(--surface-hover);
  transform: translateY(-0.5px);
}

.writeback-btn:active {
  transform: translateY(0) scale(0.97);
}

.writeback-append:hover {
  border-color: var(--accent);
  color: var(--accent);
  background: var(--accent-light);
}

.writeback-replace:hover {
  border-color: var(--amber, var(--amber));
  color: var(--amber, var(--amber));
  background: var(--amber-light, rgba(245, 158, 11, 0.1));
}

/* 绿色在本站是「成功 / 已完成」语义（已复制、diff 完成、DAG 完成），
   存为笔记只是一个普通动作：hover 与同组的追加/定位一样走品牌色，
   绿色留给真正落地的成功态（否则悬停时的青绿会被误读成「已保存」）。 */
.writeback-new:hover {
  border-color: var(--accent);
  color: var(--accent);
  background: var(--accent-light);
}

.writeback-locate:hover {
  border-color: var(--accent);
  color: var(--accent);
  background: var(--accent-light);
}

.writeback-btn-icon {
  display: inline-flex;
  align-items: center;
  font-size: 11px;
}

.writeback-btn-icon :deep(svg) {
  width: 12px;
  height: 12px;
}

:global([data-theme="dark"]) .writeback-btn {
  background: var(--surface);
  border-color: var(--border);
  box-shadow: 0 1px 0 0 rgba(255, 255, 255, 0.05) inset;
}

:global([data-theme="dark"]) .writeback-btn:hover {
  background: var(--surface-hover);
}
</style>
