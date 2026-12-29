<template>
  <div
    ref="workspaceRef"
    class="ai-workspace"
    id="aiWorkspace"
    @dragenter.prevent="onWorkspaceDragEnter"
    @dragover.prevent="onWorkspaceDragOver"
    @dragleave="onWorkspaceDragLeave"
    @drop.prevent="onWorkspaceDrop"
    :class="{ 'drop-active': isDragOver }"
  >
    <!-- 文件选择（首问胶囊与 dock 胶囊共用；放在根级，两种形态下都在 DOM 里） -->
    <input
      ref="fileInputRef"
      type="file"
      multiple
      accept="image/*,video/*,text/*,.pdf,.doc,.docx,.md,.json,.csv,.txt"
      style="display: none;"
      @change="handleFileInputChange"
    />

    <!-- 主滚动区域 -->
    <div class="ai-scroll-view" ref="scrollContainerRef">
      <!-- 1. 空态：纯粹居中大看板（态势概况 + 纯净大输入框 + 动态卡片 + 最近会话） -->
      <div v-if="isCurrentSessionEmpty" class="ai-clean-hero">
        <div class="ai-clean-hero-box">
          <!-- 极简主标题（对齐 Gemini 人本自然发问） -->
          <div class="ai-hero-header">
            <h1 class="ai-hero-headline">
              {{ isZh ? '需要我为你做些什么？' : 'How can I help you today?' }}
            </h1>
          </div>

          <!-- 核心胶囊输入框（对齐 Gemini 浑然一体大圆角胶囊形态） -->
          <ChatCapsuleInput
            ref="heroInputRef"
            v-model="aiQuery"
            v-model:focused="isInputFocused"
            :placeholder="isDragOver ? (isZh ? '松开鼠标以添加引用…' : 'Drop to attach reference...') : rotatingHeroPlaceholder"
            :drag-over="isDragOver"
            :loading="aiLoading"
            :can-submit="hasSubmittableContent"
            @submit="submitQuery"
            @stop="handleStopGenerating"
            @attach="triggerFileInput"
            @key="handleKeyDown"
            @dragover="onWorkspaceDragOver"
            @drop="onWorkspaceDrop"
          >
            <template #top>
              <!-- 真实附件胶囊条（若有附加的卡片或文件） -->
              <div v-if="hasAttachments" class="ai-attachments-pill-row">
                <div
                  v-for="card in attachedCardsList"
                  :key="card.id"
                  class="ai-attach-pill"
                  :class="{ cat: card.type === 'cat' }"
                >
                  <span class="pill-dot"></span>
                  <span v-if="card.type === 'cat'" class="pill-cat-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2">
                      <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                    </svg>
                  </span>
                  <span class="pill-title">{{ displayText(card.title) }}</span>
                  <button class="pill-close" @click.stop="ui.removeAiAttachedCard(card.id)" :aria-label="t('common.delete')" v-html="I.close"></button>
                </div>
                <div
                  v-for="file in ui.aiAttachedFiles"
                  :key="file.id"
                  class="ai-attach-pill file"
                >
                  <span class="pill-file-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2">
                      <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                    </svg>
                  </span>
                  <span class="pill-title">{{ file.name }}</span>
                  <button class="pill-close" @click.stop="ui.removeAiAttachedFile(file.id)" :aria-label="t('common.delete')" v-html="I.close"></button>
                </div>
              </div>
            </template>
          </ChatCapsuleInput>

          <!-- AI 额度标签（免费试用剩余 / 未登录引导；PRO 不显示） -->
          <AiQuotaChip />

          <!-- 最近对话轻量单行底座（严格单行不换行，保持极简呼吸感） -->
          <div v-if="historySessions.length > 0" class="ai-hero-recent-shelf">
            <span class="recent-shelf-label">
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
              </svg>
              <span>{{ isZh ? '历史' : 'History' }}</span>
            </span>
            <div class="recent-shelf-pills">
              <button
                v-for="s in recentSessionsList.slice(0, 2)"
                :key="s.id"
                class="recent-shelf-item"
                @click="onSelectRecentSession(s.id)"
                :title="`${sessionItemTitle(s)} · ${formatTimeAgo(s.updatedAt)}`"
              >
                <span class="recent-shelf-text">{{ sessionItemTitle(s) }}</span>
              </button>
              <button
                class="recent-shelf-item recent-shelf-all-btn"
                @click="openHistoryDrawer"
                :title="isZh ? '查看全部历史会话' : 'View all history'"
              >
                <span>{{ isZh ? '全部' : 'All' }}</span>
                <span class="shelf-count-tag">{{ historySessions.length }}</span>
                <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round">
                  <path d="M9 18l6-6-6-6" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- 2. 对话态：居中多轮瀑布流（max-width 760px）
           key 跟着会话走：换会话时整列重挂一次，播一遍轻上浮，避免硬切 -->
      <div v-else :key="currentSessionId" class="ai-dialogue-stream-wrap view-swap-in">
        <ChatStream
          :chat-turns="chatTurns"
          :dynamic-quick-hints="dynamicQuickHints"
          :copied-action-key="copiedActionKey"
          :loading-text="loadingText"
          :controller="streamController"
        />
      </div>
    </div>

    <!-- 对话态常驻顶栏：历史会话 / 会话标题（可就地改名） / 新对话，滚到哪都在 -->
    <Transition name="conv-header-in">
      <ChatConvHeader
        v-if="!isCurrentSessionEmpty"
        :title="convHeaderTitle"
        :session-id="currentSessionId"
        :session-count="historySessions.length"
        @open-history="openHistoryDrawer"
        @new-chat="onNewConversation"
        @rename="onRenameSession"
      />
    </Transition>

    <!-- 左侧消息锚点：hover 展开本会话各轮提问，点击快速跳转（不占阅读宽度） -->
    <ChatTurnRail
      v-if="!isCurrentSessionEmpty"
      :turns="chatTurns"
      :active-id="activeTurnId"
      @jump="jumpToTurn"
    />

    <!-- 对话态悬浮居中输入框 -->
    <div v-if="!isCurrentSessionEmpty" class="ai-dock-floating-container">
      <ChatCapsuleInput
        ref="dockInputRef"
        class="dock-capsule"
        v-model="aiQuery"
        v-model:focused="isInputFocused"
        :placeholder="isDragOver ? (isZh ? '松开鼠标以添加引用…' : 'Drop to attach reference...') : (isZh ? '继续向与链提问…' : 'Follow up with ulink...')"
        :drag-over="isDragOver"
        :loading="aiLoading"
        :can-submit="hasSubmittableContent"
        @submit="submitQuery"
        @stop="handleStopGenerating"
        @attach="triggerFileInput"
        @key="handleKeyDown"
        @dragover="onWorkspaceDragOver"
        @drop="onWorkspaceDrop"
      />
      <AiQuotaChip dock />
    </div>

    <!-- 历史会话滑动抽屉 -->
    <ChatHistoryDrawer
      v-model:open="isHistoryDrawerOpen"
      :sessions="historySessions"
      :current-session-id="currentSessionId"
      :session-item-title="sessionItemTitle"
      :format-time-ago="formatTimeAgo"
      @select="selectSessionFromDrawer"
      @create="onNewConversation"
      @delete="handleDeleteSession"
      @clear-all="handleClearAllSessions"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * AI 工作台（主视图）：首问居中看板 ↔ 多轮对话态，外加常驻顶栏、左侧消息锚点、历史抽屉。
 * 拆分（2026-12-01）：
 * - 胶囊输入框 → ChatCapsuleInput.vue（回车 / 输入法防误发 → useImeEnterSubmit）
 * - 历史抽屉 → ChatHistoryDrawer.vue
 * - 胶囊形变动画 → useCapsuleMorph；锚点滚动高亮 / 跳转 → useTurnScrollSpy；拖放附件 → useAiDropAttach
 */
