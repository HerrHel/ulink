<template>
        <!-- 初始空态：淡雅、温和、轻量的文字引导 -->
        <div v-if="chatTurns.length === 0" class="chat-empty-state">
          <div class="chat-empty-inner">
            <svg class="chat-empty-sparkle" viewBox="0 0 24 24" width="26" height="26" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="5" width="18" height="14" rx="5.5" stroke="var(--brand-logo-blue, currentColor)"/>
              <path class="chat-empty-eyes" d="M9 10.5v2.5M15 10.5v2.5" stroke="var(--brand-logo-green, currentColor)" />
            </svg>
            <p class="chat-empty-lead">{{ t('ai.emptyLead') }}</p>
            <p class="chat-empty-sub">{{ t('ai.emptySub') }}</p>
            <!-- 2026-11-14 审计 #19：情境感知提示胶囊。数据（dynamicQuickHints）、
                 quickFill 事件、CSS 样式一直都在，唯独迁移到 ChatStream 后模板没接回，
                 导致功能对用户不可见、测试被 it.skip 掩盖。补回渲染。 -->
            <div v-if="dynamicQuickHints && dynamicQuickHints.length" class="chat-hint-list">
              <button
                v-for="(hint, i) in dynamicQuickHints"
                :key="i"
                type="button"
                class="hint-text-btn"
                @click="controller.quickFill(hint.query)"
              >
                <span class="hint-pill-icon" aria-hidden="true">✦</span>{{ hint.label }}
              </button>
            </div>

          </div>
        </div>

        <!-- 对话流 (具备无障碍 live region 广播标准) -->
        <div
          class="chat-flow-list"
          role="log"
          aria-live="polite"
          aria-atomic="false"
          :aria-label="t('ai.chatLogLabel')"
        >
          <div
            v-for="(turn, tIdx) in chatTurns"
            :key="turn.id"
            class="chat-turn-item"
            :class="`turn-${turn.role}`"
            :data-turn-id="turn.role === 'user' ? turn.id : undefined"
          >
            <!-- 用户消息：轻量气泡与微操作栏（复制 / 撤回） -->
            <ChatUserTurn
              v-if="turn.role === 'user'"
              :turn="turn"
              :copied-action-key="copiedActionKey"
              :controller="controller"
            />

            <!-- 助手回复 -->
            <div v-else class="chat-assistant-wrap">
              <!-- 初始思考等待：当尚无任何思考和内容流出时，展示三点呼吸动效 -->
              <div v-if="turn.loading && !turn.reasoning && !turn.content" class="chat-thinking-pulse">
                <span class="thinking-dot dot-1"></span>
                <span class="thinking-dot dot-2"></span>
                <span class="thinking-dot dot-3"></span>
                <span class="thinking-label">{{ turn._progressText || loadingText }}</span>
              </div>

              <!-- 回复内容、思考过程与候选卡片 -->
              <div v-else class="chat-reply-body">
                <!-- 深度思考过程折叠条 (Thinking Process) -->
                <ChatThinkingBox v-if="turn.reasoning" :turn="turn" :controller="controller" />

                <!-- 工具执行轨迹折叠条 (Tool Execution Trace) -->
                <ChatTraceBox v-if="turn.steps?.length" :turn="turn" :controller="controller" />

                <!-- 核心回复流：正文与随文嵌入卡片图文交融 -->
                <div v-if="turn.content || turn.candidates?.length" class="chat-reply-flow-wrap">
                  <div class="chat-flow-content">
                    <!-- 每轮只算一次分段（模板里多处要用） -->
                    <template v-for="(segs, gIdx) in [controller.getTurnSegments(turn)]" :key="gIdx">
                    <template v-for="(seg, sIdx) in segs" :key="sIdx">
                      <div
                        v-if="seg.type === 'text'"
                        class="chat-flow-text"
                      >
                        <span v-html="seg.html"></span>
                        <span
                          v-if="turn.loading && !turn.isThinking && sIdx === segs.length - 1"
                          class="chat-typing-cursor"
                          aria-hidden="true"
                        ></span>
                      </div>
                      <!-- 卡片块还在流式输出：先占住一张卡的高度，闭合后原位换成真卡，后文不被推动 -->
                      <div
                        v-else-if="seg.type === 'card-pending'"
                        class="chat-flow-card-row chat-flow-card-pending"
                        role="status"
                        :aria-label="t('ai.cardPending')"
                      >
                        <span class="card-pending-logo" aria-hidden="true"></span>
                        <span class="card-pending-lines" aria-hidden="true"><span></span><span></span></span>
                      </div>
                      <template v-else-if="seg.type === 'card'">
                        <!-- 正文里没提到的卡片收在末尾，前面加一行小标题与正文分开 -->
                        <div
                          v-if="seg.trailing && !(segs[sIdx - 1]?.type === 'card' && (segs[sIdx - 1] as { trailing?: boolean }).trailing)"
                          class="chat-flow-related-label"
                        >{{ t('ai.relatedSites') }}</div>
                        <div
                          class="chat-flow-card-row"
                          :class="{ 'is-compact': seg.compact }"
                        >
                          <AiInlineCard :candidate="seg.candidate" :compact="seg.compact" />
                        </div>
                      </template>
                    </template>
                    </template>
                  </div>

                  <!-- 消息尾部：当含有未存入的候选卡片时，在底部收敛呈现一键全部存入 -->
                  <div v-if="controller.hasUnaddedInTurn(turn) && !turn.loading" class="chat-flow-footer-actions">
                    <button class="chat-batch-add-btn" @click="controller.addAllInTurn(turn)">
                      <span class="batch-add-icon" aria-hidden="true" v-html="I.plus"></span>
                      <span>{{ t('ai.addAllDirect') }}</span>
                    </button>
                  </div>

                  <!-- 消息尾部操作行（正文后）：知识沉淀（存为笔记/定位）与消息操作（复制等） -->
                  <ChatReplyFooter
                    v-if="!turn.loading && (turn.content || turn.candidates?.length)"
                    :turn="turn"
                    :copied-action-key="copiedActionKey"
                    :controller="controller"
                  />
                </div>

                <!-- AI 生成内容显式标识：《人工智能生成合成内容标识办法》(2025-09-01 施行)
                     要求对生成内容添加可感知提示，此处常显、不随 hover 隐藏 -->
                <div v-if="turn.content && !turn.loading" class="ai-gen-notice">
                  {{ t('ai.generatedNotice') }}
                </div>

                <!-- 交互行动卡片 (Actionable Artifact / Generative UI) -->
                <ChatDraftDiff
                  v-if="turn.actionCard && turn.actionCard.type === 'draft_diff'"
                  :card="turn.actionCard"
                  @toggle-item-selection="(id) => controller.toggleDiffItemSelection(turn.actionCard!, id)"
                  @toggle-select-all="() => controller.toggleSelectAllDiffItems(turn.actionCard!)"
                  @apply-diff="() => controller.handleActionCardClick(turn.actionCard!, turn)"
                />
                <ChatDagPlan
                  v-else-if="turn.actionCard && turn.actionCard.type === 'dag_plan'"
                  :card="turn.actionCard"
                  @execute-all="() => controller.handleActionCardClick(turn.actionCard!, turn)"
                  @execute-step="(stepId) => controller.runSingleDagStep(turn.actionCard!, stepId)"
                />
                <ChatActionCard v-else-if="turn.actionCard" :turn="turn" :controller="controller" />

                <!-- 预判快捷小按钮 (Smart Quick-Action / Follow-up Pills) -->
                <div
                  v-if="canShowSuggestedReplies(turn, tIdx)"
                  class="chat-suggested-replies"
                >
                  <button
                    v-for="(reply, rIdx) in turn.suggestedReplies"
                    :key="rIdx"
                    type="button"
                    class="suggested-reply-pill"
                    :class="{ 'is-primary': rIdx === 0 && (reply.includes('执行') || reply.includes('确认') || reply.includes('加入收藏')) }"
                    @click="controller.applySuggestedReply(reply, turn)"
                  >
                    {{ reply }}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
