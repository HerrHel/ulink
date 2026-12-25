/**
 * editor.js — EditorManager 工具层
 * Phase 5: TipTap 编辑器创建已移至 GroupEditor.vue。
 * 此文件仅保留 EditorManager 工具函数（格式化命令、内容操作），
 * 通过 _editors 注册表访问由 GroupEditor.vue 创建的编辑器实例。
 */
import type { Editor } from '@tiptap/core'
import type { CardPatch } from './groupCards.js'
// ── 纯类型 import：触发 TipTap v3 extension 对 ChainedCommands 的类型 augmentation ──
// 用 `import type {}` 而非副作用 import：编译后被擦除，避免把 tiptap/prosemirror 拉进首屏包
import type {} from '@tiptap/extension-bold'
import type {} from '@tiptap/extension-heading'

// ---------- Editor Registry ----------
const _editors: Record<string, Editor> = {}

/** G1-003：silent setContent 期间为 true，GroupEditor onUpdate 应跳过 syncToStore/_markDirty */
let _silentContentDepth = 0
export function isSilentSetContent(): boolean { return _silentContentDepth > 0 }

interface IEditorManager {
  register(gid: string, editor: Editor): void
  unregister(gid: string): void
  get(gid: string): Editor | null
  getContentHTML(gid: string): string | null
  insertInlineCardHTML(gid: string, html: string): boolean
  toggleBold(gid: string): void
  setHeading(gid: string, level: number): void
  deleteNode(gid: string, attrName: string, attrValue: string): void
  /** 在 silent 上下文中执行，抑制 GroupEditor onUpdate→syncToStore */
  withSilent(fn: () => void): void
  insertAtCoords(gid: string, html: string, clientX: number, clientY: number): boolean
  insertText(gid: string, text: string): boolean
  /** 在光标处插入图片节点（src 为 https 图片 URL；width/height 可选，指定初始显示尺寸） */
  insertImage(gid: string, src: string, alt?: string, width?: number, height?: number): boolean
  /** 远端/程序化写回 notes：不触发 onUpdate→syncToStore 标脏回推 */
  silentSetContent(gid: string, html: string): boolean
  /** 他端移出 / 加入成员：只动对应卡片，保留光标与撤销栈，不标脏。返回新 HTML；编辑器没开返回 null */
  patchCards(gid: string, patch: CardPatch): string | null
}

const editorManager: IEditorManager = {
  register: function (gid: string, editor: Editor): void { _editors[gid] = editor },
  unregister: function (gid: string): void { delete _editors[gid] },
  get: function (gid: string): Editor | null { return _editors[gid] || null },
  getContentHTML: function (gid: string): string | null { const ed = _editors[gid]; if (!ed) return null; try { return ed.getHTML() } catch (_) { return null } },
  insertInlineCardHTML: function (gid: string, html: string): boolean { const ed = _editors[gid]; if (!ed) return false; try { ed.chain().insertContent(html).run(); return true } catch (_) { return false } },

  toggleBold: function (gid: string): void { const ed = _editors[gid]; if (ed) ed.chain().focus().toggleBold().run() },
  setHeading: function (gid: string, level: number): void { const ed = _editors[gid]; if (ed) ed.chain().focus().toggleHeading({ level: level as 1 | 2 | 3 | 4 | 5 | 6 }).run() },

  deleteNode: function (gid: string, attrName: string, attrValue: string): void {
    const ed = _editors[gid]; if (!ed) return
    const toRemove: number[] = []
    ed.state.doc.descendants(function (node: { attrs?: Record<string, string> }, pos: number) {
      if (node.attrs && node.attrs[attrName] === attrValue) toRemove.push(pos)
    })
    toRemove.reverse().forEach(function (p: number) {
      try { ed.chain().deleteRange({ from: p, to: p + 1 }).run() } catch (e: unknown) { console.warn('[Editor] deleteRange error:', e instanceof Error ? e.message : e) }
    })
  },

  withSilent: function (fn: () => void): void {
    _silentContentDepth++
    try { fn() } finally { _silentContentDepth-- }
  },

  insertAtCoords: function (gid: string, html: string, clientX: number, clientY: number): boolean {
    const ed = _editors[gid]; if (!ed) return false
    try {
      const coords = ed.view.posAtCoords({ left: clientX, top: clientY })
      if (coords) {
        ed.chain().insertContentAt(coords.pos, html).run()
        return true
      }
    } catch (e: unknown) { console.warn('[Editor] insertAtCoords fallback:', e instanceof Error ? e.message : e) }
    return this.insertInlineCardHTML(gid, html)
  },
  insertText: function (gid: string, text: string): boolean { const ed = _editors[gid]; if (!ed) return false; try { ed.chain().insertContent(text).run(); return true } catch (_) { return false } },

  insertImage: function (gid: string, src: string, alt?: string, width?: number, height?: number): boolean {
    const ed = _editors[gid]
    if (!ed) return false
    try {
      const attrs: Record<string, unknown> = { src, alt: alt || '' }
      if (typeof width === 'number' && width > 0) attrs.width = Math.round(width)
      if (typeof height === 'number' && height > 0) attrs.height = Math.round(height)
      ed.chain().focus().insertContent({ type: 'image', attrs }).run()
      return true
    } catch (_) {
      return false
    }
  },


  silentSetContent: function (gid: string, html: string): boolean {
    const ed = _editors[gid]
    if (!ed) return false
    _silentContentDepth++
    try {
      ed.commands.setContent(html)
      return true
    } catch (e: unknown) {
      console.warn('[Editor] silentSetContent error:', e instanceof Error ? e.message : e)
      return false
    } finally {
      _silentContentDepth--
    }
  },

  patchCards: function (gid: string, { remove, add = [] }: CardPatch): string | null {
    const ed = _editors[gid]
    if (!ed) return null
    _silentContentDepth++
    try {
      ed.commands.command(({ tr }) => {
        const at: number[] = []
        tr.doc.descendants((node, pos) => {
          if (node.type.name === 'inlineCard' && remove.includes(node.attrs['data-bm-id'])) at.push(pos)
        })
        for (const p of at.reverse()) tr.delete(p, p + 1)
        tr.setMeta('addToHistory', false)
        return true
      })
      const html = add.filter(h => !ed.getHTML().includes(/data-bm-id="[^"]*"/.exec(h)?.[0] ?? h)).join('')
      if (html) {
        const { doc } = ed.state
        // 末段是段落就接在它后面，否则另起一段
        const inside = doc.lastChild?.type.name === 'paragraph'
        ed.chain().setMeta('addToHistory', false)
          .insertContentAt(doc.content.size - (inside ? 1 : 0), inside ? html : `<p>${html}</p>`, { updateSelection: false }).run()
      }
      return ed.getHTML()
    } catch (e: unknown) {
      console.warn('[Editor] patchCards error:', e instanceof Error ? e.message : e)
      return null
    } finally {
      _silentContentDepth--
    }
  },
}

export const EditorManager = editorManager