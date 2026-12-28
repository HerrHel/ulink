<template>
  <div
    class="chat-action-card"
    :class="{
      'is-completed': card.completed,
      'is-executing': card.executing,
    }"
  >
    <div class="action-card-header">
      <span class="action-card-badge">{{ t('ai.actionSuggest') }}</span>
      <span class="action-card-title">{{ card.title }}</span>
    </div>
    <div v-if="card.desc" class="action-card-desc">
      {{ card.desc }}
    </div>

    <!-- 候选微操过滤：多选框列表 (Micro-Curation Checkboxes) -->
    <div
      v-if="card.actionName === 'create_topic_workspace' && controller.getCardCandidateList(card).length > 0 && !card.completed"
      class="action-card-curation"
    >
      <div class="action-card-curation-head">
        <span class="action-card-curation-count">
          {{ t('ai.selectedCount', { n: controller.getSelectedCandidateCount(card) }) }}
        </span>
        <button
          type="button"
          class="action-card-curation-toggle"
          @click="controller.toggleSelectAllCandidates(card)"
        >
          {{ controller.isAllCandidatesSelected(card) ? t('ai.unselectAll') : t('ai.selectAll') }}
        </button>
      </div>
      <div class="action-card-candidate-list">
        <label
          v-for="c in controller.getCardCandidateList(card)"
          :key="c.url"
          class="action-candidate-item"
          :class="{ 'is-checked': controller.isCandidateSelected(card, c.url) }"
        >
          <input
            type="checkbox"
            class="action-candidate-checkbox"
            :checked="controller.isCandidateSelected(card, c.url)"
            :disabled="card.executing"
            @change="controller.toggleCandidateSelection(card, c.url)"
          />
          <div class="action-candidate-info">
            <span class="action-candidate-name">{{ c.title }}</span>
            <span class="action-candidate-domain">{{ controller.formatDomain(c.url) }}</span>
          </div>
        </label>
      </div>
    </div>

    <div class="action-card-footer">
      <button
        v-if="!card.completed"
        class="action-card-btn"
        :class="{ 'is-executing': card.executing }"
        :disabled="card.executing || (card.actionName === 'create_topic_workspace' && controller.getCardCandidateList(card).length > 0 && controller.getSelectedCandidateCount(card) === 0)"
        @click="controller.handleActionCardClick(card, turn)"
      >
        <svg
          v-if="card.executing"
          class="action-card-spinner"
          viewBox="0 0 24 24"
          width="11"
          height="11"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83" />
        </svg>
        <span>{{ card.executing ? t('ai.executing') : card.buttonText }}</span>
      </button>
      <div v-else class="action-card-done-wrap">
        <span class="action-card-done">
          <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="20 6 9 17 4 12" />
          </svg>
          {{ t('ai.actionDone') }}
        </span>
        <button
          v-if="controller.getActionCardNavTarget(card)"
          class="action-card-nav-btn"
          @click="controller.navigateToActionTarget(card)"
          :title="t('ai.goToWorkspace')"
        >
          <span>{{ t('ai.goToWorkspace') }}</span>
          <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="9 18 15 12 9 6" />
          </svg>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 通用交互行动卡片（Actionable Artifact）：标题 / 说明、create_topic_workspace 的候选勾选、执行按钮与完成后跳转。
 * draft_diff / dag_plan 两种专用卡片仍由 ChatDraftDiff / ChatDagPlan 渲染。
 */
import { computed } from 'vue'
import type { ChatActionCard, ChatTurn } from '../../../lib/ai/chatSessions.js'
import type { ChatStreamController } from '../chatStreamController.js'
import { useI18n } from '../../../i18n/index.js'

const props = defineProps<{
  turn: ChatTurn
  controller: ChatStreamController
}>()

const { t } = useI18n()
/** 非空断言集中在此：父级只在 turn.actionCard 存在时渲染本组件 */
const card = computed(() => props.turn.actionCard as ChatActionCard)
</script>

<style scoped>
/* 交互行动卡片 (Actionable Artifact / Generative UI) - 优雅质感工坊，采用主站卡片级材质 */
.chat-action-card {
  margin-top: 6px;
  padding: 10px 12px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-base, 8px);
  box-shadow: var(--shadow-card);
  transition: box-shadow 0.2s var(--ease-out), border-color 0.2s ease, transform 0.2s var(--ease-out), background-color 0.2s ease;
}

.chat-action-card:hover {
  box-shadow: var(--shadow-card-hover);
  border-color: var(--border-hover);
  transform: translateY(-1px);
}

