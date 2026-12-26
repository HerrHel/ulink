/**
 * useFileDropImport — 从系统拖入文件时的全局分流
 *
 * - 拖到 AI 页或右侧 AI 栏：由对应组件作为附件引用（这里不处理）；
 * - AI 页的其余位置（如顶栏）：同样作为附件引用；
 * - 主界面其余位置：拖入 .html / .json / .csv 时显示投放提示，松手后确认导入；
 * - 笔记编辑器：图片由编辑器自己插入，其余可导入文件仍走导入；
 * - 分享只读页：拒收，避免浏览器直接打开文件、离开网站。
 *
 * 站内卡片拖动（带 PAYLOAD_KEY）不进入这里的分支：从图标上拖起时浏览器可能附带图片文件，不算外部文件。
 *
 * 从网页拖进来的链接（text/uri-list，2026-12-10，扩展侧边栏里尤其常用）：
 * - 主界面：显示「松开以保存这个链接」，松手后打开预填好的保存弹窗（已收藏则打开编辑）；
 * - 笔记编辑器：交给编辑器（插入链接）；
 * - 其余位置：输入框照常接收文字，别处一律拦住浏览器默认行为——否则浏览器会在当前页面
 *   打开该链接，网页版直接离开与链、扩展侧边栏被换成别的网站（通常白屏）。
 */
import { onMounted, onUnmounted, ref } from 'vue'
import { useUIStore } from '../../stores/ui.js'
import { toast, showConfirm } from '../../lib/toast.js'
import { t } from '../../i18n/index.js'
import { PAYLOAD_KEY } from '../../config/constants.js'
import { isLinkDrag, readDroppedLink } from '../../lib/linkDrop.js'
import { openSaveForPage } from '../useExtPanel.js'

/** AI 页与右侧 AI 栏：组件自带文件拖放处理 */
export const AI_DROP_ZONES = '#aiWorkspace, .ai-workspace, #detailPanel'
/** 笔记编辑器：图片拖入由 TipTap 插入 */
export const EDITOR_DROP_ZONE = '.ProseMirror'

export type FileDropMode = 'ai-zone' | 'editor' | 'ai' | 'import' | 'reject'

/** 是否为从系统拖入的文件（站内卡片拖动除外） */
export function isFileDrag(dt: DataTransfer | null | undefined): boolean {
  const types = dt?.types
  if (!types) return false
  const list = Array.from(types)
  return list.includes('Files') && !list.includes(PAYLOAD_KEY)
}

/** 可导入的书签文件：浏览器导出的 HTML、与链 / Raindrop 的 JSON、CSV */
export function isImportableFile(name: string): boolean {
  return /\.(html?|json|csv)$/i.test(name)
}

/** 按落点与当前视图决定文件拖放的去向 */
export function resolveFileDropMode(
  target: EventTarget | null,
  state: { shareMode: boolean; activeView: string },
): FileDropMode {
  if (state.shareMode) return 'reject'
  const el = target instanceof Element ? target : null
  if (el?.closest(AI_DROP_ZONES)) return 'ai-zone'
  if (el?.closest(EDITOR_DROP_ZONE)) return 'editor'
  if (state.activeView === 'ai') return 'ai'
  return 'import'
}

/** 导入拖入的文件：只取第一个可导入文件，确认后按合并模式导入 */
export async function importDroppedFiles(files: File[]): Promise<boolean> {
  const importable = files.filter((f) => isImportableFile(f.name))
  if (!importable.length) {
    toast(t('msg.dropImportUnsupported'), false)
    return false
  }
  const file = importable[0]
  const msg = files.length > 1
    ? t('msg.dropImportConfirmMulti', { name: file.name })
    : t('msg.dropImportConfirm', { name: file.name })
  const ok = await showConfirm(msg)
  if (!ok) return false
  const { importData } = await import('../domain/useDataIO.js')
  importData(file)
  return true
}

