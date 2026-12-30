<template>
  <div class="group-body" :id="'sgBody_' + groupId" :data-gid="groupId"
       ref="editorRef" />
</template>

<script setup lang="ts">
import { ref, shallowRef, provide, onMounted, onBeforeUnmount, watch, computed } from 'vue'
import { isMobile, favicon, domain } from '../../utils.js'
import { isThreePartCipher } from '../../crypto.js'
import { t, tN } from '../../i18n/index.js'
import { I } from '../../config/icons.js'
import { Editor, Node } from '@tiptap/core'
import type { DOMOutputSpec } from '@tiptap/pm/model'
import Document from '@tiptap/extension-document'
import Paragraph from '@tiptap/extension-paragraph'
import Text from '@tiptap/extension-text'
import Bold from '@tiptap/extension-bold'
import Italic from '@tiptap/extension-italic'
import Strike from '@tiptap/extension-strike'
import Code from '@tiptap/extension-code'
import Heading from '@tiptap/extension-heading'
import BulletList from '@tiptap/extension-bullet-list'
import OrderedList from '@tiptap/extension-ordered-list'
import ListItem from '@tiptap/extension-list-item'
import History from '@tiptap/extension-history'
import Underline from '@tiptap/extension-underline'
import Color from '@tiptap/extension-color'
import { TextStyle } from '@tiptap/extension-text-style'
import Placeholder from '@tiptap/extension-placeholder'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useE2EStore } from '../../stores/e2e.js'
import { debouncedSaveAppDataNotes } from '../../stores/app.js'
import { EditorManager, isSilentSetContent } from '../../lib/editor.js'
import { useMfbStore } from '../../stores/overlay.js'
import { PAYLOAD_KEY } from '../../config/constants.js'
import { pushUndo } from '../../composables/domain/useUndo.js'
import { isImageFile, uploadAndInsertImages } from '../../composables/domain/useImageUpload.js'
// 自定义图片扩展：不可选中（打字不误删）+ hover 手柄拖拽改大小，行为对齐 Word 嵌入型
import { createNoteWriter } from './noteHtml.js'
import { inlineCardView } from './inlineCardView.js'
import { UploadedImage } from '../../lib/imageExtension.js'

// 内联卡片 DOM 属性名（TipTap 节点 attrs 键 + HTML 属性）
const BM_ID_ATTR = 'data-bm-id'

function inlineCardSpec(id: string): DOMOutputSpec {
    const bm = useDataStore().bookmarkMap[id]
    // A5-003：软删仍保留 data-bm-id，避免 getHTML() 剥属性后任意击键永久抹掉内联卡片；
    // UI 用 is-deleted 灰显/不可点，恢复书签后 parseHTML 仍能识别。
    if (!bm || bm.deletedAt) {
      return ['span', {
        class: 'group-inline-card is-deleted',
        contenteditable: 'false',
        [BM_ID_ATTR]: id || '',
        draggable: 'false',
      }, bm?.title || t('toolbar.deleted')]
    }
    return ['span', { class: 'group-inline-card', contenteditable: 'false', [BM_ID_ATTR]: id, draggable: 'true' },
      ['img', { loading: 'lazy', decoding: 'async', src: favicon(bm.url, bm.icon), alt: '' }],
      ['span', { class: 'gic-name' }, bm.title],
      ['span', { class: 'gic-domain' }, domain(bm.url)],
      ['span', { class: 'gic-btn' }, t('cards.detailBtn')]
    ]
}

const InlineCard = Node.create({
  name: 'inlineCard', group: 'inline', inline: true, atom: true, selectable: true,
  addAttributes: () => ({ [BM_ID_ATTR]: { default: null } }),
  parseHTML: () => [{ tag: 'span.group-inline-card[' + BM_ID_ATTR + ']', getAttrs: el => {
    const id = el.getAttribute(BM_ID_ATTR)
    // 排除组引用卡片（data-bm-id 以 "ref:" 开头），让 GroupRefCard 节点处理
    if (id && id.startsWith('ref:')) return false
    return id ? { [BM_ID_ATTR]: id } : false
  }}],
  renderHTML: ({ node }) => inlineCardSpec(node.attrs[BM_ID_ATTR]),
  addNodeView: () => ({ node }) => {
    const id = node.attrs[BM_ID_ATTR]
    return inlineCardView(inlineCardSpec(id), useDataStore().bookmarkMap[id])
  },
})