</template>

<script setup lang="ts">
// 中部对话流：初始空态 + 对话轮次流（自 DetailPanel.vue 模板抽取，行为零变化）
// 逐轮子块拆在 ./stream/：用户消息 / 思考折叠 / 工具轨迹 / 回复尾部 / 通用行动卡片
// 纯渲染组件：数据走 props，展示查询与交互命令统一走 controller（契约见 chatStreamController.ts）
import type { ChatTurn } from '../../lib/ai/chatSessions.js'
import type { ChatStreamController, QuickHint } from './chatStreamController.js'
import { useI18n } from '../../i18n/index.js'
import { I } from '../../config/icons.js'
import AiInlineCard from '../cards/AiInlineCard.vue'
import { defineAsyncComponent } from 'vue'
const ChatDraftDiff = defineAsyncComponent(() => import('./ChatDraftDiff.vue'))
import ChatDagPlan from './ChatDagPlan.vue'
import ChatUserTurn from './stream/ChatUserTurn.vue'
import ChatThinkingBox from './stream/ChatThinkingBox.vue'
import ChatTraceBox from './stream/ChatTraceBox.vue'
import ChatReplyFooter from './stream/ChatReplyFooter.vue'
import ChatActionCard from './stream/ChatActionCard.vue'

defineOptions({ name: 'ChatStream' })

