import type { Editor } from '@tiptap/core'
import { DOMSerializer, type Node } from '@tiptap/pm/model'

// ProseMirror 编辑时只替换改过的节点。每个编辑器独立复用未变的顶层块，
// 只保留最近一次输出，避免撤销栈里的旧节点连带保留大量 HTML。
export function createNoteWriter() {
  let previous = new Map<Node, string>()
  let container: HTMLDivElement | undefined
  return (editor: Editor): string => {
    const doc = editor.state.doc
    if (doc.childCount < 24) {
      previous.clear()
      return editor.getHTML()
    }

    const next = new Map<Node, string>()
    const serializer = DOMSerializer.fromSchema(editor.schema)
    const parts: string[] = []
    for (let i = 0; i < doc.childCount; i++) {
      const block = doc.child(i)
      // 带顶层 mark 的相邻节点可能共用外层标签，交给完整序列化器。
      if (!block.isBlock || block.marks.length) {
        previous.clear()
        return editor.getHTML()
      }
      let html = previous.get(block)
      if (html === undefined) {
        // 在无浏览上下文的文档中生成 HTML，避免序列化时另行加载笔记里的图片。
        container ??= document.implementation.createHTMLDocument().createElement('div')
        container.replaceChildren(serializer.serializeNode(block, { document: container.ownerDocument }))
        html = container.innerHTML
        container.replaceChildren()
        // 卡片渲染依赖书签、其他组及语言，节点不变时外部数据仍可能更新。
        if (html.includes('data-bm-id')) {
          parts.push(html)
          continue
        }
      }
      next.set(block, html)
      parts.push(html)
    }
    previous = next
    return parts.join('')
  }
}
