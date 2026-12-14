<template>
  <div
    class="detail-panel dp-skeleton"
    :class="{ open: isOpen, 'dp-skeleton-floating': isFloating }"
    role="status"
    aria-busy="true"
    :aria-hidden="!isOpen"
  >
    <!--
      DetailPanel 分包加载期间的占位：沿用全局 .detail-panel / .open 样式，
      开合、宽度、移动端底部抽屉与真面板一致；浮动窗口偏好下同样悬浮在右下角，替换时不跳版。
      不带 id="detailPanel"，避免拖拽 / 投放逻辑把占位误当成真面板。
    -->
    <div class="dp-skeleton-top">
      <span class="dp-skeleton-line dp-skeleton-title"></span>
    </div>
    <div class="dp-skeleton-body">
      <span class="dp-skeleton-label">{{ t('common.loading') }}</span>
    </div>
    <div class="dp-skeleton-dock">
      <div class="dp-skeleton-capsule"></div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 右侧对话面板（DetailPanel）启动时就会挂载，但其分包不在首屏预加载列表里；
 * 弱网下开页后立刻展开面板只会看到一块空白，这里补一个同位置的骨架屏。
 */
import { computed } from 'vue'
import { t } from '../../i18n/index.js'
import { useUIStore } from '../../stores/ui.js'
import { isMobile } from '../../utils.js'

const ui = useUIStore()
// 与 useChatPanelShell 的 isOpen 同口径
const isOpen = computed(() => ui.panels.detail && ui.activeView !== 'ai')

// 与 useChatPanelShell 读同一偏好键：浮动窗口模式下占位也悬浮，避免先挤占主列表再弹出
const isFloating = (() => {
  if (isMobile()) return false
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem('ulink_ai_floating_hud') === 'true'
  } catch {
    return false
  }
})()
</script>

<style scoped>
.dp-skeleton-top {
  display: flex;
  align-items: center;
  height: 38px;
  padding: 0 12px;
  border-bottom: 1px solid var(--border-light, var(--border));
  flex-shrink: 0;
}
.dp-skeleton-body {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
.dp-skeleton-dock {
  padding: 8px 12px 12px;
  flex-shrink: 0;
}
.dp-skeleton-line,
.dp-skeleton-capsule {
  display: block;
  background: var(--border);
  opacity: 0.55;
  animation: dp-skeleton-pulse 1.4s ease-in-out infinite;
}
.dp-skeleton-title {
  width: 120px;
  height: 14px;
  border-radius: var(--radius-sm, 4px);
}
.dp-skeleton-capsule {
  height: 72px;
  border-radius: var(--radius-lg, 12px);
}
.dp-skeleton-label {
  font-size: var(--fs-sm);
  color: var(--text-muted);
}
/* 浮动窗口模式：与 DetailPanel.vue 的 .floating-hud 同尺寸同位置 */
.detail-panel.dp-skeleton-floating {
  position: fixed;
  right: 20px;
  bottom: 20px;
  top: auto;
  width: 420px;
  min-width: 0;
  max-width: calc(100vw - 40px);
  height: 640px;
  max-height: calc(100vh - 40px);
  border-radius: var(--radius-lg, 12px);
  border: 1px solid var(--border);
  box-shadow: 0 16px 48px -8px rgba(0, 0, 0, 0.28);
  z-index: var(--z-modal, 1000);
}
.detail-panel.dp-skeleton-floating:not(.open) { display: none; }
@keyframes dp-skeleton-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 0.3; }
}
@media (prefers-reduced-motion: reduce) {
  .dp-skeleton-line,
  .dp-skeleton-capsule { animation: none; }
}
</style>