const props = defineProps<{
  /** 对话轮次列表（响应式代理；折叠态等字段由 controller 命令直接改写） */
  chatTurns: ChatTurn[]
  /** 空态快捷提示项 */
  dynamicQuickHints: QuickHint[]
  /** 复制成功态 key（user-<id> / asst-<id>） */
  copiedActionKey: string | null
  /** 加载态提示文案（已由父侧 t() 渲染） */
  loadingText: string
  /**
   * 展示查询 + 交互命令（稳定引用，宿主经 createChatStreamController 创建一次）。
   * 模板里一律写 `controller.xxx(...)`，不要在 script 里解构缓存：查询函数的依赖靠渲染期调用收集。
   */
  controller: ChatStreamController
}>()

const { t } = useI18n()

/**
 * 判定当前轮次的预判快捷小按钮是否应展示：
 * 1. 本轮包含 suggestedReplies 且不处于 loading 态；
 * 2. 且本轮之后尚未有任何后续用户提问或更新的助手回复（若用户已输入新消息，历史预判立即隐去）。
 */
function canShowSuggestedReplies(turn: ChatTurn, tIdx: number): boolean {
  if (!turn.suggestedReplies || turn.suggestedReplies.length === 0 || turn.loading) return false
  for (let i = tIdx + 1; i < props.chatTurns.length; i++) {
    const nextTurn = props.chatTurns[i]
    if (nextTurn.role === 'user' || nextTurn.role === 'assistant') {
      return false
    }
  }
  return true
}
</script>
<style scoped>
/* 空态：淡雅、温和、纸质极客感引导（对齐 AI 工作台纯净居中布局） */
.chat-empty-state {
  height: 100%;
  min-height: 240px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px 20px;
  text-align: center;
}

.chat-empty-inner {
  display: flex;
  flex-direction: column;
  align-items: center;
  max-width: 320px;
}

.chat-empty-sparkle {
  display: block;
  margin-bottom: 12px;
  opacity: 0.9;
}

.chat-empty-lead {
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
  margin: 0 0 8px 0;
  letter-spacing: -0.2px;
  line-height: 1.4;
}

.chat-empty-sub {
  font-size:var(--fs-xs);
  color: var(--text-muted);
  line-height: 1.6;
  margin: 0;
}

.chat-hint-list {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
  max-width: 300px;
}

.hint-dot {
  display: none;
}

/* 提示胶囊：与主站卡片 Tag 质感一致，拥有立体悬浮微光感 */
.hint-text-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 500;
  padding: 4px 10px;
  cursor: pointer;
  border-radius: 9999px;
  box-shadow: var(--shadow-xs);
  transition: all 0.16s cubic-bezier(0.16, 1, 0.3, 1);
  letter-spacing: -0.1px;
  line-height: 1.3;
}

