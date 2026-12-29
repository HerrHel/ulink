<template>
  <!-- 历史会话滑动抽屉（Raycast / Perplexity 级滑出抽屉） -->
  <Teleport to="body">
    <Transition name="drawer-fade">
      <div
        v-if="open"
        class="ai-history-drawer-overlay"
        @mousedown="onMaskMouseDown" @click="onMaskClick"
      >
        <div class="ai-history-drawer" role="dialog" aria-modal="true" :aria-label="isZh ? '历史会话' : 'Chat History'">
          <!-- 抽屉头部 -->
          <div class="history-drawer-header">
            <div class="header-title-row">
              <span class="drawer-title">{{ isZh ? '历史会话' : 'Chat History' }}</span>
              <span class="drawer-count-badge">{{ sessions.length }}</span>
            </div>
            <div class="header-action-row">
              <button
                class="drawer-new-chat-btn"
                @click="onCreate"
                :title="isZh ? '开启新对话' : 'New Chat'"
              >
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
                  <path d="M12 5v14M5 12h14" />
                </svg>
                <span>{{ isZh ? '新对话' : 'New' }}</span>
              </button>
              <button
                class="drawer-close-btn"
                @click="open = false"
                :title="t('common.close')"
                :aria-label="t('common.close')"
                v-html="I.close"
              ></button>
            </div>
          </div>

          <!-- 搜索框 -->
          <div class="history-drawer-search-box">
            <svg class="search-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2">
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.35-4.35" />
            </svg>
            <input
              ref="searchInputRef"
              v-model="searchQuery"
              type="text"
              class="history-search-input"
              :placeholder="isZh ? '搜索历史对话内容…' : 'Search chat history...'"
            />
            <button
              v-if="searchQuery"
              class="search-clear-btn"
              :aria-label="isZh ? '清除搜索' : 'Clear search'"
              @click="searchQuery = ''"
              v-html="I.close"
            ></button>
          </div>

          <!-- 会话滚动列表 -->
          <div class="history-drawer-scroll">
            <div v-if="filteredSessions.length === 0" class="history-drawer-empty">
              {{ searchQuery ? (isZh ? '无匹配会话' : 'No matches found') : (isZh ? '暂无历史会话' : 'No chat history') }}
            </div>
            <div
              v-for="(s, rowIdx) in filteredSessions"
              :key="s.id"
              class="drawer-session-card"
              :class="{ active: s.id === currentSessionId }"
              :style="{ '--row-i': Math.min(rowIdx, 9) }"
              role="button"
              tabindex="0"
              :aria-current="s.id === currentSessionId ? 'true' : undefined"
              @click="onSelect(s.id)"
              @keydown.enter.self.prevent="onSelect(s.id)"
              @keydown.space.self.prevent="onSelect(s.id)"
            >
              <div class="session-card-main">
                <div class="session-card-title-row">
                  <span class="session-active-dot" v-if="s.id === currentSessionId"></span>
                  <span class="session-card-title">{{ sessionItemTitle(s) }}</span>
                </div>
                <div class="session-card-meta">
                  <span>{{ formatTimeAgo(s.updatedAt) }}</span>
                  <span class="meta-dot">·</span>
                  <span>{{ s.turns.length }} {{ isZh ? '条消息' : 'messages' }}</span>
                </div>
              </div>
              <button
                class="session-card-del-btn"
                @click.stop="emit('delete', s.id)"
                :title="t('common.delete')"
                :aria-label="t('common.delete')"
              >
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </div>
          </div>

          <!-- 抽屉底部 -->
          <div v-if="sessions.length > 1" class="history-drawer-footer">
            <button class="drawer-clear-all-btn" @click="onClearAll">
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
              </svg>
              <span>{{ isZh ? '清空所有历史' : 'Clear all history' }}</span>
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
/**
 * 历史会话滑动抽屉（Raycast / Perplexity 级滑出抽屉）：搜索、切换、删除、清空、新建。
 * 打开态用 v-model:open 与宿主双向绑定；Esc 关闭；遮罩按下+抬起都在遮罩上才关（useMaskClose）。
 */
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { t, isZh } from '../../i18n/index.js'
import { I } from '../../config/icons.js'
import type { AiChatSession } from '../../lib/ai/chatSessions.js'
import { matchesSessionQuery } from '../../lib/ai/sessionSearch.js'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'

defineOptions({ name: 'ChatHistoryDrawer' })