import { ref, computed, nextTick, watch } from 'vue'
import { useUIStore } from '../../stores/ui.js'
import { t, isZh } from '../../i18n/index.js'
import { I } from '../../config/icons.js'
import ChatStream from './ChatStream.vue'
import { createChatStreamController } from './chatStreamController.js'
import ChatConvHeader from './ChatConvHeader.vue'
import ChatTurnRail from './ChatTurnRail.vue'
import ChatCapsuleInput from './ChatCapsuleInput.vue'
import ChatHistoryDrawer from './ChatHistoryDrawer.vue'
import AiQuotaChip from './AiQuotaChip.vue'
import { extractSessionTitle, isDefaultSessionTitle } from '../../lib/ai/chatSessions.js'
import { useAiChat } from '../../composables/domain/useAiChat.js'
import { useChatDisplay } from '../../composables/ui/useChatDisplay.js'
import { useChatInputInteraction } from '../../composables/ui/useChatInputInteraction.js'
import { useChatPanelShell } from '../../composables/ui/useChatPanelShell.js'
import { useChatAutoScroll } from '../../composables/ui/useChatAutoScroll.js'
import { useCapsuleMorph, findCapsule } from '../../composables/ui/useCapsuleMorph.js'
import { useTurnScrollSpy } from '../../composables/ui/useTurnScrollSpy.js'
import { useAiDropAttach } from '../../composables/ui/useAiDropAttach.js'
import { attachFilesToAi } from '../../lib/ai/attachFiles.js'
import { useRotatingPlaceholder } from '../../composables/ui/useRotatingPlaceholder.js'
import { displayText } from '../../utils.js'