.hint-pill-icon {
  color: var(--accent);
  opacity: 0.75;
  flex-shrink: 0;
  transition: transform 0.14s ease, opacity 0.14s ease;
}

.hint-text-btn:hover {
  color: var(--accent);
  background: var(--surface-hover);
  border-color: var(--accent);
  transform: translateY(-1px);
  box-shadow: 0 2px 8px var(--accent-glow);
}

.hint-text-btn:hover .hint-pill-icon {
  opacity: 1;
  transform: translateX(1px);
}

.hint-text-btn:active {
  transform: translateY(0) scale(0.97);
}

:global([data-theme="dark"]) .hint-text-btn {
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: 0 1px 0 0 rgba(255, 255, 255, 0.05) inset;
}

:global([data-theme="dark"]) .hint-text-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
  background: var(--surface-hover);
  box-shadow: 0 0 0 1px var(--accent-glow), 0 4px 12px rgba(0, 0, 0, 0.35);
}

/* 对话流 */
.chat-flow-list {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.chat-turn-item {
  display: flex;
  flex-direction: column;
  gap: 5px;
  /* 锚点跳转时让出 sticky 会话顶栏的高度，避免目标消息被压在栏下 */
  scroll-margin-top: 72px;
  animation: chat-fade-in-up 0.2s cubic-bezier(0.16, 1, 0.3, 1);
}

@keyframes chat-fade-in-up {
  from {
    opacity: 0;
    transform: translateY(4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}



.chat-assistant-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
}

/* 助手复制按钮在 ChatReplyFooter 内，悬停整条回复时浮现（跨组件需 :deep） */
.chat-assistant-wrap:hover :deep(.asst-actions),
.chat-assistant-wrap:focus-within :deep(.asst-actions) {
  opacity: 1;
}

/* 思考状态：极简微动效三点 */
.chat-thinking-pulse {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 8px 2px;
}

.thinking-dot {
  width: 4.5px;
  height: 4.5px;
  border-radius: 50%;
  background: var(--accent);
  animation: dot-pulse 1.2s infinite ease-in-out;
}
.dot-1 { animation-delay: 0s; }
.dot-2 { animation-delay: 0.2s; }
.dot-3 { animation-delay: 0.3s; }

@keyframes dot-pulse {
  0%, 80%, 100% { opacity: 0.2; transform: scale(0.85); }
  40% { opacity: 1; transform: scale(1.15); }
}

.thinking-label {
  font-size: 11px;
  color: var(--text-muted);
  margin-left: 4px;
}

/* 正文流式打字机竖线光标 */
.chat-typing-cursor {
  display: inline-block;
  width: 2px;
  height: 12px;
  margin-left: 2px;
  vertical-align: -1px;
  background-color: var(--accent);
  border-radius: 1px;
  animation: typing-blink 0.8s infinite;
}

@keyframes typing-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0; }
}

.ai-gen-notice {
  margin-top: 6px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-muted);
  opacity: 0.75;
  user-select: none;
}
.chat-reply-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/* 核心回复流：正文与随文嵌入卡片图文交融 */
.chat-reply-flow-wrap {
  position: relative;
  font-size:var(--fs-sm);
  color: var(--text);
  padding: 0 1px;
}


.chat-flow-content {
  display: flex;
  flex-direction: column;
  gap: 4px;
  word-break: break-word;
  line-height: 1.68;
}

.chat-flow-text {
  font-size:var(--fs-sm);
  color: var(--text);
  letter-spacing: -0.01em;
}

.chat-flow-text :deep(.chat-flow-heading) {
  margin: 12px 0 5px;
  font-size:var(--fs-sm);
  font-weight: 600;
  color: var(--text);
  letter-spacing: -0.02em;
}

.chat-flow-text :deep(.chat-flow-para) {
  margin: 4px 0 10px;
  line-height: 1.68;
  color: var(--text);
}

.chat-flow-text :deep(strong) {
  font-weight: 600;
  color: var(--text);
}