const props = defineProps<{
  sessions: AiChatSession[]
  currentSessionId: string
  sessionItemTitle: (s: AiChatSession) => string
  formatTimeAgo: (ts: number) => string
}>()

const open = defineModel<boolean>('open', { required: true })

const emit = defineEmits<{
  select: [id: string]
  create: []
  delete: [id: string]
  clearAll: []
}>()

const { onMaskMouseDown, onMaskClick } = useMaskClose(() => { open.value = false })
const searchQuery = ref('')
const searchInputRef = ref<HTMLInputElement | null>(null)
/** 打开前的焦点：关闭后还给它，键盘用户不会「掉」回页面顶部 */
let restoreFocusEl: HTMLElement | null = null

const filteredSessions = computed(() => {
  const q = searchQuery.value
  if (!q.trim()) return props.sessions
  // 匹配逻辑在 lib/ai/sessionSearch（类型收窄 + 可单测，审计 #17）：
  // 坏数据里的非字符串 content/title 不再让整个抽屉列表渲染中断。
  return props.sessions.filter((s) => matchesSessionQuery(s, q))
})

function onSelect(id: string) {
  emit('select', id)
  open.value = false
}

function onCreate() {
  emit('create')
  open.value = false
}

function onClearAll() {
  emit('clearAll')
  open.value = false
}

function onKeyDown(e: KeyboardEvent) {
  if (e.key === 'Escape') open.value = false
}

watch(open, (v) => {
  if (v) {
    searchQuery.value = ''
    window.addEventListener('keydown', onKeyDown)
    restoreFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null
    // 打开即可直接输入搜索（preventScroll：抽屉滑入动画期间不触发页面跳动）
    nextTick(() => searchInputRef.value?.focus({ preventScroll: true }))
  } else {
    window.removeEventListener('keydown', onKeyDown)
    const el = restoreFocusEl
    restoreFocusEl = null
    if (el?.isConnected) nextTick(() => el.focus({ preventScroll: true }))
  }
}, { immediate: true })

onUnmounted(() => window.removeEventListener('keydown', onKeyDown))
</script>

<style scoped>
/* ── 历史会话滑动抽屉（Raycast / Perplexity 级滑出抽屉） ── */
.ai-history-drawer-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.42);
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
  /* sheet 层（2500）：必须高于移动端导航 rail 的 calc(--z-drawer + 200)=2000，
     否则 430px 视口下导航浮在抽屉遮罩之上（审计 #12）。不用裸 1000 这种
     脱离令牌体系的字面量——z 层级只此一处收敛在 tokens.css。 */
  z-index: var(--z-sheet, 2500);
  display: flex;
  justify-content: flex-end;
}

.ai-history-drawer {
  width: 380px;
  max-width: 90vw;
  height: 100%;
  background: var(--surface);
  border-left: 1px solid var(--border);
  box-shadow: -8px 0 36px rgba(0, 0, 0, 0.18);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

:root[data-theme="dark"] .ai-history-drawer {
  background: var(--surface);
  border-left-color: var(--border);
  box-shadow: -10px 0 44px rgba(0, 0, 0, 0.65);
}

.history-drawer-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 18px 12px;
  border-bottom: 1px solid var(--border-light);
}

.header-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.drawer-title {
  font-size:var(--fs-md);
  font-weight: 600;
  color: var(--text);
}

.drawer-count-badge {
  font-size:var(--fs-2xs);
  padding: 1px 7px;
  border-radius: var(--radius-full);
  background: var(--surface-hover);
  color: var(--text-muted);
  font-weight: 500;
}

.header-action-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.drawer-new-chat-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: var(--radius-full);
  background: var(--surface-hover);
  border: 1px solid var(--border-light);
  color: var(--text);
  font-size:var(--fs-sm);
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s ease;
}

.drawer-new-chat-btn:hover {
  background: var(--accent);
  color: #fff;
  border-color: var(--accent);
}

.drawer-close-btn {
  background: transparent;
  border: none;
  display: inline-flex;
  color: var(--text-muted);
  cursor: pointer;
  padding: 7px;
  border-radius: var(--radius-xs, 4px);
  transition: color 0.15s ease;
}

