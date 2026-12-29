import { expect, it, vi } from 'vitest'
import { Editor, Node } from '@tiptap/core'
import Document from '@tiptap/extension-document'
import Paragraph from '@tiptap/extension-paragraph'
import Text from '@tiptap/extension-text'
import Bold from '@tiptap/extension-bold'
import Heading from '@tiptap/extension-heading'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import History from '@tiptap/extension-history'
import { DOMSerializer } from '@tiptap/pm/model'
import { createNoteWriter } from '../../components/editor/noteHtml.js'
import { UploadedImage } from '../../lib/imageExtension.js'
import { CB_GROUP_IMAGES_PUBLIC_PREFIX } from '../../lib/imageStorage.js'

it('长笔记局部改写、撤销、动态引用和整篇替换与原生 HTML 逐字相同', () => {
  let title = '原名'
  const card = Node.create({
    name: 'inlineCard', inline: true, group: 'inline', atom: true,
    parseHTML: () => [{ tag: 'span[data-bm-id]' }],
    renderHTML: () => ['span', { 'data-bm-id': 'b' }, title],
  })
  const editor = new Editor({
    extensions: [Document, Paragraph, Text, Heading, Bold, History, TaskList, TaskItem, card, UploadedImage],
    content: '<h2>小节</h2>' + '<p><strong>中文 &amp; &lt;</strong> 🌙</p>'.repeat(250)
      + '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>已完成</p></li></ul>'
      + '<p><span data-bm-id="b"></span></p><p><img src="' + CB_GROUP_IMAGES_PUBLIC_PREFIX + 'u/g/1.jpg" width="120" height="80"></p>',
  })
  const write = createNoteWriter()
  const spy = vi.spyOn(DOMSerializer.fromSchema(editor.schema), 'serializeNode')
  try {
    expect(write(editor)).toBe(editor.getHTML())
    title = '改名'
    editor.commands.insertContentAt(2, '新增')
    spy.mockClear()
    const html = write(editor)
    expect(spy).toHaveBeenCalledTimes(2)
    expect(html).toContain('改名')
    expect(html).toBe(editor.getHTML())
    editor.commands.undo()
    expect(write(editor)).toBe(editor.getHTML())
    editor.commands.setContent('<p>替换后的短笔记</p>')
    expect(write(editor)).toBe(editor.getHTML())
  } finally {
    spy.mockRestore()
    editor.destroy()
  }
})

it('图片只在选中时接收删除，切换选中不误删旧图，加载提示不写回正文', () => {
  const editor = new Editor({
    extensions: [Document, Paragraph, Text, UploadedImage],
    content: [1,2].map(i => '<p><img width="200" height="100" src="' + CB_GROUP_IMAGES_PUBLIC_PREFIX + 'u/g/' + i + '.jpg"></p>').join(''),
  })
  const press = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', cancelable: true }))
  try {
    const imgs = editor.view.dom.querySelectorAll('[data-resize-container] img[src]')
    expect(imgs).toHaveLength(2)
    for (const img of imgs) {
      expect(img.getAttribute('loading')).toBe('lazy')
      expect(img.getAttribute('decoding')).toBe('async')
      img.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    }
    expect(editor.view.dom.querySelectorAll('.lv-img-selected')).toHaveLength(1)
    expect(press()).toBe(false)
    expect(editor.getHTML()).toContain('1.jpg')
    expect(editor.getHTML()).not.toContain('2.jpg')
    expect(editor.getHTML()).not.toContain('loading=')
    imgs[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
  } finally {
    editor.destroy()
  }
  expect(press()).toBe(true)
})
