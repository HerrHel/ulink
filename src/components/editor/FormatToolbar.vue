<template>
  <!-- A5-001：用响应式 mobile 布尔，禁止 v-if="isMobile" 把函数当真值永久挂桌面栏 -->
  <template v-if="mobile">
    <div class="mfb" :class="{ visible: isVisible }" :style="{ bottom: kbBottom + 'px' }"
         @mousedown.prevent>
      <button class="ft-btn" @click="toggle('bold')" :title="t('editor.bold')" v-html="icons.bold"></button>
      <button class="ft-btn" @click="toggle('underline')" :title="t('editor.underline')" v-html="icons.underline"></button>
      <button class="ft-btn" @click="toggle('h1')" :title="t('editor.h1')">H1</button>
      <button class="ft-btn" @click="toggle('h2')" :title="t('editor.h2')">H2</button>
      <button class="ft-btn" @click="toggle('h3')" :title="t('editor.h3')">H3</button>
      <span class="ft-sep"></span>
      <button class="ft-btn" @click="toggle('ol')" :title="t('editor.ol')" v-html="icons.ol"></button>
      <button class="ft-btn" @click="toggle('ul')" :title="t('editor.ul')" v-html="icons.ul"></button>
      <button class="ft-btn" @click="toggle('task')" :title="t('editor.taskList')" v-html="icons.taskList"></button>
      <span class="ft-sep"></span>
      <button ref="mfbColorBtnRef" class="ft-btn ft-color-btn" :class="{ active: !!state.color }"
              :style="state.color ? { '--ft-color': state.color } : {}"
              @click="toggleMfbPalette" :title="t('editor.textColor')" v-html="icons.textColor"></button>
      <template v-if="paletteOpen">
        <span class="ft-sep"></span>
        <button v-for="c in palette" :key="c.hex" class="mfb-color-dot"
                :class="{ active: c.hex === state.color }"
                :style="{ background: c.hex }" @click="applyColor(c.hex)"></button>
        <button class="mfb-color-reset" @click="applyColor('')">{{ t('toolbar.default') }}</button>
      </template>
      <span class="ft-sep"></span>
      <button class="ft-btn" :title="t('editor.insertImage')" @click="pickImage" v-html="icons.image"></button>
      <button class="ft-btn ft-ai-btn" :title="t('editor.aiAsk')" @click="askAiAboutSelection">
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="m12 3 1.912 5.885a2 2 0 0 0 1.272 1.272L21 12l-5.816 1.843a2 2 0 0 0-1.272 1.272L12 21l-1.912-5.885a2 2 0 0 0-1.272-1.272L3 12l5.816-1.843a2 2 0 0 0 1.272-1.272L12 3z" />
        </svg>
      </button>
    </div>
  </template>
  <div v-else class="format-toolbar" ref="toolbarRef" @mousedown.prevent>
    <button class="ft-btn ft-sb-btn" :class="{ active: state.bold }" :title="t('editor.bold') + ' Ctrl+B'" @click="toggle('bold')">
      <strong>B</strong>
    </button>
    <button class="ft-btn ft-sb-btn" :class="{ active: state.underline }" :title="t('editor.underline') + ' Ctrl+U'" @click="toggle('underline')">
      <span v-html="icons.underline"></span>
    </button>
    <button class="ft-btn ft-sb-btn" :class="{ active: state.h1 }" :title="t('editor.h1')" @click="toggle('h1')">H1</button>
    <button class="ft-btn ft-sb-btn" :class="{ active: state.h2 }" :title="t('editor.h2')" @click="toggle('h2')">H2</button>
    <button class="ft-btn ft-sb-btn" :class="{ active: state.h3 }" :title="t('editor.h3')" @click="toggle('h3')">H3</button>
    <div class="ft-sb-sep"></div>
    <button class="ft-btn ft-sb-btn" :class="{ active: state.ol }" :title="t('editor.ol')" @click="toggle('ol')" v-html="icons.ol"></button>
    <button class="ft-btn ft-sb-btn" :class="{ active: state.ul }" :title="t('editor.ul')" @click="toggle('ul')" v-html="icons.ul"></button>
    <button class="ft-btn ft-sb-btn" :class="{ active: state.task }" :title="t('editor.taskList')" @click="toggle('task')" v-html="icons.taskList"></button>
    <div class="ft-sb-sep"></div>
    <div class="ft-color-wrap">
      <button class="ft-btn ft-sb-btn ft-color-btn" :class="{ active: !!state.color }" :style="state.color ? { '--ft-color': state.color } : {}" :title="t('editor.textColor')" @click.stop="paletteOpen = !paletteOpen" v-html="icons.textColor"></button>
      <Transition name="cpalette">
        <ColorPalette v-show="paletteOpen" :activeColor="state.color" @apply="applyColor" />
      </Transition>
    </div>
    <div class="ft-sb-sep"></div>
    <button class="ft-btn ft-sb-btn" :title="t('editor.insertImage')" @click="pickImage" v-html="icons.image"></button>
    <div class="ft-sb-sep"></div>
    <button class="ft-btn ft-sb-btn ft-ai-btn" :title="t('editor.aiAsk')" @click="askAiAboutSelection">
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="m12 3 1.912 5.885a2 2 0 0 0 1.272 1.272L21 12l-5.816 1.843a2 2 0 0 0-1.272 1.272L12 21l-1.912-5.885a2 2 0 0 0-1.272-1.272L3 12l5.816-1.843a2 2 0 0 0 1.272-1.272L12 3z" />
      </svg>
    </button>
  </div>
  <input ref="fileInputRef" type="file" accept="image/*" multiple hidden @change="onPickImage" />