/* 焦点环画在圆角外框上，输入框自身不再套一个方框 */
.history-drawer-search-box:focus-within {
  border-color: var(--accent);
}
.history-drawer-search-box input:focus-visible {
  box-shadow: none;
}
.drawer-close-btn :deep(svg) {
  width: 16px;
  height: 16px;
}
.search-clear-btn :deep(svg) {
  width: 12px;
  height: 12px;
}

.drawer-close-btn:hover {
  color: var(--text);
}

.history-drawer-search-box {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  margin: 12px 18px 6px;
  border-radius: var(--radius-md, 8px);
  background: var(--surface-hover);
  border: 1px solid var(--border-light);
}

.history-drawer-search-box .search-icon {
  color: var(--text-muted);
  flex-shrink: 0;
}

.history-search-input {
  flex: 1;
  border: none;
  background: transparent;
  outline: none;
  font-size:var(--fs-sm);
  color: var(--text);
}

.history-search-input::placeholder {
  color: var(--text-muted);
  opacity: 0.6;
}

.search-clear-btn {
  background: transparent;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  display: inline-flex;
  padding: 4px;
}

.history-drawer-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 10px 14px 20px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.history-drawer-empty {
  padding: 40px 10px;
  text-align: center;
  font-size:var(--fs-sm);
  color: var(--text-muted);
}

.drawer-session-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-radius: var(--radius-md, 8px);
  background: transparent;
  border: 1px solid transparent;
  cursor: pointer;
  transition: all 0.15s ease;
  /* 行比容器慢半拍：抽屉先滑到位，列表再依次浮现（与点带同一套节奏） */
  animation: drawerRowIn 0.24s cubic-bezier(0.4, 0, 0.2, 1) both;
  animation-delay: calc(var(--row-i, 0) * 18ms);
}

@keyframes drawerRowIn {
  from {
    opacity: 0;
    transform: translateX(8px);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}

.drawer-session-card:hover {
  background: var(--surface-hover);
  border-color: var(--border-light);
}

/* 当前会话只用一种标记：标题前的强调色圆点（与左侧对话导航一致），不再叠强调色描边 */
.drawer-session-card.active {
  background: var(--surface-hover);
}

.drawer-session-card:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.session-card-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.session-card-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.session-active-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  flex-shrink: 0;
}

.session-card-title {
  font-size:var(--fs-sm);
  font-weight: 500;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-card-meta {
  font-size:var(--fs-2xs);
  color: var(--text-muted);
  display: flex;
  align-items: center;
  gap: 4px;
}

.meta-dot {
  opacity: 0.5;
}

.session-card-del-btn {
  background: transparent;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  padding: 5px;
  border-radius: var(--radius-xs, 4px);
  opacity: 0;
  transition: all 0.15s ease;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.drawer-session-card:hover .session-card-del-btn,
.drawer-session-card:focus-within .session-card-del-btn {
  opacity: 0.7;
}
/* 触屏没有悬停，删除按钮常显 */
@media (hover: none) {
  .session-card-del-btn {
    opacity: 0.7;
    padding: 10px;
    margin-right: -6px;
  }
}
/* 键盘 Tab 到删除按钮时必须看得见 */
.session-card-del-btn:focus-visible {
  opacity: 1;
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.session-card-del-btn:hover {
  opacity: 1 !important;
  color: var(--rose, var(--danger));
  background: rgba(239, 68, 68, 0.1);
}

.history-drawer-footer {
  padding: 10px 18px 14px;
  border-top: 1px solid var(--border-light);
  display: flex;
  justify-content: flex-end;
}

.drawer-clear-all-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  background: transparent;
  border: none;
  font-size:var(--fs-xs);
  color: var(--text-muted);
  cursor: pointer;
  padding: 4px 8px;
  border-radius: var(--radius-xs, 4px);
  transition: all 0.15s ease;
}

.drawer-clear-all-btn:hover {
  color: var(--rose, var(--danger));
  background: rgba(239, 68, 68, 0.08);
}

.drawer-fade-enter-active,
.drawer-fade-leave-active {
  transition: opacity 0.2s ease;
}

.drawer-fade-enter-active .ai-history-drawer,
.drawer-fade-leave-active .ai-history-drawer {
  transition: transform 0.24s cubic-bezier(0.16, 1, 0.3, 1);
}

.drawer-fade-enter-from,
.drawer-fade-leave-to {
  opacity: 0;
}

.drawer-fade-enter-from .ai-history-drawer,
.drawer-fade-leave-to .ai-history-drawer {
  transform: translateX(100%);
}
</style>
