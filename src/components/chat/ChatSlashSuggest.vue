<template>
  <div class="slash-suggest-dock" role="listbox">
    <div
      v-for="(item, idx) in items"
      :key="item.cmd"
      class="slash-suggest-item"
      :class="{ active: idx === activeIndex }"
      role="option"
      :aria-selected="idx === activeIndex"
      @mousedown.prevent="emit('apply', item.cmd)"
    >
      <span class="slash-cmd-tag">{{ item.cmd }}</span>
      <span class="slash-cmd-title">{{ item.title }}</span>
      <span class="slash-cmd-desc">{{ item.desc }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
/** 斜杠指令补全浮层（定位在输入框上方；mousedown.prevent 保住输入框焦点） */
export interface SlashItem { cmd: string; title: string; desc: string }

defineOptions({ name: 'ChatSlashSuggest' })

defineProps<{
  /** 联想项（title/desc 已由父侧 t() 渲染） */
  items: SlashItem[]
  activeIndex: number
}>()

const emit = defineEmits<{ apply: [cmd: string] }>()
</script>

<style scoped>
/* 斜杠指令补全浮层 */
.slash-suggest-dock {
  position: absolute;
  bottom: calc(100% - 2px);
  left: 12px;
  right: 12px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-base, 8px);
  box-shadow: 0 8px 24px rgba(44, 40, 36, 0.08);
  max-height: 190px;
  overflow-y: auto;
  padding: 4px;
  z-index: 50;
  animation: slashPop 0.14s ease-out;
}

:global([data-theme="dark"]) .slash-suggest-dock {
  border: 1px solid var(--border);
  box-shadow: 0 1px 0 0 rgba(255, 255, 255, 0.1) inset,
              0 0 0 1px var(--border-hover),
              var(--shadow-xl);
}

@keyframes slashPop {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: translateY(0); }
}

.slash-suggest-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border-radius: var(--radius-xs, 4px);
  cursor: pointer;
  transition: all 0.15s ease;
}

.slash-suggest-item:hover,
.slash-suggest-item.active {
  background: var(--surface-hover);
}

.slash-cmd-tag {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  font-weight: 700;
  color: var(--accent);
  min-width: 72px;
  flex-shrink: 0;
}

.slash-cmd-title {
  font-size:var(--fs-xs);
  font-weight: 500;
  color: var(--text);
  flex-shrink: 0;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.slash-cmd-desc {
  font-size: 11px;
  color: var(--text-muted);
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
}
</style>