const GroupRefCard = Node.create({
  name: 'groupRefCard', group: 'inline', inline: true, atom: true, selectable: true,
  addAttributes: () => ({ 'data-ref-gid': { default: null } }),
  parseHTML: () => [{ tag: 'span.group-ref-card[' + BM_ID_ATTR + ']', getAttrs: el => {
    const bid = el.getAttribute(BM_ID_ATTR)
    if (bid && bid.startsWith('ref:')) return { 'data-ref-gid': bid.slice(4) }
    return false
  }}],
  renderHTML: ({ node }) => {
    const gid = node.attrs['data-ref-gid']
    const g = useDataStore().groupMap[gid]

    const span = document.createElement('span')
    span.className = 'group-inline-card group-ref-card'
    span.setAttribute('contenteditable', 'false')
    span.setAttribute(BM_ID_ATTR, 'ref:' + gid)
    span.setAttribute('draggable', 'true')

    // A5-004：软删组与不存在一致——占位保留 data-bm-id 以便恢复后可解析
    if (!g || g.deletedAt) {
      span.classList.add('is-deleted')
      span.setAttribute('draggable', 'false')
      span.textContent = g?.name ? t('toolbar.deletedWithName', { name: g.name }) : t('toolbar.deletedGroup')
      return span
    }

    // A5-006：icon 经 favicon/safeIconUrl 白名单
    const safeIcon = g.icon ? favicon('', g.icon) : ''
    if (safeIcon) {
      const img = document.createElement('img')
      img.loading = 'lazy'
      img.decoding = 'async'
      img.src = safeIcon
      img.alt = ''
      span.appendChild(img)
    } else {
      const iconWrap = document.createElement('span')
      iconWrap.className = 'gic-note-icon'
      iconWrap.innerHTML = I.note
      span.appendChild(iconWrap)
    }

    const nameSpan = document.createElement('span')
    nameSpan.className = 'gic-name'
    nameSpan.textContent = g.name || t('cards.unnamedGroup')
    span.appendChild(nameSpan)

    const countSpan = document.createElement('span')
    countSpan.className = 'gic-count'
    countSpan.textContent = tN('count.bookmarks', g.bookmarkIds?.length || 0)
    span.appendChild(countSpan)

    const btnSpan = document.createElement('span')
    btnSpan.className = 'gic-btn'
    btnSpan.textContent = t('cards.detailBtn')
    span.appendChild(btnSpan)

    return span
  },
})

const props = defineProps({ groupId: { type: String, required: true } })
const emit = defineEmits<{ (e: 'ready'): void }>()
const ds = useDataStore()
const ui = useUIStore()
const e2eStore = useE2EStore()
const isLockedCipher = computed(() => {
  const n = ds.groupMap[props.groupId]?.notes
  return Boolean(n && isThreePartCipher(n) && !e2eStore.isUnlocked)
})
const editorRef = ref<HTMLElement | null>(null)
const editorInstance = shallowRef<Editor | null>(null)
let editor: Editor | null = null

provide('tiptapEditor', editorInstance)

const initialDocBmIds = new Set<string>()

function extractDocBmIds(ed: Editor): string[] {
  const ids: string[] = [], seen: Record<string, boolean> = {}
  ed.state.doc.descendants(node => {
    if (node.type.name === 'inlineCard') {
      const bmid = node.attrs[BM_ID_ATTR]
      // H15：不把已软删除/不存在的书签 id 回写到 bookmarkIds，
      // 否则 grid 删除后编辑器内敲字会把悬空 id 复活到组引用并污染远端。
      const bm = bmid ? ds.bookmarkMap[bmid] : null
      if (bm && !bm.deletedAt && !seen[bmid]) { seen[bmid] = true; ids.push(bmid) }
    }
  })
  return ids
}

