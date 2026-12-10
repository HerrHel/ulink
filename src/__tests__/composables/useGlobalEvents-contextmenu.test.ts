import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { reactive, defineComponent, h } from 'vue'
import { mount } from '@vue/test-utils'

const mockUI = reactive({
  shareMode: false,
  batchMode: false,
  activeView: 'bookmarks',
  isMobile: false,
  finePointer: false,
  ctxCard: null as any,
  ctxGid: null as any,
  setMobile: vi.fn(),
})

vi.mock('../../stores/ui.js', () => ({
  useUIStore: () => mockUI,
}))

vi.mock('../../stores/e2e.js', () => ({
  useE2EStore: () => ({ isUnlocked: false, resetLockTimer: vi.fn() }),
}))

vi.mock('../../stores/vault.js', () => ({
  useVaultStore: () => ({ isVaultUnlocked: false, resetLockTimer: vi.fn() }),
}))

vi.mock('../../stores/attrDropdown.js', () => ({
  useAttrDropdownStore: () => ({ isOpen: false, close: vi.fn() }),
}))

vi.mock('../../stores/overlay.js', () => ({
  useMentionStore: () => ({ isOpen: false, close: vi.fn() }),
}))

vi.mock('../../composables/ui/useUI.js', () => ({
}))

vi.mock('../../utils.js', () => ({
  isMobile: () => mockUI.isMobile,
  isTouchInteraction: () => mockUI.isMobile && !mockUI.finePointer,
}))

import { useGlobalEvents, isEditableContextTarget } from '../../composables/useGlobalEvents.js'