:global([data-theme="dark"]) .chat-action-card {
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: 0 1px 0 0 rgba(255, 255, 255, 0.08) inset,
              0 0 0 1px rgba(255, 255, 255, 0.06),
              0 2px 8px rgba(0, 0, 0, 0.25);
}

:global([data-theme="dark"]) .chat-action-card:hover {
  border-color: var(--border-hover);
  box-shadow: 0 1px 0 0 rgba(255, 255, 255, 0.13) inset,
              0 0 0 1px rgba(255, 255, 255, 0.1),
              0 8px 24px -4px rgba(0, 0, 0, 0.5),
              0 2px 6px rgba(0, 0, 0, 0.25);
}

.chat-action-card.is-completed {
  background: color-mix(in srgb, var(--surface) 94%, var(--accent-light) 6%);
  border-color: color-mix(in srgb, var(--border) 60%, var(--accent) 40%);
}

.chat-action-card.is-executing {
  opacity: 0.92;
}

.action-card-header {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-bottom: 5px;
}

.action-card-badge {
  font-size: 10px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 9999px;
  background: var(--accent-light);
  color: var(--accent);
  letter-spacing: -0.1px;
  flex-shrink: 0;
}

.action-card-title {
  font-size:var(--fs-xs);
  font-weight: 600;
  color: var(--text);
  letter-spacing: -0.15px;
}

.action-card-desc {
  overflow-wrap: anywhere;
  font-size:var(--fs-2xs);
  color: var(--text-secondary);
  line-height: 1.5;
  margin-bottom: 8px;
}

/* 候选微操过滤列表 */
.action-card-curation {
  margin: 8px 0 10px 0;
  padding: 8px 10px;
  background: var(--surface-hover);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm, 6px);
}

.action-card-curation-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 5px;
}

.action-card-curation-count {
  font-size:var(--fs-2xs);
  font-weight: 600;
  color: var(--accent);
}

.action-card-curation-toggle {
  background: none;
  border: none;
  padding: 0;
  font-size:var(--fs-2xs);
  color: var(--text-muted);
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
  transition: color 0.15s ease;
}

.action-card-curation-toggle:hover {
  color: var(--text);
}

.action-card-candidate-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-height: 130px;
  overflow-y: auto;
}

.action-candidate-item {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 4px 6px;
  border-radius: var(--radius-xs, 4px);
  cursor: pointer;
  transition: background 0.15s ease;
  user-select: none;
}

.action-candidate-item:hover {
  background: var(--surface);
}

.action-candidate-item.is-checked {
  background: color-mix(in srgb, var(--surface) 75%, var(--accent-light) 25%);
}

.action-candidate-checkbox {
  appearance: auto;
  accent-color: var(--accent);
  width: 13px;
  height: 13px;
  margin: 0;
  cursor: pointer;
}

.action-candidate-info {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.action-candidate-name {
  font-size: 11px;
  font-weight: 500;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.action-candidate-domain {
  font-size:var(--fs-2xs);
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.action-card-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.action-card-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  font-size:var(--fs-2xs);
  font-weight: 600;
  border-radius: var(--radius-xs, 4px);
  border: 1px solid var(--accent);
  background: var(--accent);
  color: #ffffff;
  cursor: pointer;
  box-shadow: 0 1px 3px color-mix(in srgb, var(--accent) 30%, transparent);
  transition: all 0.15s cubic-bezier(0.16, 1, 0.3, 1);
}

.action-card-btn:hover:not(:disabled) {
  transform: translateY(-1px);
  box-shadow: 0 3px 8px color-mix(in srgb, var(--accent) 40%, transparent);
}

.action-card-btn:active:not(:disabled) {
  transform: translateY(0) scale(0.97);
}

.action-card-btn.is-executing,
.action-card-btn:disabled {
  opacity: 0.75;
  cursor: not-allowed;
  transform: none;
  box-shadow: none;
}

.action-card-spinner {
  animation: thinking-spin 1s linear infinite;
  flex-shrink: 0;
}

.action-card-done-wrap {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.action-card-done {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size:var(--fs-2xs);
  color: var(--accent);
  font-weight: 600;
}

.action-card-nav-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 9px;
  font-size: 11px;
  font-weight: 500;
  border-radius: var(--radius-xs, 4px);
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--accent);
  cursor: pointer;
  transition: all 0.15s cubic-bezier(0.16, 1, 0.3, 1);
}

.action-card-nav-btn:hover {
  background: var(--accent-light);
  border-color: var(--accent);
  transform: translateY(-1px);
}

.action-card-nav-btn:active {
  transform: translateY(0) scale(0.97);
}
</style>