const ui = useUIStore()

const workspaceRef = ref<HTMLElement | null>(null)
const scrollContainerRef = ref<HTMLElement | null>(null)
const heroInputRef = ref<InstanceType<typeof ChatCapsuleInput> | null>(null)
const dockInputRef = ref<InstanceType<typeof ChatCapsuleInput> | null>(null)
const fileInputRef = ref<HTMLInputElement | null>(null)

const heroTextarea = computed(() => heroInputRef.value?.textareaEl ?? null)
const dockTextarea = computed(() => dockInputRef.value?.textareaEl ?? null)
const activeTa = computed(() => heroTextarea.value || dockTextarea.value)

const {
  isInputFocused,
  attachedCardsList,
  handleAppendToNote,
  handleReplaceNote,
  handleSaveAsNewNote,
  handleLocateCard,
} = useChatPanelShell()

const {
  scrollToBottom,
  notifyManualScroll,
  resetAutoScroll,
} = useChatAutoScroll({
  scrollRef: scrollContainerRef,
})

function adjustTextareaHeight() {
  const ta = activeTa.value
  if (!ta) return
  if (!aiQuery.value.trim()) {
    ta.style.height = '24px'
    ta.style.overflowY = 'hidden'
    return
  }
  ta.style.height = 'auto'
  // 紧凑单行初始高度为 22px，告别空两行的旷量感；仅在多行时按需伸展
  const targetH = Math.min(Math.max(ta.scrollHeight, 22), 200)
  ta.style.height = `${targetH}px`
  ta.style.overflowY = ta.scrollHeight > 200 ? 'auto' : 'hidden'
}

const {
  sessions,
  historySessions,
  currentSessionId,
  chatTurns,
  isCurrentSessionEmpty,
  handleCreateSession,
  switchSession,
  handleRenameSession,
  handleDeleteSession,
  handleClearAllSessions,
  aiQuery,
  aiLoading,
  loadingText,
  handleAiSubmit,
  handleActionCardClick,
  hasUnaddedInTurn,
  addAllInTurn,
  revokeUserMessage,
  handleStopGenerating,
  getActionCardNavTarget,
  navigateToActionTarget,
  getCardCandidateList,
  isCandidateSelected,
  getSelectedCandidateCount,
  isAllCandidatesSelected,
  toggleCandidateSelection,
  toggleSelectAllCandidates,
  formatDomain,
  toggleDiffItemSelection,
  toggleSelectAllDiffItems,
  runSingleDagStep,
  SLASH_COMMANDS,
  dynamicQuickHints,
  applySlashCommand,
  inputHistory,
  historyCursor,
  tempInput,
} = useAiChat({
  onTurnsChanged: (reason) => scrollToBottom({
    force: reason === 'submit' || reason === 'session' || reason === 'revoke' || reason === 'apply',
  }),
  onQueryChanged: () => adjustTextareaHeight(),
  focusInput: () => nextTick(() => activeTa.value?.focus()),
})

