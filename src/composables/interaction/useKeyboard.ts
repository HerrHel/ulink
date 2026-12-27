/**
 * useKeyboard — 全局键盘快捷键 + 导航历史
 * 管理 Ctrl+K (搜索)、Ctrl+N (新建)、Escape (关闭)、
 * Ctrl+Z/Y (撤销/重做)、Tab (模态框焦点循环) 等快捷键，
 * 以及浏览器前进/后退按钮的导航状态恢复。
 */
import { onMounted, onUnmounted } from 'vue'
import { _onGlobalKeydown, restoreNavState } from './useKeyboardOps.js'

let _refCount = 0

/**
 * 输入法选词时按的回车不能触发输入框的「回车提交」（macOS / Firefox 会把它当普通 Enter 派发，
 * Vue 的 .enter 修饰符也不看 isComposing）。各弹窗的输入框很多，在捕获阶段统一拦一次。
 * Windows 的 Chrome 选完词还会紧跟着补发一个普通回车，compositionend 后 60ms 内的一并吞掉。
 * 只管 input / textarea：富文本编辑器自己会处理组合输入。
 */
let _composedAt = -Infinity
export function _markComposed() { _composedAt = performance.now() }
export function _swallowImeEnter(e: KeyboardEvent) {
  if (e.key !== 'Enter' || !/^(INPUT|TEXTAREA)$/.test((e.target as HTMLElement | null)?.tagName || '')) return
  const composing = e.isComposing || e.keyCode === 229
  if (!composing && performance.now() - _composedAt >= 60) return
  if (!composing) e.preventDefault()
  e.stopImmediatePropagation()
}

export function useKeyboard() {
  function onPopState(e: PopStateEvent) { if (e.state) restoreNavState(e.state) }

  onMounted(() => {
    if (_refCount === 0) {
      window.addEventListener('compositionend', _markComposed, true)
      window.addEventListener('keydown', _swallowImeEnter, true)
      document.addEventListener('keydown', _onGlobalKeydown)
    }
    _refCount++
    window.addEventListener('popstate', onPopState)
  })

  onUnmounted(() => {
    _refCount--
    if (_refCount === 0) {
      window.removeEventListener('compositionend', _markComposed, true)
      window.removeEventListener('keydown', _swallowImeEnter, true)
      document.removeEventListener('keydown', _onGlobalKeydown)
    }
    window.removeEventListener('popstate', onPopState)
  })
}
