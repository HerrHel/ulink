<template>
  <div class="ai-ws-skeleton" role="status" aria-busy="true">
    <!-- AiWorkspace 分包加载期间的占位：与工作台同样铺满主区域，居中一只胶囊输入框外形 -->
    <div class="ai-ws-skeleton-box">
      <span class="ai-ws-skeleton-line ai-ws-skeleton-title"></span>
      <div class="ai-ws-skeleton-capsule"></div>
      <span class="ai-ws-skeleton-label">{{ t('common.loading') }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 点「AI 助手」后 AiWorkspace 分包（及其依赖）下载期间，书签列表已隐藏，
 * 主区域此前整块空白、毫无反馈；这里给一个与工作台版式一致的骨架屏。
 */
import { t } from '../../i18n/index.js'
</script>

<style scoped>
.ai-ws-skeleton {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  width: 100%;
  padding: 40px 24px 80px;
  box-sizing: border-box;
  background-color: var(--bg);
}
.ai-ws-skeleton-box {
  width: 100%;
  max-width: 680px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 28px;
}
.ai-ws-skeleton-line,
.ai-ws-skeleton-capsule {
  display: block;
  background: var(--border);
  opacity: 0.55;
  animation: ai-ws-skeleton-pulse 1.4s ease-in-out infinite;
}
.ai-ws-skeleton-title {
  width: min(320px, 70%);
  height: 28px;
  border-radius: var(--radius-sm, 6px);
}
.ai-ws-skeleton-capsule {
  width: 100%;
  height: 56px;
  border-radius: 999px;
}
.ai-ws-skeleton-label {
  font-size: var(--fs-sm);
  color: var(--text-muted);
}
@keyframes ai-ws-skeleton-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 0.3; }
}
@media (prefers-reduced-motion: reduce) {
  .ai-ws-skeleton-line,
  .ai-ws-skeleton-capsule { animation: none; }
}
</style>
