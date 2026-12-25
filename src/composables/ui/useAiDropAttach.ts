/**
 * useAiDropAttach.ts — AI 工作台的拖放附件（自 AiWorkspace.vue 拆出）
 *
 * - 系统拖入的文件：与「+」按钮一致，作为附件引用到对话；
 * - 站内拖入的卡片（分类 / 笔记组 / 书签，PAYLOAD_KEY 载荷）：挂到当前对话的引用卡片；
 * - dragenter/leave 计数复位高亮，window 级 dragend/drop 兜底（拖出窗口外松手不会触发 leave）。
 */
import { onMounted, onUnmounted, ref } from 'vue'
import { useUIStore } from '../../stores/ui.js'
import { useDataStore } from '../../stores/data.js'
import { attachFilesToAi } from '../../lib/ai/attachFiles.js'
import { toast } from '../../lib/toast.js'
import { t } from '../../i18n/index.js'
import { PAYLOAD_KEY } from '../../config/constants.js'
import { displayText } from '../../utils.js'

export function useAiDropAttach() {
  const ui = useUIStore()
  const dataStore = useDataStore()
  const isDragOver = ref(false)
  let dragEnterCount = 0

  function onDragEnter() {
    dragEnterCount++
    isDragOver.value = true
  }

  function onDragOver(e: DragEvent) {
    isDragOver.value = true
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  }

  function onDragLeave() {
    dragEnterCount--
    if (dragEnterCount <= 0) {
      dragEnterCount = 0
      isDragOver.value = false
    }
  }

  function resetDragState() {
    dragEnterCount = 0
    isDragOver.value = false
  }

  /** 站内卡片载荷 → 挂为对话引用（已删除的书签 / 组忽略） */
  function attachPayload(raw: string) {
    let payload: { type?: string; id?: string; srcGid?: string } | null = null
    try {
      if (raw) payload = JSON.parse(raw)
    } catch (_) {
      // 非法载荷按「无载荷」处理
    }

    const rawId = payload?.id || ''
    const type = payload?.type

    if (type === 'cat' || rawId.startsWith('cat_') || dataStore.categoryMap[rawId]) {
      ui.attachCardToAi('cat', rawId)
      const cat = dataStore.categoryMap[rawId]
      const catName = cat?.name ? displayText(cat.name) : ''
      toast(t('ai.cardAttached', { title: catName || t('nav.categories') }), true)
    } else if (type === 'group' || rawId.startsWith('group:')) {
      const gid = rawId.replace(/^group:/, '')
      const g = dataStore.groupMap[gid]
      if (g && !g.deletedAt) {
        ui.attachCardToAi('group', rawId)
        const gName = g.name ? displayText(g.name) : ''
        toast(t('ai.cardAttached', { title: gName || t('cards.note') }), true)
      }
    } else if (rawId && dataStore.bookmarkMap[rawId]) {
      const b = dataStore.bookmarkMap[rawId]
      if (b && !b.deletedAt) {
        ui.attachCardToAi('bm', rawId)
        const bTitle = b.title ? displayText(b.title) : ''
        toast(t('ai.cardAttached', { title: bTitle || t('cards.bookmark') }), true)
      }
    }
  }

  function onDrop(e: DragEvent) {
    resetDragState()
    e.preventDefault()
    e.stopPropagation()
    if (!e.dataTransfer) return
    if (!e.dataTransfer.types?.includes(PAYLOAD_KEY) && e.dataTransfer.files?.length > 0) {
      void attachFilesToAi(e.dataTransfer.files)
      return
    }
    attachPayload(e.dataTransfer.getData(PAYLOAD_KEY))
  }

  onMounted(() => {
    window.addEventListener('dragend', resetDragState)
    window.addEventListener('drop', resetDragState)
  })
  onUnmounted(() => {
    window.removeEventListener('dragend', resetDragState)
    window.removeEventListener('drop', resetDragState)
  })

  return { isDragOver, onDragEnter, onDragOver, onDragLeave, onDrop }
}