const writeNote = createNoteWriter()
let localNotes: string | undefined
function syncToStore(ed: Editor) {
  const cur = ds.groupMap[props.groupId]
  if (cur?.notes && isThreePartCipher(cur.notes)) {
    return
  }
  const sg = ds.groupMap[props.groupId]
  if (!sg) return
  const currentDocIds = extractDocBmIds(ed)
  for (const id of currentDocIds) initialDocBmIds.add(id)

  // 保留原本存在于 sg.bookmarkIds 中、但从未作为 inlineCard 插入过文档的未软删有效书签，
  // 杜绝编辑器内打字时将未嵌入正文的组内成员意外抹除清空。
  const preservedUnembedded: string[] = []
  const docIdSet = new Set(currentDocIds)
  for (const bid of sg.bookmarkIds || []) {
    if (!docIdSet.has(bid) && !initialDocBmIds.has(bid)) {
      const bm = ds.bookmarkMap[bid]
      if (bm && !bm.deletedAt) preservedUnembedded.push(bid)
    }
  }

  const mergedIds = [...currentDocIds, ...preservedUnembedded]
  localNotes = writeNote(ed)
  if (localNotes === sg.notes && mergedIds.length === sg.bookmarkIds?.length &&
    mergedIds.every((id, i) => id === sg.bookmarkIds[i])) {
    localNotes = undefined
    return
  }
  ds.updateGroup(props.groupId, { notes: localNotes, bookmarkIds: mergedIds })
  debouncedSaveAppDataNotes(1200)
}

const canEdit = computed(() => {
  if (isLockedCipher.value || ui.shareMode) return false
  if (isMobile()) return ui.focusedGroupId === props.groupId
  return true
})

onMounted(() => {
  const group = ds.groupMap[props.groupId]
  if (!group || !editorRef.value) return

  editor = new Editor({
    element: editorRef.value,
    extensions: [
      Document,
      Paragraph,
      Text,
      Bold,
      Italic,
      Strike,
      Code,
      Heading.configure({ levels: [1, 2, 3] }),
      BulletList,
      OrderedList,
      ListItem,
      History,
      Underline,
      Color,
      TextStyle,
      TaskList,
      TaskItem.configure({ nested: true }),
      // inline 模式：图片嵌入段落文本流，光标可在图片前后定位、图片后直接输入文字
      UploadedImage.configure({ inline: true }),
      Placeholder.configure({ placeholder: t('toolbar.placeholder') }),
      InlineCard,
      GroupRefCard,
    ],
    // E2E 锁定态遗留密文（整字段加密 → 整串三段）：不注入编辑器，避免渲染乱码长串；
    // 解锁后 decryptStoreItems 还原明文、store 更新自动回填。
    content: isThreePartCipher(group.notes || '') ? '' : (group.notes || ''),
    // 分享只读态（ui.shareMode）一律不可编辑：他人内容不挂可编辑光标，
    // 且 TipTap 不可编辑时不触发 onUpdate → 不会走 syncToStore 的 store 写入。
    editable: canEdit.value,
    editorProps: {
      attributes: { class: 'group-tiptap' },
      // 粘贴图片：压缩 → 上传 → 插入；返回 true 阻止默认粘贴，其余交给 TipTap
      handlePaste: (_view, event) => {
        const files = Array.from(event.clipboardData?.files || [])
        const imgs = files.filter(isImageFile)
        if (imgs.length) {
          void uploadAndInsertImages(props.groupId, imgs)
          return true
        }
        return false
      },
      // 拖拽外部图片文件：同上
      // 拖入 DOM/HTML（如书签卡片）：拦截浏览器默认插入——其 HTML 内的 favicon 图标
      // 会被 Image 扩展误解析成图片节点（多出大图标）。项目内拖拽（书签/组）由
      // useDragDrop 的 document 层 drop 处理插入 inlineCardHTML，冒泡不受影响。
      handleDrop: (_view, event) => {
        // 站内卡片一律由 useDragDrop 插入：从图标上拖起时浏览器会附带图标的图片文件，不能当外部图片上传
        if (event.dataTransfer?.types.includes(PAYLOAD_KEY)) return true
        const files = Array.from(event.dataTransfer?.files || [])
        const imgs = files.filter(isImageFile)
        if (imgs.length) {
          void uploadAndInsertImages(props.groupId, imgs)
          return true
        }
        const types = event.dataTransfer?.types || []
        if (types.includes('text/html')) {
          event.preventDefault()
          return true
        }
        return false
      },
    },
    onUpdate: ({ editor: ed }) => {
      // G1-003：远端 silentSetContent 期间勿 pushUndo/syncToStore（避免 _markDirty 回推）
      if (isSilentSetContent()) {
        // 他端带来的卡片也要记下：否则在这里删掉它时会被当成「从未嵌入正文」而留在名单里
        for (const id of extractDocBmIds(ed)) initialDocBmIds.add(id)
        return
      }
      pushUndo(props.groupId)
      syncToStore(ed)
    },
  })

  ;(editor as unknown as { _lvGid?: string })._lvGid = props.groupId
  EditorManager.register(props.groupId, editor)
  editorInstance.value = editor
  // 通知父组件编辑器已可绑定 selectionUpdate（父组件格式栏高亮依赖此事件）
  emit('ready')

  for (const id of extractDocBmIds(editor)) {
    initialDocBmIds.add(id)
  }

  // 光标移到文档末尾，避免初始位置落在标题中导致 H1 按钮误亮
  editor.commands.setTextSelection(editor.state.doc.content.size)

  // Mobile floating format bar: show on focus, hide on blur
  const el = editorRef.value
  if (el) {
    el.addEventListener('focusin', _onFocusIn)
    el.addEventListener('focusout', _onFocusOut)
  }

  // 统一响应式监听：分享只读态、E2E锁定、移动端聚焦切换均驱动 editable
  watch(canEdit, (editable) => {
    editor?.setEditable(editable)
  })

  // 解锁后 decryptStoreItems 还原明文：自动回填至 TipTap 编辑器
  watch(
    () => ds.groupMap[props.groupId]?.notes,
    (newNotes) => {
      // 本地输入刚序列化过，回显无需再遍历整篇文档。解锁或远端回填仍按原逻辑处理。
      const echo = localNotes
      localNotes = undefined
      if (!editor || newNotes === echo) return
      if (newNotes && !isThreePartCipher(newNotes)) {
        const curHTML = editor.getHTML()
        if (curHTML === '<p></p>' || curHTML === '' || isThreePartCipher(curHTML)) {
          EditorManager.silentSetContent(props.groupId, newNotes)
          for (const id of extractDocBmIds(editor)) {
            initialDocBmIds.add(id)
          }
        }
      }
    }
  )
})

