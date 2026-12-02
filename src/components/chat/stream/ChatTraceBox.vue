<template>
  <div class="chat-trace-wrap">
    <button
      class="chat-trace-toggle-btn"
      @click="controller.toggleTraceOpen(turn)"
      :title="turn._traceOpen ? t('ai.traceCollapse') : t('ai.traceExpand')"
      :aria-expanded="!!turn._traceOpen"
    >
      <span class="trace-tag">{{ t('ai.traceTag') }}</span>
      <span class="trace-summary">{{ lastStepText }}</span>
      <span class="trace-arrow" :class="{ open: turn._traceOpen }">
        <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </span>
    </button>
    <div class="motion-collapse" :class="{ 'is-open': !!turn._traceOpen }" :aria-hidden="!turn._traceOpen">
      <div class="motion-collapse-inner">
        <div class="chat-trace-dropdown">
          <div v-for="(step, sIdx) in turn.steps" :key="sIdx" class="chat-trace-step-item">
            <span class="trace-step-icon">
              <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            </span>
            <span class="trace-step-text">{{ step.text }}</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/** 工具执行轨迹折叠条（Tool Execution Trace）：收起时只显示最后一步 */
import { computed } from 'vue'
import type { ChatTurn } from '../../../lib/ai/chatSessions.js'
import type { ChatStreamController } from '../chatStreamController.js'
import { useI18n } from '../../../i18n/index.js'

const props = defineProps<{
  turn: ChatTurn
  controller: ChatStreamController
}>()

const { t } = useI18n()
const lastStepText = computed(() => {
  const steps = props.turn.steps || []
  return steps[steps.length - 1]?.text
})
</script>

<style scoped>
/* 工具调用轨迹 (Tool Execution Trace) */
.chat-trace-wrap {
  margin-bottom: 2px;
}

.chat-trace-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  background: var(--surface-hover);
  border: 1px solid var(--border-light);
  border-radius: 9999px;
  padding: 2px 9px;
  font-size: 11px;
  color: var(--text-muted);
  cursor: pointer;
  box-shadow: 0 1px 2px rgba(44, 40, 36, 0.02);
  transition: all 0.14s ease;
}

.chat-trace-toggle-btn:hover {
  background: var(--surface);
  border-color: var(--border);
  color: var(--text);
  transform: translateY(-1px);
}

.trace-tag {
  font-size: 10px;
  font-weight: 600;
  color: var(--accent);
  letter-spacing: -0.2px;
  flex-shrink: 0;
}

.trace-summary {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}

.trace-arrow {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  opacity: 0.7;
  transition: transform 0.15s ease;
}

.trace-arrow.open {
  transform: rotate(180deg);
}

.chat-trace-dropdown {
  margin-top: 4px;
  padding: 6px 8px;
  background: var(--surface-hover);
  border-radius: var(--radius-xs, 4px);
  border-left: 2px solid var(--accent);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.chat-trace-step-item {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--text-muted);
}

.trace-step-icon {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  color: var(--accent);
}

.trace-step-text {
  flex: 1;
  min-width: 0;
}
</style>