</template>

<script setup lang="ts">
import { computed, ref, watch, onMounted, onBeforeUnmount, inject } from 'vue'
import { isMobile } from '../../utils.js'
import { t } from '../../i18n/index.js'
import { toast } from '../../lib/toast.js'
import { useAppStore } from '../../stores/app.js'
import { useUIStore } from '../../stores/ui.js'
import { EditorManager } from '../../lib/editor.js'
import { I } from '../../config/icons.js'
import { saveGroupBody } from '../../composables/domain/useGroup.js'
import { uploadAndInsertImages, isImageFile } from '../../composables/domain/useImageUpload.js'
import { useEditorFormat, PALETTE } from '../../composables/ui/useEditorFormat.js'
import { useMfbStore } from '../../stores/overlay.js'
import type { FormatKey } from '../../composables/ui/useEditorFormat.js'
import ColorPalette from './ColorPalette.vue'

const store = useAppStore()
const ui = useUIStore()
// A5-001：优先 uiStore 响应式布尔
const mobile = computed(() => ui.isMobile)

const injectedEditor = inject('tiptapEditor', ref(null))

const gid = computed(() => store.focusedGroupId)

const toolbarRef = ref<HTMLElement | null>(null)
const mfbColorBtnRef = ref<HTMLElement | null>(null)

const icons = { bold: I.bold, underline: I.underline, ol: I.ol, ul: I.ul, taskList: I.taskList, textColor: I.textColor, image: I.image }

function getEditor() {
  const focusGid = store.focusedGroupId || (document.activeElement as HTMLElement)?.closest?.('.group-body')?.getAttribute('data-gid') || undefined
  if (focusGid) return EditorManager.get(focusGid)
  return injectedEditor.value
}

const { fmt: state, colorOpen: paletteOpen, syncFmt: syncState, fmtToggle: _fmtToggle, applyColor: _applyColor } = useEditorFormat(getEditor)

const palette = PALETTE

function toggle(f: FormatKey) {
  _fmtToggle(f)
  const saveGid = store.focusedGroupId || (document.activeElement as HTMLElement)?.closest?.('.group-body')?.getAttribute('data-gid') || undefined
  if (saveGid) saveGroupBody(saveGid)
}

function applyColor(hex: string) { _applyColor(hex) }

const fileInputRef = ref<HTMLInputElement | null>(null)

// 选图前端约束：10MB 上限 + 与 useImageUpload 一致的类型白名单，
// 避免非白名单/超大文件被上传层静默丢弃而用户毫无反馈。
const MAX_IMAGE_SIZE_MB = 10
const MAX_IMAGE_SIZE = MAX_IMAGE_SIZE_MB * 1024 * 1024


function pickImage() {
  fileInputRef.value?.click()
}

