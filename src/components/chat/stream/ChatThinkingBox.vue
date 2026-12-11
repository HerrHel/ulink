<template>
  <div v-if="turn.reasoning" class="chat-thinking-box" :class="{ 'is-thinking': turn.isThinking }">
    <button
      class="chat-thinking-header"
      @click="controller.toggleThinkingOpen(turn)"
      :title="turn._thinkingOpen ? t('ai.thinkingCollapse') : t('ai.thinkingExpand')"
      :aria-expanded="!!turn._thinkingOpen"
    >
      <div class="thinking-header-left">
        <!-- AI 助手小脸：思考中眼睛眨动，完成后静止 -->
        <svg
          class="thinking-icon"
          :class="{ 'is-thinking': turn.isThinking }"
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="5" width="18" height="14" rx="5.5" stroke="var(--brand-logo-blue, currentColor)" />
          <path class="thinking-eyes" d="M9 10.5v2.5M15 10.5v2.5" stroke="var(--brand-logo-green, currentColor)" />
        </svg>
        <span class="thinking-header-title">
          <template v-if="turn.isThinking">
            {{ t('ai.thinkingActive') }}
          </template>
          <template v-else-if="turn.reasoningTimeMs">
            {{ t('ai.thinkingTime', { sec: controller.formatReasoningSec(turn.reasoningTimeMs) }) }}
          </template>
          <template v-else>
            {{ t('ai.thinkingComplete') }}
          </template>
        </span>
      </div>

      <span class="thinking-arrow" :class="{ open: turn._thinkingOpen }">
        <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </span>
    </button>

    <div class="motion-collapse" :class="{ 'is-open': !!turn._thinkingOpen }" :aria-hidden="!turn._thinkingOpen">
      <div class="motion-collapse-inner">
        <div
          ref="bodyEl"
          class="chat-thinking-body"
          @scroll="onScroll"
          @wheel.passive="onWheel"
        >
          <div class="chat-thinking-text">{{ turn.reasoning }}<span v-if="turn.isThinking" class="thinking-stream-cursor" aria-hidden="true"></span></div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 深度思考过程折叠条（Reasoning Stream）：思考中自动吸底，用户上滚即让出控制权、滑回底部恢复跟随。
 * 每轮一个实例，滚动状态天然按轮隔离（原 ChatStream 里按 turn.id 记的三张 Map 不再需要）。
 */
import { nextTick, onMounted, onUpdated, ref, watch } from 'vue'
import type { ChatTurn } from '../../../lib/ai/chatSessions.js'
import type { ChatStreamController } from '../chatStreamController.js'
import { useI18n } from '../../../i18n/index.js'

const props = defineProps<{
  turn: ChatTurn
  controller: ChatStreamController
}>()

const { t } = useI18n()
const bodyEl = ref<HTMLElement | null>(null)
let userScrolledUp = false
let lastScrollTop = 0

function onWheel(event: WheelEvent) {
  const el = bodyEl.value
  if (!el || event.ctrlKey || event.deltaY >= 0) return
  if (el.scrollHeight > el.clientHeight + 1 && el.scrollTop > 0) userScrolledUp = true
}

function onScroll() {
  const el = bodyEl.value
  if (!el) return
  const prevTop = lastScrollTop
  // 计算距离底部的像素差
  const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight
  // 向上滚动且脱离底部超过 6px，或距离底部超过 40px，立即暂停吸底，避免与用户抢控制权
  if ((el.scrollTop < prevTop - 1 && distanceToBottom > 6) || distanceToBottom > 40) {
    userScrolledUp = true
  } else if (el.scrollTop >= prevTop - 1 && distanceToBottom <= 40) {
    // 非向上滚动且重新滑回底部区域，恢复自动滚动跟随
    userScrolledUp = false
  }
  lastScrollTop = el.scrollTop
}

function followBottom() {
  const el = bodyEl.value
  if (!el || !props.turn._thinkingOpen || !props.turn.isThinking || userScrolledUp) return
  if (el.scrollHeight > el.clientHeight) {
    el.scrollTop = el.scrollHeight
    lastScrollTop = el.scrollTop
  }
}

