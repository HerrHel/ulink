<template>
  <div
    class="ai-capsule-input-container"
    :class="{ focused, 'drag-over': dragOver }"
    @click="focusInput"
    @dragover.prevent="emit('dragover', $event)"
    @drop.prevent="emit('drop', $event)"
  >
    <!-- 胶囊顶部插槽（首问态放附件胶囊条） -->
    <slot name="top" />

    <!-- 胶囊核心主行（左侧附件 + 中间单行/多行输入 + 右侧发送大按钮） -->
    <div class="ai-capsule-main-row">
      <button
        type="button"
        class="capsule-icon-btn attach-btn"
        @click.stop="emit('attach')"
        :title="t('ai.attachFile')"
        :aria-label="t('ai.attachFile')"
      >
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
          <path d="M12 5v14M5 12h14" />
        </svg>
      </button>

      <div class="capsule-textarea-wrap">
        <textarea
          ref="textareaEl"
          v-model="query"
          class="capsule-minimal-textarea ai-minimal-textarea"
          :placeholder="placeholder"
          rows="1"
          @focus="focused = true"
          @blur="focused = false"
          @compositionstart="onCompositionStart"
          @compositionend="onCompositionEnd"
          @keydown="onKeyDown"
        ></textarea>
      </div>

      <!-- 圆形发送 / 停止大按钮 -->
      <button
        v-if="loading"
        class="capsule-send-btn stop active"
        @click.stop="emit('stop')"
        :title="t('ai.stopGenerating')"
        :aria-label="t('ai.stopGenerating')"
      >
        <span class="stop-box"></span>
      </button>
      <button
        v-else
        class="capsule-send-btn"
        :class="{ active: canSubmit }"
        :disabled="!canSubmit"
        @click.stop="emit('submit')"
        :title="t('ai.searchAction') + ' (Enter)'"
        :aria-label="t('ai.searchAction')"
      >
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
          <path d="M5 12h14M12 5l7 7-7 7" />
        </svg>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * AI 工作台的胶囊输入框（首问居中大胶囊与对话态底部 dock 共用）。
 * 回车发送 / 输入法防误发在 useImeEnterSubmit；高度自适应、形变动画、文件选择由宿主负责
 * （宿主经 defineExpose 的 textareaEl 拿到元素）。
 */
import { ref } from 'vue'
import { t } from '../../i18n/index.js'
import { useImeEnterSubmit } from '../../composables/ui/useImeEnterSubmit.js'

defineOptions({ name: 'ChatCapsuleInput' })

defineProps<{
  placeholder: string
  dragOver: boolean
  loading: boolean
  canSubmit: boolean
}>()

const query = defineModel<string>({ required: true })
const focused = defineModel<boolean>('focused', { required: true })

const emit = defineEmits<{
  submit: []
  stop: []
  attach: []
  /** 非回车按键（斜杠指令联想 / 输入历史 / Esc 等）交宿主处理 */
  key: [e: KeyboardEvent]
  dragover: [e: DragEvent]
  drop: [e: DragEvent]
}>()

const textareaEl = ref<HTMLTextAreaElement | null>(null)

const { onCompositionStart, onCompositionEnd, onKeyDown } = useImeEnterSubmit({
  syncValue: (v) => {
    if (!query.value) query.value = v
    else if (query.value !== v) query.value = v
  },
  submit: () => emit('submit'),
  onOtherKey: (e) => emit('key', e),
})

function focusInput() {
  textareaEl.value?.focus()
}

defineExpose({ textareaEl })
</script>

<style scoped>
/* ── 核心胶囊输入框（Gemini 风格浑然一体大胶囊） ── */
.ai-capsule-input-container {
  width: 100%;
  border-radius: 28px;
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow:
    0 1px 0 0 rgba(255, 255, 255, 0.8) inset,
    0 4px 18px -2px rgba(0, 0, 0, 0.04),
    0 12px 32px -4px rgba(0, 0, 0, 0.06);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  transition: border-color 0.2s var(--ease-out), box-shadow 0.2s var(--ease-out), border-radius 0.2s ease;
  display: flex;
  flex-direction: column;
  cursor: text;
  padding: 6px 8px 6px 12px;
}

