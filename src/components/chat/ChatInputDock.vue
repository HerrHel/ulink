<template>
  <!-- 底部常驻：单一精致对话框（集成斜杠联想、卡片附件、多模态文件附件与停止生成） -->
  <div
    class="chat-input-dock"
    @dragover.prevent="onDockDragOver"
    @dragleave.prevent="onDockDragLeave"
    @drop.prevent="onDockDrop"
    :class="{ 'dock-drag-over': isDockDragOver }"
  >
    <!-- 斜杠指令补全浮层（保留在输入框上方定位） -->
    <ChatSlashSuggest
      v-if="showSlash && slashItems.length > 0"
      :items="slashItems"
      :active-index="_activeIndex"
      @apply="(cmd) => emit('applySlash', cmd)"
    />

    <!-- 统一精致输入卡片容器：顶部输入区 + 底部工具栏 -->
    <div
      class="chat-input-wrapper"
      :class="{ focused: focused, 'drag-active': isDockDragOver }"
    >
      <!-- 拖拽附加的卡片、笔记与多模态附件胶囊条（内置于输入容器顶部） -->
      <ChatAttachmentTray v-if="hasAttachments" :attached-cards-list="attachedCardsList" />

      <!-- 上半部分：纯文本多行输入区 -->
      <div class="chat-input-main">
        <textarea
          :ref="bindTa"
          v-model="query"
          class="chat-textarea"
          :placeholder="hasAttachments ? t('ai.attachedInputPlaceholder') : rotatingPlaceholder"
          rows="1"
          @focus="focused = true"
          @blur="focused = false"
          @keydown="emit('taKeydown', $event)"
          @paste="handlePaste"
          @input="emit('adjustHeight')"
        ></textarea>
      </div>

      <!-- 下半部分：工具与发送按钮工具栏 -->
      <div class="chat-input-toolbar">
        <div class="toolbar-left">
          <!-- 附件选择按钮（+ 按钮，与截图一致） -->
          <button
            type="button"
            class="chat-tool-btn chat-attach-btn"
            :title="t('ai.attachFile')"
            :aria-label="t('ai.attachFile')"
            @click="triggerFileInput"
          >
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <input
            ref="fileInputRef"
            type="file"
            multiple
            accept="image/*,video/*,audio/*,.mp3,.m4a,.wav,.aac,.pdf,.doc,.docx,.md,.json,.csv,.txt"
            style="display: none;"
            @change="handleFileInputChange"
          />


          <!-- 智能管家状态徽标（与截图中的左下角模型标签完全一致） -->
          <div class="toolbar-model-pill" :title="isZh ? '与链全能资产管家 Agent' : 'ULink Agent'">
            <span class="model-pill-dot"></span>
            <span class="model-pill-text">ULink Agent</span>
          </div>
        </div>

        <div class="toolbar-right">
          <!-- 停止生成 / 发送按钮（圆形操作大按钮，与截图完全一致） -->
          <button
            v-if="aiLoading"
            class="chat-send-btn stop active"
            @click="emit('stop')"
            :title="t('ai.stopGenerating')"
            :aria-label="t('ai.stopGenerating')"
          >
            <span class="stop-square"></span>
          </button>
          <button
            v-else
            class="chat-send-btn round-send-btn"
            :class="{ active: !!query.trim() || hasAttachments }"
            :disabled="!query.trim() && !hasAttachments"
            @click="emit('submit')"
            :title="t('ai.searchAction') + ' (Enter)'"
            :aria-label="t('ai.searchAction')"
          >
            <!-- 贴合截图的清晰箭头图标 -->
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
              <path d="M5 12h14M12 5l7 7-7 7" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 右侧 AI 栏（DetailPanel）底部常驻输入框：斜杠联想 + 附件托盘 + 多行输入 + 工具栏。
 * 子块：ChatSlashSuggest（联想浮层）、ChatAttachmentTray（附件托盘）；剪贴板取文件见 lib/ai/attachmentMeta.ts。
 */
import { ref, computed, type Ref } from 'vue'
import { useI18n } from '../../i18n/index.js'
import { useUIStore } from '../../stores/ui.js'
import { attachFilesToAi } from '../../lib/ai/attachFiles.js'
import { extractClipboardFiles, type DockCard } from '../../lib/ai/attachmentMeta.js'
import { useRotatingPlaceholder } from '../../composables/ui/useRotatingPlaceholder.js'
import ChatSlashSuggest, { type SlashItem } from './ChatSlashSuggest.vue'
import ChatAttachmentTray from './ChatAttachmentTray.vue'