.chat-flow-text :deep(.chat-flow-code) {
  font-family: var(--font-mono, monospace);
  font-size:var(--fs-2xs);
  padding: 2px 5px;
  border-radius: var(--radius-xs, 4px);
  background: var(--surface-hover);
  border: 1px solid var(--border-light);
  color: var(--accent);
}

:global([data-theme="dark"]) .chat-flow-text :deep(.chat-flow-code) {
  background: var(--surface-hover);
  border-color: var(--border);
  box-shadow: 0 1px 0 0 rgba(255, 255, 255, 0.05) inset;
}

.chat-flow-text :deep(.chat-flow-list) {
  margin: 4px 0 8px;
  padding-left: 1.6em;
  /* 全局样式重置去掉了列表符号，这里要恢复 */
  list-style: disc;
  line-height: 1.65;
}

.chat-flow-text :deep(.chat-flow-list .chat-flow-list) {
  margin: 2px 0;
}

.chat-flow-text :deep(.chat-flow-ol) {
  list-style: decimal;
}

.chat-flow-text :deep(.chat-flow-list li::marker) {
  color: var(--text-muted);
}

/* 代码块：整块底色，长行横向滚动；里面的 code 不再套行内代码的小框 */
.chat-flow-text :deep(.chat-flow-pre) {
  margin: 8px 0 12px;
  padding: 10px 12px;
  overflow-x: auto;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm, 6px);
  background: var(--surface-hover);
}

.chat-flow-text :deep(.chat-flow-pre .chat-flow-code) {
  padding: 0;
  border: 0;
  background: none;
  box-shadow: none;
  color: var(--text);
  line-height: 1.6;
}

.chat-flow-text :deep(.chat-flow-list li) {
  margin-bottom: 4px;
}

.chat-flow-text :deep(.chat-flow-quote) {
  margin: 6px 0 10px;
  padding: 2px 0 2px 12px;
  border-left: 3px solid var(--border);
  line-height: 1.65;
  color: var(--text-muted);
}

.chat-flow-text :deep(.chat-flow-hr) {
  margin: 14px 0;
  border: 0;
  border-top: 1px solid var(--border);
}

.chat-flow-text :deep(.chat-flow-link) {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 3px;
  word-break: break-all;
  transition: opacity 0.15s ease;
}

.chat-flow-text :deep(.chat-flow-link:hover) {
  opacity: 0.8;
}

/* 对话流内 Markdown 表格 (自适应横向滚动、细边框与杂志级排版) */
.chat-flow-text :deep(.chat-flow-table-wrap) {
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
  margin: 10px 0 12px;
  border-radius: var(--radius-sm, 6px);
  border: 1px solid var(--border);
  background: var(--surface);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.02);
  scrollbar-width: thin;
  -webkit-overflow-scrolling: touch;
}

.chat-flow-text :deep(.chat-flow-table) {
  width: 100%;
  min-width: 100%;
  border-collapse: collapse;
  font-size:var(--fs-xs);
  line-height: 1.55;
  text-align: left;
}

.chat-flow-text :deep(.chat-flow-table thead) {
  background: var(--surface-hover);
  border-bottom: 1px solid var(--border);
}

.chat-flow-text :deep(.chat-flow-th) {
  padding: 8px 12px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  letter-spacing: -0.01em;
  border-right: 1px solid var(--border-light);
}

.chat-flow-text :deep(.chat-flow-th:last-child) {
  border-right: none;
}

.chat-flow-text :deep(.chat-flow-td) {
  padding: 8px 12px;
  color: var(--text);
  border-top: 1px solid var(--border-light);
  border-right: 1px solid var(--border-light);
  word-break: break-word;
}

.chat-flow-text :deep(.chat-flow-td:last-child) {
  border-right: none;
}

.chat-flow-text :deep(.chat-flow-table tbody tr:first-child .chat-flow-td) {
  border-top: none;
}

.chat-flow-text :deep(.chat-flow-table tbody tr:nth-child(even)) {
  background: rgba(0, 0, 0, 0.018);
}

:global([data-theme="dark"]) .chat-flow-text :deep(.chat-flow-table tbody tr:nth-child(even)) {
  background: rgba(255, 255, 255, 0.025);
}