onMounted(() => {
  const el = bodyEl.value
  if (!el) return
  if (props.turn.isThinking && el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight
  lastScrollTop = el.scrollTop
})
onUpdated(followBottom)
watch(
  () => `${props.turn.isThinking}:${props.turn.reasoning?.length || 0}:${props.turn._thinkingOpen}`,
  () => nextTick(followBottom),
  { flush: 'post' },
)
</script>

<style scoped>
/* 深度思考流 (Reasoning Stream) - 纸质缩进手记质感，与主站便签块保持一致 */
.chat-thinking-box {
  margin-bottom: 6px;
  background: color-mix(in srgb, var(--surface) 94%, var(--surface-active) 6%);
  border: 1px solid var(--border-light);
  border-left: 2.5px solid var(--border);
  border-radius: var(--radius-sm, 6px);
  overflow: hidden;
  box-shadow: 0 1px 2px rgba(44, 40, 36, 0.02);
  transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
}

.chat-thinking-box.is-thinking {
  border-left-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 4%, var(--surface));
  border-color: color-mix(in srgb, var(--accent) 30%, var(--border-light));
  box-shadow: inset 0 1px 2px rgba(44, 40, 36, 0.02);
}

:global([data-theme="dark"]) .chat-thinking-box {
  background: color-mix(in srgb, var(--surface) 95%, rgba(255, 255, 255, 0.05));
  border: 1px solid var(--border);
  border-left: 2.5px solid var(--border-hover);
  box-shadow: 0 1px 0 0 rgba(255, 255, 255, 0.04) inset;
}

:global([data-theme="dark"]) .chat-thinking-box.is-thinking {
  border-left-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 8%, var(--surface));
  border-color: color-mix(in srgb, var(--accent) 40%, var(--border));
  box-shadow: 0 1px 0 0 rgba(255, 255, 255, 0.08) inset, 0 0 0 1px var(--accent-glow);
}

.chat-thinking-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 5px 9px;
  background: transparent;
  border: none;
  font-size: 11px;
  color: var(--text-secondary);
  cursor: pointer;
  text-align: left;
  transition: color 0.15s ease;
}

.chat-thinking-header:hover {
  color: var(--text);
}

.thinking-header-left {
  display: flex;
  align-items: center;
  gap: 5px;
}

.thinking-icon {
  flex-shrink: 0;
}

/* 眨眼：沿眼睛中心纵向压扁再弹回 */
.thinking-icon.is-thinking .thinking-eyes {
  transform-box: fill-box;
  transform-origin: center;
  animation: thinking-blink 1.8s ease-in-out infinite;
}

@keyframes thinking-blink {
  0%, 82%, 100% { transform: scaleY(1); }
  90% { transform: scaleY(0.1); }
}

@media (prefers-reduced-motion: reduce) {
  .thinking-icon.is-thinking .thinking-eyes { animation: none; }
}

.thinking-header-title {
  font-weight: 600;
  letter-spacing: -0.1px;
}

.thinking-arrow {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: transform 0.2s ease;
}

.thinking-arrow.open {
  transform: rotate(180deg);
}

.chat-thinking-body {
  padding: 8px 12px 10px;
  border-top: 1px solid var(--border-light);
  background: var(--surface);
  max-height: 240px;
  overflow-y: auto;
  scrollbar-width: thin;
  -webkit-overflow-scrolling: touch;
  scroll-behavior: auto;
}

.chat-thinking-text {
  font-size:var(--fs-2xs);
  line-height: 1.62;
  color: var(--text-muted);
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--font-sans);
}

/* 思考中的流式闪烁光标 */
.thinking-stream-cursor {
  display: inline-block;
  width: 5px;
  height: 5px;
  margin-left: 4px;
  vertical-align: 1px;
  border-radius: 50%;
  background-color: var(--accent);
  animation: cursor-pulse 0.7s ease-in-out infinite alternate;
}

@keyframes cursor-pulse {
  from { opacity: 0.2; transform: scale(0.8); }
  to { opacity: 1; transform: scale(1.2); }
}
</style>