let _mfbBlurTimer: ReturnType<typeof setTimeout> | null = null

function _onFocusIn() {
  // 移动端显示浮动格式栏（通过 useMfbStore）
  if (isMobile() && ui.focusedGroupId) {
    useMfbStore().show()
  }
}

function _onFocusOut() {
  // AUDIT-R35：原此处设 200ms 延迟保存 timer，回调体仅 delete 自身、不落盘
  // （注释自承「syncToStore each child via TipTap onUpdate 落盘」）。落盘实际由
  // onUpdate→syncToStore→updateGroup(sync 写 store) + debouncedSaveAppDataNotes(1200) +
  // beforeunload/visibilitychange→hidden 的 flushSaveAppData 兜底链负责，blur timer 从不参与。
  // _onFocusIn clearTimeout 它与不 clear 等价（回调空操作）。静态分析穷尽 saveTimers 读写点
  // （仅本处+undo.clearStack 自管理）确认无保存语义，删死代码；连带移除 undo store saveTimers 字段。
  // 延迟隐藏浮动格式栏
  if (_mfbBlurTimer) clearTimeout(_mfbBlurTimer)
  _mfbBlurTimer = setTimeout(() => {
    _mfbBlurTimer = null
    const ae = document.activeElement
    if (!ae?.closest?.('.group-body')) useMfbStore().hide()
  }, 150)
}

onBeforeUnmount(() => {
  // Clean up DOM event listeners added in onMounted
  const el = editorRef.value
  if (el) {
    el.removeEventListener('focusin', _onFocusIn)
    el.removeEventListener('focusout', _onFocusOut)
  }
  if (_mfbBlurTimer) clearTimeout(_mfbBlurTimer)
  if (EditorManager.get(props.groupId) === editor) {
    EditorManager.unregister(props.groupId)
  }
  if (editor) { editor.destroy(); editor = null }
})
</script>