const hasHeroInputContent = computed(() => Boolean(aiQuery.value && aiQuery.value.trim()))
const { currentPlaceholder: rotatingHeroPlaceholder } = useRotatingPlaceholder({
  enabled: isCurrentSessionEmpty,
  isFocused: isInputFocused,
  hasContent: hasHeroInputContent,
})

const {
  formatTimeAgo,
  formatReasoningSec,
  getCleanCopyText,
  sessionItemTitle,
  getTurnAttachedCards,
  getAttachedNotes,
  getTurnSegments,
  copiedActionKey,
  copyMessage,
} = useChatDisplay(chatTurns)

const {
  quickFill,
  handleKeyDown,
} = useChatInputInteraction({
  aiQuery,
  textareaRef: activeTa,
  slashCommands: SLASH_COMMANDS,
  applySlashCommand,
  submit: submitQuery,
  adjustTextareaHeight,
  inputHistory,
  historyCursor,
  tempInput,
})

const { morphCapsule } = useCapsuleMorph()
const { activeTurnId, jumpToTurn } = useTurnScrollSpy({
  scrollRef: scrollContainerRef,
  chatTurns,
  isEmpty: isCurrentSessionEmpty,
  notifyManualScroll,
})
const {
  isDragOver,
  onDragEnter: onWorkspaceDragEnter,
  onDragOver: onWorkspaceDragOver,
  onDragLeave: onWorkspaceDragLeave,
  onDrop: onWorkspaceDrop,
} = useAiDropAttach()

const hasAttachments = computed(() => attachedCardsList.value.length > 0 || ui.aiAttachedFiles.length > 0)
const hasSubmittableContent = computed(() => !!aiQuery.value.trim() || hasAttachments.value)

// 最近历史会话（最多取前 5 条，方便一键续聊）
const recentSessionsList = computed(() => historySessions.value.slice(0, 5))

/**
 * 顶栏标题：自定义/自动标题 > 首句提炼 > 中性兜底。
 * 不复用面板标题「AI 工作台」——顶栏里再写一次面板名，等于没说这条会话是什么。
 */
const convHeaderTitle = computed(() => {
  const stored = sessions.value.find((s) => s.id === currentSessionId.value)?.title
  if (stored && !isDefaultSessionTitle(stored)) return stored
  const firstUser = chatTurns.value.find((turn) => turn.role === 'user')
  return extractSessionTitle(firstUser?.content || '') || t('ai.convUntitled')
})

function onSelectRecentSession(sid: string) {
  switchSession(sid)
  nextTick(() => {
    scrollToBottom({ force: true })
  })
}

// ── 历史会话抽屉（组件 ChatHistoryDrawer，打开态 v-model:open） ──
const isHistoryDrawerOpen = ref(false)

function openHistoryDrawer() {
  isHistoryDrawerOpen.value = true
}

function selectSessionFromDrawer(id: string) {
  switchSession(id)
  scrollToBottom({ force: true })
}

function submitQuery() {
  const ta = activeTa.value
  if (ta && ta.value && !aiQuery.value) {
    aiQuery.value = ta.value
  }
  if (!hasSubmittableContent.value) return
  // 先记下首问胶囊的位置，等对话态渲染出来再播放位移
  const heroRect = findCapsule(heroTextarea.value)?.getBoundingClientRect() ?? null
  handleAiSubmit()
  void morphCapsule(heroRect, () => findCapsule(dockTextarea.value))
  scrollToBottom({ force: true })
}

function onNewConversation() {
  const dockRect = findCapsule(dockTextarea.value)?.getBoundingClientRect() ?? null
  handleCreateSession()
  aiQuery.value = ''
  void morphCapsule(dockRect, () => findCapsule(heroTextarea.value))
  nextTick(() => {
    adjustTextareaHeight()
    if (!ui.touchUi) activeTa.value?.focus()
  })
}

/** 顶栏就地改名：用 emit 带回的「编辑开始时」的会话 id，空串 = 交还自动命名 */
function onRenameSession(sessionId: string, title: string) {
  if (!sessionId) return
  const firstQuery = sessionId === currentSessionId.value
    ? chatTurns.value.find((turn) => turn.role === 'user')?.content
    : undefined
  handleRenameSession(sessionId, title, firstQuery)
}