.chat-flow-text :deep(.chat-flow-th.align-center),
.chat-flow-text :deep(.chat-flow-td.align-center) {
  text-align: center;
}

.chat-flow-text :deep(.chat-flow-th.align-right),
.chat-flow-text :deep(.chat-flow-td.align-right) {
  text-align: right;
}

.chat-flow-card-row {
  margin: 6px 0 8px;
  min-height: 48px;
  contain: layout;
  /* 卡片出现时轻淡入（只动透明度，不改高度：高度已由占位撑好） */
  animation: chatCardIn 0.22s ease both;
}
@keyframes chatCardIn {
  from { opacity: 0; }
  to { opacity: 1; }
}
.chat-flow-card-row.is-compact {
  min-height: 0;
  margin: 2px 0 6px;
}

/* 卡片生成中的占位：与真卡外框完全同高（行外边距 6/8 + 卡片自身上下 6px 外边距 + 58px 卡高），
   闭合换成真卡时后文一像素都不动；形状是卡片的灰色剪影 */
.chat-flow-card-pending {
  display: flex;
  align-items: center;
  gap: 10px;
  box-sizing: border-box;
  height: 58px;
  margin: 12px 0 14px;
  padding: 8px 12px;
  border: 1px dashed var(--border);
  border-radius: var(--radius-base, 8px);
}
.card-pending-logo {
  width: 28px;
  height: 28px;
  border-radius: var(--radius-sm);
  background: var(--surface-hover);
}
.card-pending-lines {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 1;
}
.card-pending-lines > span {
  display: block;
  height: 8px;
  border-radius: var(--radius-full);
  background: var(--surface-hover);
  animation: cardPendingPulse 1.2s ease-in-out infinite alternate;
}
.card-pending-lines > span:first-child { width: 38%; }
.card-pending-lines > span:last-child { width: 22%; }
@keyframes cardPendingPulse {
  from { opacity: 0.55; }
  to { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .chat-flow-card-row,
  .card-pending-lines > span { animation: none; }
}

.chat-flow-related-label {
  margin: 14px 0 2px;
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--text-muted);
}

.chat-flow-footer-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--border-light);
}

.chat-batch-add-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  font-size: 11px;
  font-weight: 600;
  color: var(--accent);
  background: var(--accent-light);
  border: 1px solid transparent;
  border-radius: var(--radius-xs, 4px);
  cursor: pointer;
  transition: all 0.15s cubic-bezier(0.16, 1, 0.3, 1);
}

.chat-batch-add-btn:hover {
  background: var(--accent);
  color: #ffffff;
  transform: translateY(-1px);
}

.chat-batch-add-btn:active {
  transform: translateY(0) scale(0.97);
}

.batch-add-icon :deep(svg) {
  width: 11px;
  height: 11px;
}





/* ── 管家预判快捷小按钮 (Smart Quick-Action / Follow-up Pills) ── */
.chat-suggested-replies {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
  padding-top: 6px;
}

.suggested-reply-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border-radius: 14px;
  font-size:var(--fs-2xs);
  font-weight: 500;
  line-height: 1.3;
  color: var(--text-secondary, var(--text));
  background: var(--surface-hover);
  border: 1px solid var(--border-light);
  cursor: pointer;
  transition: all 0.15s cubic-bezier(0.4, 0, 0.2, 1);
  user-select: none;
}

.suggested-reply-pill:hover {
  background: color-mix(in srgb, var(--accent) 8%, var(--surface));
  border-color: var(--accent);
  color: var(--accent);
  transform: translateY(-1px);
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.06);
}

.suggested-reply-pill:active {
  transform: translateY(0) scale(0.97);
}

.suggested-reply-pill.is-primary {
  background: color-mix(in srgb, var(--accent) 12%, var(--surface));
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}

.suggested-reply-pill.is-primary:hover {
  background: var(--accent);
  color: #fff;
  border-color: var(--accent);
  box-shadow: 0 3px 8px color-mix(in srgb, var(--accent) 30%, transparent);
}
</style>