defineOptions({ name: 'ChatInputDock' })

const props = defineProps<{
  attachedCardsList: DockCard[]
  slashItems: SlashItem[]
  showSlash: boolean
  aiLoading: boolean
  textareaRef: Ref<HTMLTextAreaElement | null>
}>()

const query = defineModel<string>('query', { required: true })
const focused = defineModel<boolean>('focused', { required: true })
const _activeIndex = defineModel<number>('activeIndex', { required: true })

const emit = defineEmits<{
  applySlash: [cmd: string]
  submit: []
  stop: []
  taKeydown: [e: KeyboardEvent]
  adjustHeight: []
}>()

const { t, locale } = useI18n()
const isZh = computed(() => locale.value.startsWith('zh'))
const ui = useUIStore()

const hasAttachments = computed(() => props.attachedCardsList.length > 0 || ui.aiAttachedFiles.length > 0)

const hasInputContent = computed(() => Boolean(query.value && query.value.trim()))
const { currentPlaceholder: rotatingPlaceholder } = useRotatingPlaceholder({
  enabled: computed(() => ui.panels.detail && ui.activeView !== 'ai'),
  isFocused: focused,
  hasContent: hasInputContent,
})

// ── 文件选择与附件上传 ──
const fileInputRef = ref<HTMLInputElement | null>(null)

function triggerFileInput() {
  fileInputRef.value?.click()
}

async function handleFileInputChange(e: Event) {
  const input = e.target as HTMLInputElement
  if (input.files) await attachFilesToAi(input.files)
  input.value = ''
}

// ── 剪贴板直接粘贴图片或文件 ──
async function handlePaste(e: ClipboardEvent) {
  const clipboardData = e.clipboardData
  if (!clipboardData) return
  const files = extractClipboardFiles(clipboardData)
  if (files.length === 0) return
  // 纯粘贴文件或图片时阻止默认行为，避免输入框里出现 [object File] 等异常占位
  if (!clipboardData.getData('text/plain')) e.preventDefault()
  await attachFilesToAi(files)
}

// ── 拖拽文件到输入区域释放 ──
const isDockDragOver = ref(false)

function onDockDragOver(e: DragEvent) {
  if (e.dataTransfer?.types?.includes('Files')) {
    isDockDragOver.value = true
  }
}

function onDockDragLeave() {
  isDockDragOver.value = false
}

/**
 * 只复位高亮，不在这里解析文件：输入框位于右侧 AI 栏（DetailPanel）内，drop 事件会冒泡到
 * 面板的 onPanelDrop 统一处理；两处都解析会让同一文件被添加两次（附件 id 随机，去重拦不住）。
 */
function onDockDrop() {
  isDockDragOver.value = false
}

/** 函数 ref：把 textarea 元素写回父组件共享的 ref（useChatPanelDom / useChatInputInteraction 依赖它） */
function bindTa(el: unknown) {
  // 与父组件共享同一 ref 对象是刻意设计（父侧直接读写该 ref），并非修改 props 本身
  // eslint-disable-next-line vue/no-mutating-props
  props.textareaRef.value = el as HTMLTextAreaElement | null
}
</script>

<style scoped>
/* 底部精致常驻 Dock */
.chat-input-dock {
  position: relative;
  flex-shrink: 0;
  padding: 8px 12px 12px;
  background: var(--surface);
  border-top: 1px solid var(--border-light);
  box-shadow: 0 -4px 16px -2px rgba(44, 40, 36, 0.03);
  min-width: 0 !important;
  box-sizing: border-box;
}

:global([data-theme="dark"]) .chat-input-dock {
  background: var(--surface);
  border-top: 1px solid var(--border);
  box-shadow: 0 -6px 20px -2px rgba(0, 0, 0, 0.45), 0 1px 0 0 rgba(255, 255, 255, 0.05) inset;
}

/* 统一输入容器：舒适两段式设计（上纯文本输入，下工具栏） */
.chat-input-wrapper {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--bg);
  padding: 8px 10px 8px 12px;
  box-shadow: inset 0 1px 2px rgba(44, 40, 36, 0.03);
  transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  min-width: 0;
  box-sizing: border-box;
}

