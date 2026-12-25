<template>
  <div class="modal-mask" role="dialog" aria-modal="true" :aria-label="t('modal.choice.ariaLabel')" :class="{ open: store.choiceOpen }" @mousedown="onMaskMouseDown" @click="onMaskClick">
    <div class="modal modal-sm">
      <div class="modal-body modal-body-center">
        <div class="choice-msg">{{ store.choiceDialog?.message }}</div>
        <div class="choice-options">
          <button
            v-for="option in store.choiceDialog?.options"
            :key="option.id"
            class="btn btn-outline choice-option"
            @click="store.resolveChoice(option.id)"
          >
            <span class="choice-option-label">{{ option.label }}</span>
            <span v-if="option.description" class="choice-option-desc">{{ option.description }}</span>
          </button>
        </div>
      </div>
      <div class="modal-foot choice-foot">
        <button class="btn btn-secondary" @click="store.resolveChoice(null)">
          {{ store.choiceDialog?.cancelLabel || t('common.cancel') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { watch, onUnmounted, nextTick } from 'vue'
import { useToastStore } from '../../stores/toast.js'
import { t } from '../../i18n/index.js'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'

const store = useToastStore()

function onKeydown(e: KeyboardEvent) {
  if (!store.choiceOpen) return
  // 根因：全局 keydown 在 document 冒泡阶段先注册，同元素 stopPropagation 拦不住它，
  // 一次 Esc 会连带关闭底层编辑弹窗丢失未保存内容。改用 capture 抢占捕获阶段 +
  // stopImmediatePropagation 彻底阻断后续（含全局）监听，交还本弹窗自处理。
  if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); store.resolveChoice(null) }
}

watch(() => store.choiceOpen, (open) => {
  if (open) {
    document.addEventListener('keydown', onKeydown, { capture: true })
    nextTick(() => {
      const firstBtn = document.querySelector('.choice-option') as HTMLElement
      firstBtn?.focus()
    })
  } else {
    document.removeEventListener('keydown', onKeydown, { capture: true })
  }
})

onUnmounted(() => document.removeEventListener('keydown', onKeydown, { capture: true }))

// 遮罩关闭统一走 useMaskClose：只有「在遮罩上按下、又在遮罩上松开」才算点击外部。
// 裸 @click.self 的坑：在弹窗内按下、滑到遮罩上松开时，click 事件的 target 是两者的
// 共同祖先（遮罩），.self 判定照样通过 -> 误关闭，正在填的内容全丢。
const { onMaskMouseDown, onMaskClick } = useMaskClose(() => store.resolveChoice(null))
</script>

<style scoped>
.choice-msg {
  margin-bottom: 16px;
  font-size:var(--fs-base);
  line-height: 1.5;
  color: var(--text);
}

.choice-options {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.choice-option {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  padding: 12px 16px;
  border: 1px solid var(--border);
  text-align: left;
  /* .btn 默认不换行，说明文字长时会被裁掉 */
  white-space: normal;
  transition: all 0.2s ease;
}

.choice-option:hover {
  background: var(--surface-hover);
  border-color: var(--border-hover);
}

.choice-option:focus {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.choice-option-label,
.choice-option-desc {
  /* 盖过 .btn>span 的 display:contents，否则标题与说明会并成一行 */
  display: block;
  min-width: 0;
  overflow-wrap: anywhere;
}

.choice-option-label {
  font-weight: 500;
  color: var(--text);
}

.choice-option-desc {
  font-size:var(--fs-xs);
  font-weight: 400;
  line-height: 1.5;
  color: var(--text-secondary);
}

.choice-foot {
  justify-content: flex-end;
}
</style>