function onPickImage(e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = '' // 允许重复选择同一文件
  if (!files.length) return
  const focusGid = store.focusedGroupId
  // 根因：未聚焦任何笔记时原实现静默 return，选图无任何反馈。
  if (!focusGid) {
    toast(t('msg.imageNeedFocus'), false)
    return
  }
  // 根因：uploadAndInsertImages 会静默过滤掉非白名单类型/超大文件，用户以为选图失效；
  // 前端先过滤，并对「全部被过滤」「部分被跳过」分别给出 toast 与白名单/体积提示。
  const valid = files.filter(f => f.size <= MAX_IMAGE_SIZE && isImageFile(f))
  if (!valid.length) {
    toast(t('msg.imageInvalid', { n: MAX_IMAGE_SIZE_MB }), false)
    return
  }
  if (valid.length < files.length) {
    toast(t('msg.imageSkipped'), false)
  }
  void uploadAndInsertImages(focusGid, valid)
}

function askAiAboutSelection() {
  const focusGid = store.focusedGroupId || (document.activeElement as HTMLElement)?.closest?.('.group-body')?.getAttribute('data-gid') || undefined
  if (focusGid) {
    ui.attachCardToAi('group', focusGid)
  }

  const ed = getEditor()
  let selectedText = ''
  if (ed && ed.state && ed.state.selection) {
    const { from, to } = ed.state.selection
    if (from < to) {
      selectedText = ed.state.doc.textBetween(from, to, ' ').trim()
    }
  }

  if (selectedText) {
    const prompt = selectedText.length > 80
      ? `关于「${selectedText.slice(0, 80)}…」：`
      : `关于「${selectedText}」：`
    ui.openAiAssistant(prompt)
  } else {
    ui.openAiAssistant()
  }
}

function toggleMfbPalette() {
  paletteOpen.value = !paletteOpen.value
}

function onDocClick(e: MouseEvent) {
  // Desktop: close palette when clicking outside
  if (paletteOpen.value && toolbarRef.value && !toolbarRef.value.contains(e.target as Node)) {
    paletteOpen.value = false
  }
}
function _mfbOnDocTouch(e: TouchEvent) {
  if (!paletteOpen.value) return
  const mfb = document.querySelector('.mfb')
  if (mfb && !mfb.contains(e.target as Node)) paletteOpen.value = false
}

const isVisible = ref(false)
const kbBottom = ref(0)
let _showTimer: ReturnType<typeof setTimeout> | null = null

// 键盘开合阈值：弹起判定 kbBottom > 120px（过滤 iOS 工具栏/地址栏高度抖动）；
// 收起判定 vv.height 恢复到距 innerHeight < 60px（只看视口高度，不受 offsetTop 平移干扰）
const KB_OPEN_THRESHOLD = 120
const KB_CLOSED_GAP = 60
let _kbOpen = false
let _vvBound = false

let frame: number | null = null
function scheduleViewport() {
  if (frame !== null) return
  frame = requestAnimationFrame(() => {
    frame = null
    updateViewport()
  })
}

function updateViewport() {
  const vv = window.visualViewport
  if (!vv) return
  kbBottom.value = Math.max(0, window.innerHeight - vv.height - vv.offsetTop)
  if (!_kbOpen && kbBottom.value > KB_OPEN_THRESHOLD) {
    _kbOpen = true
    // 键盘重新弹起但编辑器焦点从未离开（收键盘后再点文本无新 focusin）：重浮工具栏
    if (store.focusedGroupId && !ui.shareMode) {
      const ae = document.activeElement as HTMLElement | null
      if (ae?.closest?.('.group-body')) useMfbStore().show()
    }
  } else if (_kbOpen && vv.height >= window.innerHeight - KB_CLOSED_GAP) {
    // 键盘收起即收栏：Android 返回键 / iOS「完成」收起键盘不触发编辑器 blur，
    // 仅靠 focusout 永远收不掉（工具栏降到页底常驻，刷新前不消失）
    _kbOpen = false
    useMfbStore().hide()
  }
}

// vv 监听随 bindMobile 常驻（而非 show/hide 挂卸）：键盘开合检测必须独立于工具栏
// 可见性运行，否则收起键盘时（栏还开着）没有事件源去收它
function bindVV() {
  const vv = window.visualViewport
  if (_vvBound || !vv) return
  vv.addEventListener('resize', scheduleViewport)
  vv.addEventListener('scroll', scheduleViewport)
  _vvBound = true
}
function unbindVV() {
  const vv = window.visualViewport
  if (frame !== null) cancelAnimationFrame(frame)
  frame = null
  if (!_vvBound || !vv) return
  vv.removeEventListener('resize', scheduleViewport)
  vv.removeEventListener('scroll', scheduleViewport)
  _vvBound = false
  _kbOpen = false
}