function triggerFileInput() {
  fileInputRef.value?.click()
}

async function handleFileInputChange(e: Event) {
  const target = e.target as HTMLInputElement
  const files = target.files ? Array.from(target.files) : []
  target.value = ''
  await attachFilesToAi(files)
}

// ChatStream 契约：展示查询 + 交互命令一次组装，引用稳定（见 chatStreamController.ts）
const streamController = createChatStreamController({
  formatReasoningSec,
  getCleanCopyText,
  getTurnSegments,
  getTurnAttachedCards,
  getAttachedNotes,
  hasUnaddedInTurn,
  getCardCandidateList,
  getSelectedCandidateCount,
  isAllCandidatesSelected,
  isCandidateSelected,
  formatDomain,
  getActionCardNavTarget,
  quickFill,
  copyMessage,
  revokeUserMessage,
  addAllInTurn,
  handleAppendToNote,
  handleReplaceNote,
  handleSaveAsNewNote,
  handleLocateCard,
  toggleSelectAllCandidates,
  toggleCandidateSelection,
  handleActionCardClick,
  navigateToActionTarget,
  toggleDiffItemSelection,
  toggleSelectAllDiffItems,
  runSingleDagStep,
  resubmitQuery: (text) => {
    aiQuery.value = text
    nextTick(() => {
      submitQuery()
    })
  },
})

watch(
  () => ui.activeView,
  (view) => {
    if (view === 'ai') {
      nextTick(() => {
        adjustTextareaHeight()
        if (!ui.touchUi) activeTa.value?.focus()
      })
    }
  },
  { immediate: true },
)

watch(
  () => ui.aiNewChatTrigger,
  () => {
    if (!isCurrentSessionEmpty.value) {
      onNewConversation()
    }
  },
)

watch(currentSessionId, () => {
  resetAutoScroll()
})

watch(aiQuery, () => {
  nextTick(adjustTextareaHeight)
})
</script>

<style scoped>
.ai-workspace {
  flex: 1;
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  background-color: var(--bg);
  position: relative;
  overflow: hidden;
  transition: background-color 0.2s ease;
}

.ai-workspace.drop-active,
.ai-workspace.chat-drop-active {
  outline: none;
}

.ai-workspace.drop-active .ai-capsule-input-container,
.ai-workspace.chat-drop-active .ai-capsule-input-container,
.ai-capsule-input-container.chat-drop-active,
.ai-capsule-input-container.drag-over {
  border-color: var(--accent) !important;
  box-shadow: 0 0 0 3px var(--accent-light), 0 8px 24px var(--accent-glow) !important;
  transform: translateY(-1px);
}

/* ── 主滚动视口 ── */
.ai-scroll-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  /* 不要写 scroll-behavior:smooth：scrollToBottom / 流式贴底靠直接赋值 scrollTop，
     CSS smooth 会把「立刻贴底」变成一段动画，每个 token 都重启一次，永远追不上内容。
     需要平滑的锚点跳转已在 jumpToTurn 里显式 scrollTo({behavior:'smooth'})。 */
  position: relative;
}

/* ── 空态：Gemini 风格纯粹极简居中看板 ── */
.ai-clean-hero {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px 24px 80px;
  min-height: 100%;
}

.ai-clean-hero-box {
  width: 100%;
  max-width: 680px;
  display: flex;
  flex-direction: column;
  align-items: center;
}

/* 人本自然问候排印（对齐 Gemini 主视觉） */
.ai-hero-header {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  margin-bottom: 28px;
}

.ai-hero-headline {
  font-size:var(--fs-3xl);
  font-weight: 700;
  letter-spacing: -0.025em;
  color: var(--text);
  margin: 0;
  font-family: var(--font-display, inherit);
  line-height: 1.25;
}

@media (max-width: 640px) {
  .ai-hero-headline {
    font-size: 1.375rem;
    letter-spacing: -0.015em;
  }
}

/* 附件条 */
.ai-attachments-pill-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 4px 6px 8px;
}