describe('useGlobalEvents — contextmenu 右键菜单分流测试', () => {
  let container: HTMLDivElement

  beforeEach(() => {
    mockUI.shareMode = false
    mockUI.batchMode = false
    mockUI.activeView = 'bookmarks'
    mockUI.isMobile = false
    mockUI.finePointer = false
    mockUI.ctxCard = null
    mockUI.ctxGid = null

    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
    document.body.innerHTML = ''
    vi.clearAllMocks()
  })

  function createTestHarness(onShowCtxMenu: (e: MouseEvent, type: string, id: string) => void) {
    const Comp = defineComponent({
      setup() {
        useGlobalEvents({ onShowCtxMenu })
        return () => h('div', { class: 'test-harness' })
      },
    })
    return mount(Comp, { attachTo: container })
  }

  it('书签视图下在 #panelContent 空白处右键，应触发 grid-empty 菜单并阻止原生行为', () => {
    mockUI.activeView = 'bookmarks'
    const onShowCtxMenu = vi.fn()
    const wrapper = createTestHarness(onShowCtxMenu)

    const panel = document.createElement('div')
    panel.id = 'panelContent'
    const emptyArea = document.createElement('div')
    emptyArea.className = 'panel-blank'
    panel.appendChild(emptyArea)
    container.appendChild(panel)

    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
    })
    emptyArea.dispatchEvent(event)

    expect(onShowCtxMenu).toHaveBeenCalledWith(expect.anything(), 'grid-empty', '')
    expect(event.defaultPrevented).toBe(true)

    wrapper.unmount()
  })

  function rightClickBlank() {
    const panel = document.createElement('div')
    panel.id = 'panelContent'
    const emptyArea = document.createElement('div')
    panel.appendChild(emptyArea)
    container.appendChild(panel)
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    emptyArea.dispatchEvent(event)
    return event
  }

  it('窄屏 + 鼠标（扩展侧边栏、拉窄的电脑窗口）：照常弹自定义右键菜单', () => {
    mockUI.isMobile = true
    mockUI.finePointer = true
    const onShowCtxMenu = vi.fn()
    const wrapper = createTestHarness(onShowCtxMenu)
    const event = rightClickBlank()
    expect(onShowCtxMenu).toHaveBeenCalledWith(expect.anything(), 'grid-empty', '')
    expect(event.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  it('窄屏 + 触屏（手机）：不弹自定义菜单，交给长按', () => {
    mockUI.isMobile = true
    mockUI.finePointer = false
    const onShowCtxMenu = vi.fn()
    const wrapper = createTestHarness(onShowCtxMenu)
    const event = rightClickBlank()
    expect(onShowCtxMenu).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  it('AI 工作台视图下在 #panelContent 内右键，应直接放行原生右键菜单且不触发 grid-empty', () => {
    mockUI.activeView = 'ai'
    const onShowCtxMenu = vi.fn()
    const wrapper = createTestHarness(onShowCtxMenu)

    const panel = document.createElement('div')
    panel.id = 'panelContent'
    const aiWorkspace = document.createElement('div')
    aiWorkspace.className = 'ai-workspace'
    const chatStream = document.createElement('div')
    chatStream.className = 'chat-stream'
    aiWorkspace.appendChild(chatStream)
    panel.appendChild(aiWorkspace)
    container.appendChild(panel)

    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
    })
    chatStream.dispatchEvent(event)

    // 不调用 onShowCtxMenu，不阻止默认行为
    expect(onShowCtxMenu).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)

    wrapper.unmount()
  })

  it('任何视图下点击在 .chat-stream / .chat-panel-shell 等聊天元素时，均放行原生菜单', () => {
    mockUI.activeView = 'bookmarks' // 即使处于书签视图（如侧边抽屉打开 AI 聊天）
    const onShowCtxMenu = vi.fn()
    const wrapper = createTestHarness(onShowCtxMenu)

    const chatShell = document.createElement('div')
    chatShell.className = 'chat-panel-shell'
    const msg = document.createElement('div')
    msg.className = 'user-msg'
    chatShell.appendChild(msg)
    container.appendChild(chatShell)

    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
    })
    msg.dispatchEvent(event)

    expect(onShowCtxMenu).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)

    wrapper.unmount()
  })

  it('移动端 / 窄屏（isMobile=true）下文本输入框、textarea、select 与 contenteditable=true 均放行原生菜单', () => {
    mockUI.isMobile = true
    const onShowCtxMenu = vi.fn()
    const wrapper = createTestHarness(onShowCtxMenu)

    const input = document.createElement('input')
    input.type = 'text'
    const pwInput = document.createElement('input')
    pwInput.type = 'password'
    const roInput = document.createElement('input')
    roInput.readOnly = true
    const textarea = document.createElement('textarea')
    const select = document.createElement('select')
    const ce = document.createElement('div')
    ce.setAttribute('contenteditable', 'true')
    const ceChild = document.createElement('p')
    ce.appendChild(ceChild)
    container.append(input, pwInput, roInput, textarea, select, ce)

    for (const target of [input, pwInput, roInput, textarea, select, ceChild]) {
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
      target.dispatchEvent(ev)
      expect(ev.defaultPrevented).toBe(false)
    }
    expect(onShowCtxMenu).not.toHaveBeenCalled()

    // 非文本 checkbox 在移动端仍阻止默认菜单
    const chk = document.createElement('input')
    chk.type = 'checkbox'
    container.appendChild(chk)
    const chkEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    chk.dispatchEvent(chkEv)
    expect(chkEv.defaultPrevented).toBe(true)

    wrapper.unmount()
  })

  it('分享只读态下弹窗内输入框右键放行原生菜单，卡片自身仍拦截', () => {
    mockUI.shareMode = { kind: 'group', id: 'g1' } as any
    const onShowCtxMenu = vi.fn()
    const wrapper = createTestHarness(onShowCtxMenu)

    const input = document.createElement('input')
    const card = document.createElement('div')
    card.className = 'card'
    card.dataset.id = 'b1'
    container.append(input, card)

    const inputEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    input.dispatchEvent(inputEv)
    expect(inputEv.defaultPrevented).toBe(false)

    const cardEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    card.dispatchEvent(cardEv)
    expect(cardEv.defaultPrevented).toBe(true)
    expect(onShowCtxMenu).not.toHaveBeenCalled()

    wrapper.unmount()
  })

  it('书签卡片内 .card-notes 进入行内编辑（contenteditable="true"）时放行原生菜单，退出编辑后恢复卡片右键菜单', () => {
    const onShowCtxMenu = vi.fn()
    const wrapper = createTestHarness(onShowCtxMenu)

    const card = document.createElement('div')
    card.className = 'card'
    card.dataset.id = 'b1'
    const notes = document.createElement('div')
    notes.className = 'card-notes'
    notes.setAttribute('contenteditable', 'true')
    card.appendChild(notes)
    container.appendChild(card)

    const editEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    notes.dispatchEvent(editEv)
    expect(editEv.defaultPrevented).toBe(false)
    expect(onShowCtxMenu).not.toHaveBeenCalled()

    notes.removeAttribute('contenteditable')
    const cardEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    notes.dispatchEvent(cardEv)
    expect(cardEv.defaultPrevented).toBe(true)
    expect(onShowCtxMenu).toHaveBeenCalledWith(expect.anything(), 'card', 'b1')

    wrapper.unmount()
  })

  it('TipTap 笔记内嵌书签卡片（contenteditable="false"）仍触发自定义 group-card 菜单，正文文本放行原生菜单', () => {
    const onShowCtxMenu = vi.fn()
    const wrapper = createTestHarness(onShowCtxMenu)

    const gCard = document.createElement('div')
    gCard.className = 'group-card'
    gCard.dataset.groupId = 'g1'
    const body = document.createElement('div')
    body.className = 'group-body'
    const tiptap = document.createElement('div')
    tiptap.className = 'group-tiptap'
    tiptap.setAttribute('contenteditable', 'true')
    const p = document.createElement('p')
    const chip = document.createElement('span')
    chip.className = 'group-inline-card'
    chip.setAttribute('contenteditable', 'false')
    chip.setAttribute('data-bm-id', 'b9')
    const chipName = document.createElement('span')
    chipName.className = 'gic-name'
    chip.appendChild(chipName)
    p.appendChild(chip)
    tiptap.appendChild(p)
    body.appendChild(tiptap)
    gCard.appendChild(body)
    container.appendChild(gCard)

    const pEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    p.dispatchEvent(pEv)
    expect(pEv.defaultPrevented).toBe(false)
    expect(onShowCtxMenu).not.toHaveBeenCalled()

    const chipEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    chipName.dispatchEvent(chipEv)
    expect(chipEv.defaultPrevented).toBe(true)
    expect(onShowCtxMenu).toHaveBeenCalledWith(expect.anything(), 'group-card', 'b9')

    wrapper.unmount()
  })

  it('isEditableContextTarget 能正确处理 Text 节点并识别 #detailPanel 聊天区域', () => {
    const ce = document.createElement('div')
    ce.setAttribute('contenteditable', 'true')
    const text = document.createTextNode('hello')
    ce.appendChild(text)
    container.appendChild(ce)
    expect(isEditableContextTarget(text)).toBe(true)

    const onShowCtxMenu = vi.fn()
    const wrapper = createTestHarness(onShowCtxMenu)
    const detailPanel = document.createElement('div')
    detailPanel.id = 'detailPanel'
    const dock = document.createElement('div')
    dock.className = 'chat-input-dock'
    detailPanel.appendChild(dock)
    container.appendChild(detailPanel)

    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    dock.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(false)
    expect(onShowCtxMenu).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