:global([data-theme="dark"]) .chat-input-wrapper {
  background: var(--bg-alt);
  border: 1px solid var(--border);
  box-shadow: inset 0 1px 3px rgba(0, 0, 0, 0.4), 0 1px 0 0 rgba(255, 255, 255, 0.05);
}

.chat-input-wrapper:hover {
  border-color: var(--border-hover);
}

.chat-input-wrapper:focus-within,
.chat-input-wrapper.focused {
  border-color: var(--accent);
  background: var(--surface);
  box-shadow: 0 0 0 2px var(--accent-light), 0 2px 8px -2px rgba(44, 40, 36, 0.06);
}

:global([data-theme="dark"]) .chat-input-wrapper:focus-within,
:global([data-theme="dark"]) .chat-input-wrapper.focused {
  border-color: var(--accent);
  background: var(--surface);
  box-shadow: 0 0 0 2px var(--accent-glow), 0 4px 16px rgba(0, 0, 0, 0.35);
}

.dock-drag-over,
.chat-input-wrapper.drag-active {
  border-color: var(--accent) !important;
  box-shadow: 0 0 0 2px var(--accent-light) !important;
  background: var(--surface) !important;
}

/* 主输入区域 */
.chat-input-main {
  width: 100%;
  flex: 1;
  display: flex;
}

.chat-textarea {
  width: 100%;
  height: 24px;
  min-height: 24px;
  max-height: 160px;
  border: none !important;
  background: transparent !important;
  padding: 0 !important;
  margin: 0 !important;
  font-family: var(--font-sans);
  font-size:var(--fs-sm);
  line-height: 24px;
  color: var(--text);
  resize: none;
  outline: none !important;
  box-shadow: none !important;
  -webkit-tap-highlight-color: transparent !important;
  overflow-y: hidden;
  overflow-x: hidden;
  box-sizing: border-box;
}

.chat-textarea:focus,
.chat-textarea:focus-visible {
  outline: none !important;
  box-shadow: none !important;
  border: none !important;
}

.chat-textarea::placeholder {
  color: var(--text-muted);
  opacity: 0.75;
  user-select: none;
}

/* 底部操作与工具栏 */
.chat-input-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 6px;
  padding-top: 0;
}

.toolbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
}

.toolbar-right {
  display: flex;
  align-items: center;
  gap: 6px;
}

/* 工具按钮（+ 附件添加等） */
.chat-tool-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  background: transparent;
  color: var(--text-muted);
  border-radius: var(--radius-sm, 6px);
  cursor: pointer;
  transition: all 0.16s cubic-bezier(0.16, 1, 0.3, 1);
  flex-shrink: 0;
  padding: 0;
}

.chat-tool-btn:hover {
  background: var(--surface-hover);
  color: var(--text);
  transform: scale(1.08);
}

.chat-tool-btn:active {
  transform: scale(0.95);
}

/* 智能管家微标签 (截图左下角模型标签) */
.toolbar-model-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2.5px 8px;
  background: var(--surface-hover);
  border: 1px solid var(--border-light);
  border-radius: 12px;
  font-size:var(--fs-2xs);
  font-weight: 500;
  color: var(--text-muted);
  cursor: default;
  user-select: none;
  transition: all 0.15s ease;
}

.toolbar-model-pill .model-pill-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--green);
}

:global([data-theme="dark"]) .toolbar-model-pill {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(255, 255, 255, 0.08);
}

/* 圆形发送与停止操作按钮 (截图右下角高亮圆按钮) */
.chat-send-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  background: var(--surface-hover);
  color: var(--text-muted);
  border-radius: 50%;
  cursor: pointer;
  transition: all 0.16s cubic-bezier(0.16, 1, 0.3, 1);
  flex-shrink: 0;
  padding: 0;
}

.chat-send-btn.active {
  background: var(--accent);
  color: #fff;
  box-shadow: 0 2px 8px rgba(37, 99, 235, 0.35);
}

.chat-send-btn.active:hover {
  background: #1d4ed8;
  transform: scale(1.08);
  box-shadow: 0 3px 12px rgba(37, 99, 235, 0.45);
}

.chat-send-btn:active {
  transform: scale(0.94);
}

.chat-send-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.chat-send-btn.stop {
  background: var(--accent);
  color: #fff;
  box-shadow: 0 2px 8px var(--accent-glow);
}

.stop-square {
  width: 8px;
  height: 8px;
  background: #fff;
  border-radius: 1.5px;
  display: block;
}

</style>