:root[data-theme="dark"] .ai-capsule-input-container {
  background: color-mix(in srgb, var(--surface) 90%, transparent);
  border-color: var(--border);
  box-shadow:
    0 1px 0 0 rgba(255, 255, 255, 0.06) inset,
    0 4px 20px rgba(0, 0, 0, 0.35),
    0 16px 44px -8px rgba(0, 0, 0, 0.45);
}

.ai-capsule-input-container.focused,
.ai-capsule-input-container:focus-within {
  border-color: var(--accent);
  box-shadow:
    0 1px 0 0 rgba(255, 255, 255, 0.9) inset,
    0 0 0 1px var(--accent),
    0 12px 36px -4px var(--accent-glow, rgba(18, 46, 138, 0.18));
}

:root[data-theme="dark"] .ai-capsule-input-container.focused,
:root[data-theme="dark"] .ai-capsule-input-container:focus-within {
  border-color: var(--accent);
  box-shadow:
    0 1px 0 0 rgba(255, 255, 255, 0.1) inset,
    0 0 0 1px var(--accent),
    0 16px 48px -8px var(--accent-glow, rgba(74, 144, 247, 0.25));
}

/* 胶囊单行/多行主体行 */
.ai-capsule-main-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 40px;
}

/* + 附件圆形按钮 */
.capsule-icon-btn {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  flex-shrink: 0;
  transition: all 0.15s ease;
}

.capsule-icon-btn:hover {
  color: var(--text);
  background: var(--surface-hover);
}

.capsule-icon-btn:active {
  transform: scale(0.92);
}

/* 文本域容器与文本域 */
.capsule-textarea-wrap {
  flex: 1;
  display: flex;
  align-items: center;
  padding: 0 4px;
  min-width: 0;
}

.capsule-minimal-textarea {
  width: 100%;
  border: none !important;
  outline: none !important;
  box-shadow: none !important;
  background: transparent !important;
  color: var(--text);
  font-size:var(--fs-md);
  line-height: 24px;
  resize: none;
  font-family: inherit;
  min-height: 24px;
  height: 24px;
  padding: 0 !important;
  margin: 0 !important;
  display: block;
  overflow-y: hidden;
}

/* 手机上轮换提示常放不下，右侧渐隐代替硬截断 */
.capsule-textarea-wrap:has(textarea:placeholder-shown) {
  -webkit-mask-image: var(--mask-fade-right);
  mask-image: var(--mask-fade-right);
}
.capsule-minimal-textarea::placeholder {
  color: var(--text-muted);
  opacity: 0.55;
  text-overflow: ellipsis;
  white-space: nowrap;
  overflow: hidden;
  line-height: 24px;
}

/* 圆形发送按钮 */
.capsule-send-btn {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  border: none;
  background: var(--surface-hover);
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: all 0.2s var(--ease-out);
}

.capsule-send-btn.active {
  background: var(--accent);
  color: #fff;
  transform: scale(1.02);
  box-shadow: 0 2px 10px var(--accent-glow);
}

.capsule-send-btn.active:hover {
  transform: scale(1.08);
}

.capsule-send-btn.active:active {
  transform: scale(0.94);
}

.capsule-send-btn:disabled {
  opacity: 0.28;
  cursor: not-allowed;
}

/* 停止生成不是「危险操作」：本站红色只用于删除/清空这类不可逆动作，
   这里沿用发送键的品牌底，仅把箭头换成方块（形状本身就是最强的停止信号）。 */
.capsule-send-btn.stop {
  background: var(--accent);
  color: #fff;
  box-shadow: 0 2px 10px var(--accent-glow);
}

.stop-box {
  width: 8px;
  height: 8px;
  background: #fff;
  border-radius: 1.5px;
}
</style>