/** 落点是否为可接收文字的输入区域（链接拖到这里由浏览器插入文字） */
function isEditableTarget(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null
  return !!el?.closest('input, textarea, [contenteditable=""], [contenteditable="true"]')
}

/** 拖入链接的去向：保存 / 交给编辑器或输入框 / 只拦住跳转 */
export type LinkDropMode = 'save' | 'native' | 'block'

export function resolveLinkDropMode(fileMode: FileDropMode, target: EventTarget | null): LinkDropMode {
  if (fileMode === 'editor') return 'native'
  if (fileMode === 'import') return 'save'
  return isEditableTarget(target) ? 'native' : 'block'
}

export function useFileDropImport() {
  const ui = useUIStore()
  /** 投放提示：null 为隐藏 */
  const overlayMode = ref<'ai' | 'import' | 'link' | null>(null)
  let hideTimer: ReturnType<typeof setTimeout> | null = null

  function hideOverlay() {
    overlayMode.value = null
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
  }

  /** dragover 会在拖动期间持续触发；停止触发（拖出窗口、按 Esc）后自动隐藏提示 */
  function keepOverlay(mode: 'ai' | 'import' | 'link') {
    overlayMode.value = mode
    if (hideTimer) clearTimeout(hideTimer)
    hideTimer = setTimeout(hideOverlay, 250)
  }

  function currentMode(e: DragEvent): FileDropMode {
    return resolveFileDropMode(e.target, { shareMode: !!ui.shareMode, activeView: ui.activeView })
  }

  function onLinkDragOver(e: DragEvent) {
    const mode = resolveLinkDropMode(currentMode(e), e.target)
    if (mode === 'native') { hideOverlay(); return }
    e.preventDefault()
    if (mode === 'block') {
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'none'
      hideOverlay()
      return
    }
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    keepOverlay('link')
  }

  function onLinkDrop(e: DragEvent) {
    hideOverlay()
    const mode = resolveLinkDropMode(currentMode(e), e.target)
    if (mode === 'native') return
    e.preventDefault()
    if (mode === 'block') return
    const link = readDroppedLink(e.dataTransfer)
    if (!link) { toast(t('msg.dropLinkInvalid'), false); return }
    void openSaveForPage({ url: link.url, title: link.title }, true)
  }

  function onDragOver(e: DragEvent) {
    if (isLinkDrag(e.dataTransfer)) { onLinkDragOver(e); return }
    if (!isFileDrag(e.dataTransfer)) return
    const mode = currentMode(e)
    if (mode === 'ai-zone' || mode === 'editor') { hideOverlay(); return }
    // 主动接管，避免浏览器把文件当网页打开、离开网站
    e.preventDefault()
    if (mode === 'reject') {
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'none'
      return
    }
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    keepOverlay(mode)
  }

  function onDrop(e: DragEvent) {
    if (isLinkDrag(e.dataTransfer)) { onLinkDrop(e); return }
    if (!isFileDrag(e.dataTransfer)) return
    hideOverlay()
    const mode = currentMode(e)
    if (mode === 'ai-zone') return
    // 编辑器已处理（插入图片）时不再重复处理
    if (mode === 'editor' && e.defaultPrevented) return
    e.preventDefault()
    const files = Array.from(e.dataTransfer?.files || [])
    if (!files.length || mode === 'reject') return
    if (mode === 'ai') { void import('../../lib/ai/attachFiles.js').then((m) => m.attachFilesToAi(files)); return }
    if (mode === 'editor' && !files.some((f) => isImportableFile(f.name))) return
    void importDroppedFiles(files)
  }

  onMounted(() => {
    document.addEventListener('dragover', onDragOver)
    document.addEventListener('drop', onDrop)
    window.addEventListener('dragend', hideOverlay)
  })
  onUnmounted(() => {
    document.removeEventListener('dragover', onDragOver)
    document.removeEventListener('drop', onDrop)
    window.removeEventListener('dragend', hideOverlay)
    hideOverlay()
  })

  return { overlayMode, onDragOver, onDrop }
}
