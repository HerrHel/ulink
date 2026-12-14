<template>
  <!-- 与 GroupEditor 同构（.group-body > .group-tiptap），TipTap 分包就绪后替换时版式不跳 -->
  <div class="group-body group-body-pending" :data-gid="groupId" aria-busy="true">
    <div v-if="safeHtml" class="group-tiptap" v-html="safeHtml"></div>
    <div v-else class="group-tiptap group-notes-skeleton" aria-hidden="true">
      <span class="group-notes-skeleton-line"></span>
      <span class="group-notes-skeleton-line"></span>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * GroupEditor 异步分包加载期间的占位（同时兼作分包加载失败时的兜底）。
 *
 * 弱网下 TipTap 分包要十几秒才到，此前聚焦态只剩一个空卡片，访客从分享页「保存笔记」后
 * 会以为保存的是空笔记。这里直接把 group.notes 经 DOMPurify 净化后静态只读渲染出来；
 * 笔记为空或是锁定态密文时退回骨架屏。
 */
import { computed } from 'vue'
import { sanitizeReadonlyHTML } from '../../utils.js'
import { isThreePartCipher } from '../../crypto.js'
import { useDataStore } from '../../stores/data.js'

// groupId 由 defineAsyncComponent 外壳的透传 attrs 带入（loadingComponent 本身不接收显式 props）
const props = defineProps({ groupId: { type: String, default: '' } })
const ds = useDataStore()

const safeHtml = computed(() => {
  const n = ds.groupMap[props.groupId]?.notes || ''
  // E2E 锁定态整字段密文不渲染，避免显示乱码长串
  if (!n.trim() || isThreePartCipher(n)) return ''
  return sanitizeReadonlyHTML(n)
})
</script>

<style scoped>
.group-notes-skeleton {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 2px 0;
}
.group-notes-skeleton-line {
  display: block;
  height: 12px;
  border-radius: var(--radius-sm, 4px);
  background: var(--border, rgba(127, 127, 127, 0.18));
  opacity: 0.6;
}
.group-notes-skeleton-line:last-child { width: 60%; }
</style>
