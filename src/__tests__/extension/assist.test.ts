import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// 划词按钮 assist.js 是直接注入网页的普通脚本，这里按原文执行
const source = readFileSync(resolve(process.cwd(), 'extension/assist.js'), 'utf8')
const QUOTE = '系统提前5天放票'

type Reply = { text: string }
let rect: { left: number; top: number; width: number; height: number }
let onMessage: (msg: unknown, sender: unknown, reply: (r: Reply) => void) => void
let sendMessage: ReturnType<typeof vi.fn>
let shadow: ShadowRoot | null
let cleanups: Array<() => void>

const host = () => document.querySelector('[data-ulink-assist]')
const frame = () => shadow!.querySelector('iframe')!
const mouse = (type: string, buttons = 0, target: EventTarget = document.body) =>
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, buttons }))
const scroll = () => window.dispatchEvent(new Event('scroll'))
const settle = () => vi.advanceTimersByTime(300)

async function load(hidden = false) {
  sendMessage = vi.fn(async () => ({ hidden }))
  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage,
      getURL: (p: string) => `about:blank#${p}`,
      onMessage: { addListener: (fn: typeof onMessage) => { onMessage = fn } },
    },
  })
  new Function(source)()
  await vi.advanceTimersByTimeAsync(0)
}

function setSelection(node: Node) {
  const range = document.createRange()
  range.selectNodeContents(node)
  const sel = getSelection()!
  sel.removeAllRanges()
  sel.addRange(range)
  document.dispatchEvent(new Event('selectionchange'))
}

/** 像用户那样拖选一段文字 */
function select(node: Node = document.querySelector('#text')!) {
  mouse('mousedown', 1)
  setSelection(node)
  mouse('mouseup')
  settle()
}

function take(): string {
  let text = ''
  onMessage({ type: 'ASSIST_TAKE_SELECTION' }, null, r => { text = r.text })
  return text
}

describe('划词按钮', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = `<div id="box"><p id="text">${QUOTE}</p></div><p id="other">另外一句话</p><div id="edit" contenteditable="true">正在写的字</div>`
    rect = { left: 100, top: 200, width: 300, height: 20 }
    Range.prototype.getBoundingClientRect = () => new DOMRect(rect.left, rect.top, rect.width, rect.height)
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1000)
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(800)
    shadow = null
    const attach = Element.prototype.attachShadow
    vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
      shadow = attach.call(this, init)
      return shadow
    })
    // 每个用例都重新注入一次脚本，旧的监听要拆掉
    cleanups = []
    for (const target of [document, window]) {
      const add = target.addEventListener.bind(target)
      vi.spyOn(target, 'addEventListener').mockImplementation((type: string, fn: unknown, opts?: unknown) => {
        add(type, fn as EventListener, opts as boolean)
        cleanups.push(() => target.removeEventListener(type, fn as EventListener, opts as boolean))
      })
    }
  })

  afterEach(() => {
    cleanups.forEach(fn => fn())
    getSelection()!.removeAllRanges()
    host()?.remove()
    delete (window as unknown as Record<string, unknown>).__ulinkAssist
    delete (Range.prototype as unknown as Record<string, unknown>).getBoundingClientRect
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('网页自己滚动时按钮不消失，并跟到选区的新位置', async () => {
    await load()
    select()
    expect(frame().style.top).toBe('228px')
    const before = frame()
    rect.top = 120
    scroll()
    expect(host()).not.toBeNull()
    settle()
    expect(frame()).toBe(before)
    expect(frame().style.top).toBe('148px')
    expect(take()).toBe(QUOTE)
  })

  it('选区滚出窗口时收起，滚回来再出现', async () => {
    await load()
    select()
    rect.top = -50
    scroll(); settle()
    expect(host()).toBeNull()
    rect.top = 300
    scroll(); settle()
    expect(frame().style.top).toBe('328px')
  })

  it('选区被内部滚动区域卷走时收起', async () => {
    await load()
    const box = document.querySelector<HTMLElement>('#box')!
    box.style.overflow = 'auto'
    vi.spyOn(box, 'scrollHeight', 'get').mockReturnValue(2000)
    vi.spyOn(box, 'clientHeight', 'get').mockReturnValue(200)
    box.getBoundingClientRect = () => new DOMRect(0, 150, 600, 200)
    select()
    expect(host()).not.toBeNull()
    rect.top = 400
    box.dispatchEvent(new Event('scroll')); settle()
    expect(host()).toBeNull()
    rect.top = 180
    box.dispatchEvent(new Event('scroll')); settle()
    expect(host()).not.toBeNull()
  })

  it('按 Esc 后滚动、再按 Shift 都不再出现，重新选中才出现', async () => {
    await load()
    select()
    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape' }))
    expect(host()).toBeNull()
    scroll(); settle()
    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift' })); settle()
    expect(host()).toBeNull()
    expect(take()).toBe('')
    select()
    expect(host()).not.toBeNull()
  })

  it('点保存取走文字后滚动不再出现，也取不到第二次；换一句可以接着存', async () => {
    await load()
    select()
    expect(take()).toBe(QUOTE)
    scroll(); settle()
    expect(host()).toBeNull()
    expect(take()).toBe('')
    select(document.querySelector('#other')!)
    expect(take()).toBe('另外一句话')
  })

  it('滚动时选区已经没了就收起并清掉文字', async () => {
    await load()
    select()
    getSelection()!.removeAllRanges()
    scroll(); settle()
    expect(host()).toBeNull()
    expect(take()).toBe('')
  })

  it('按住鼠标拖选、页面跟着滚动时不显示，松开后才出现', async () => {
    await load()
    select()
    mouse('mousedown', 1)
    setSelection(document.querySelector('#other')!)
    scroll(); settle()
    expect(host()).toBeNull()
    mouse('mouseup'); settle()
    expect(take()).toBe('另外一句话')
  })

  it('拖滚动条收不到 mouseup，松开后鼠标一动就恢复', async () => {
    await load()
    select()
    mouse('mousedown', 1, document.documentElement)
    rect.top = 260
    scroll(); settle()
    expect(host()).toBeNull()
    mouse('mousemove', 1); settle()
    expect(host()).toBeNull()
    mouse('mousemove'); settle()
    expect(frame().style.top).toBe('288px')
  })

  it('可编辑区域里选中、在此网站隐藏、关闭功能后，滚动也不出现', async () => {
    await load()
    select(document.querySelector('#edit')!)
    scroll(); settle()
    expect(host()).toBeNull()
    select()
    expect(host()).not.toBeNull()
    onMessage({ type: 'ASSIST_OFF' }, null, () => {})
    scroll(); settle()
    select()
    expect(host()).toBeNull()
  })

  it('打开时就已在此网站隐藏：不出现', async () => {
    await load(true)
    select()
    scroll(); settle()
    expect(host()).toBeNull()
  })

  it('滚动和重新摆放都不向外发送选中的文字', async () => {
    await load()
    select()
    for (let i = 0; i < 5; i++) { rect.top += 10; scroll(); settle() }
    expect(sendMessage.mock.calls).toEqual([[{ type: 'ASSIST_STATE' }]])
    expect(frame().src).not.toContain(encodeURIComponent(QUOTE))
  })
})