.ai-attach-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 6px;
  background: var(--surface-hover);
  border: 1px solid var(--border-light);
  font-size:var(--fs-xs);
  color: var(--text);
}

.ai-attach-pill .pill-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
}

.ai-attach-pill .pill-file-icon,
.ai-attach-pill .pill-cat-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--accent);
}

.ai-attach-pill.cat .pill-dot {
  display: none;
}

.ai-attach-pill .pill-file-icon svg,
.ai-attach-pill .pill-cat-icon svg {
  width: 12px;
  height: 12px;
  display: block;
}

.ai-attach-pill .pill-close {
  background: transparent;
  border: none;
  display: inline-flex;
  color: var(--text-muted);
  cursor: pointer;
  padding: 3px;
  margin-right: -3px;
}
.ai-attach-pill .pill-close :deep(svg) {
  width: 11px;
  height: 11px;
}

/* ── 最近会话轻量悬浮底座（严格单行，保留续聊能力，绝不占据主舞台） ── */
.ai-hero-recent-shelf {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  margin-top: 32px;
  padding: 0 12px;
  width: 100%;
  max-width: 680px;
  box-sizing: border-box;
}

.recent-shelf-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size:var(--fs-2xs);
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--text-muted);
  opacity: 0.8;
  white-space: nowrap;
  flex-shrink: 0;
  user-select: none;
}

.recent-shelf-label svg {
  opacity: 0.75;
  flex-shrink: 0;
}

.recent-shelf-pills {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 6px;
  min-width: 0;
}

.recent-shelf-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 11px;
  border-radius: var(--radius-full);
  background: transparent;
  border: 1px solid var(--border-light);
  color: var(--text-muted);
  font-size:var(--fs-xs);
  cursor: pointer;
  transition: all 0.16s ease;
  max-width: 220px;
  min-width: 0;
  flex-shrink: 1;
  white-space: nowrap;
}

.recent-shelf-item:hover {
  background: var(--surface-hover);
  color: var(--text);
  border-color: var(--border);
  transform: translateY(-1px);
}

.recent-shelf-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ── 对话态：多轮流（顶部留出常驻会话顶栏的高度，静止时正文不钻到雾化层下） ── */
.ai-dialogue-stream-wrap {
  width: 100%;
  max-width: 760px;
  margin: 0 auto;
  padding: 58px 20px 120px;
  flex: 1;
}

/* 顶栏随会话态淡入淡出（首条消息发出后出现，新对话回空态时消失） */
.conv-header-in-enter-active,
.conv-header-in-leave-active {
  transition: opacity 0.2s ease;
}
.conv-header-in-enter-from,
.conv-header-in-leave-to {
  opacity: 0;
}

.ai-dock-floating-container {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  padding: 10px 20px 20px;
  background: linear-gradient(to top, var(--bg) 70%, transparent);
  pointer-events: none;
  z-index: 15;
}

.ai-capsule-input-container.dock-capsule {
  max-width: 760px;
  margin: 0 auto;
  pointer-events: auto;
  backdrop-filter: blur(16px);
}

.recent-shelf-item.recent-shelf-all-btn {
  background: var(--surface-hover);
  border-color: var(--border-light);
  color: var(--text);
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  padding: 4px 10px;
}

.recent-shelf-item.recent-shelf-all-btn:hover {
  background: var(--accent-light, rgba(66, 133, 244, 0.1));
  border-color: var(--accent);
  color: var(--accent);
}

.shelf-count-tag {
  font-size:var(--fs-2xs);
  background: var(--surface);
  color: var(--text-muted);
  padding: 1px 5px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border-light);
  line-height: 1.1;
}

@media (max-width: 768px) {
  .ai-clean-hero {
    padding: 20px 14px 60px;
  }
  .ai-dialogue-stream-wrap {
    /* 移动端雾化顶栏高 44px + 12px 呼吸距 = 56px（桌面 46+12=58 同步放大约
       1.2 倍）：此前只让 52px，首条消息上沿会钻进顶栏雾层底下（审计 #11） */
    padding: 56px 12px 110px;
  }
  .ai-dock-floating-container {
    padding: 6px 12px 14px;
  }
}
</style>
