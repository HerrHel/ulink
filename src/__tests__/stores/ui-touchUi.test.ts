/**
 * ui.touchUi —— 交互方式判定：只有「窄屏且没有鼠标」才用触屏交互
 * 布局仍看 isMobile；右键 / 长按、拖拽、键盘导航看 touchUi。
 */
import { describe, it, expect } from 'vitest'
import { useUIStore } from '../../stores/ui.js'

describe('ui.touchUi', () => {
  it.each([
    { isMobile: true, finePointer: false, touchUi: true, desc: '手机：窄屏 + 触屏' },
    { isMobile: true, finePointer: true, touchUi: false, desc: '扩展侧边栏 / 拉窄的电脑窗口：窄屏 + 鼠标' },
    { isMobile: false, finePointer: true, touchUi: false, desc: '电脑宽屏' },
    { isMobile: false, finePointer: false, touchUi: false, desc: '宽屏触屏（平板横屏）维持原有电脑交互' },
  ])('$desc → touchUi=$touchUi', ({ isMobile, finePointer, touchUi }) => {
    const ui = useUIStore()
    ui.isMobile = isMobile
    ui.setFinePointer(finePointer)
    expect(ui.touchUi).toBe(touchUi)
  })

  it('插拔鼠标时跟着变', () => {
    const ui = useUIStore()
    ui.isMobile = true
    ui.setFinePointer(false)
    expect(ui.touchUi).toBe(true)
    ui.setFinePointer(true)
    expect(ui.touchUi).toBe(false)
  })
})