function show() {
  if (!mobile.value && !isMobile()) return
  hide()
  isVisible.value = true
  // A5-007：移动端同样挂 selectionUpdate，避免格式钮 active 与选区脱节
  _attachSync()
  scheduleViewport()
  if (_showTimer) clearTimeout(_showTimer)
  _showTimer = setTimeout(scheduleViewport, 300)
}

function hide() {
  isVisible.value = false
  kbBottom.value = 0
  paletteOpen.value = false
  _detachSync()
  if (_showTimer) { clearTimeout(_showTimer); _showTimer = null }
}

// 审计 R3：切组时旧编辑器 selectionUpdate 监听泄漏累积。原 _detachSync 调 getEditor()
// 即时取值，但 watch gid 触发时 store.focusedGroupId 已是新值，getEditor() 返回新编辑器，
// 在新编辑器上调 off = no-op，旧编辑器的 _fmtHandler 悬空仍触发 syncState，旧组选区反向
// 更新当组工具栏态。改：注册处捕获被绑编辑器引用 _fmtBoundEditor，detach 对它 off 并置空，
// 不依赖 getEditor() 即时取值。
let _fmtHandler: (() => void) | null = null
let _fmtBoundEditor: ReturnType<typeof getEditor> = null
function _attachSync() {
  _detachSync()
  const ed = getEditor()
  if (!ed) return
  _fmtHandler = () => syncState()
  _fmtBoundEditor = ed
  ed.on('selectionUpdate', _fmtHandler)
  syncState()
}
function _detachSync() {
  if (_fmtHandler && _fmtBoundEditor) {
    _fmtBoundEditor.off('selectionUpdate', _fmtHandler)
  }
  _fmtHandler = null
  _fmtBoundEditor = null
}

// A5-007：桌面跟 gid；移动端由 show/hide 管 _attachSync，gid 变化时若 mfb 已开则重绑
watch(gid, (v) => {
  paletteOpen.value = false
  if (mobile.value) {
    const mfb = useMfbStore()
    if (!v) {
      // 退出聚焦组：无论编辑器是否仍持焦点（键盘收起后焦点滞留 contenteditable、
      // 不触发 focusout），浮动格式栏必须收起
      mfb.hide()
      _detachSync()
      return
    }
    if (mfb.open) _attachSync()
    return
  }
  if (v) _attachSync()
  else _detachSync()
}, { immediate: true })

function bindDesktop() {
  document.addEventListener('click', onDocClick, true)
}
function unbindDesktop() {
  document.removeEventListener('click', onDocClick, true)
}
// A5-002：不覆盖 mfbStore.show/hide，watch open 驱动本组件可见副作用
let _mfbWatchStop: (() => void) | null = null
function bindMobile() {
  document.addEventListener('touchstart', _mfbOnDocTouch, true)
  bindVV()
  if (_mfbWatchStop) { _mfbWatchStop(); _mfbWatchStop = null }
  const mfb = useMfbStore()
  _mfbWatchStop = watch(() => mfb.open, (open) => {
    if (open) show()
    else hide()
  }, { immediate: true })
}
function unbindMobile() {
  document.removeEventListener('touchstart', _mfbOnDocTouch, true)
  unbindVV()
  if (_mfbWatchStop) { _mfbWatchStop(); _mfbWatchStop = null }
  hide()
}

// A5-001：断点变化时补绑/解绑 mfb 与桌面监听
watch(mobile, (m, prev) => {
  if (prev === undefined) return
  if (m) {
    unbindDesktop()
    _detachSync()
    bindMobile()
  } else {
    unbindMobile()
    bindDesktop()
    if (gid.value) _attachSync()
  }
})

onMounted(() => {
  if (mobile.value) bindMobile()
  else {
    bindDesktop()
    if (gid.value) _attachSync()
  }
})

onBeforeUnmount(() => {
  unbindDesktop()
  unbindMobile()
  _detachSync()
  hide()
})

defineExpose({ show, hide, syncState })
</script>
