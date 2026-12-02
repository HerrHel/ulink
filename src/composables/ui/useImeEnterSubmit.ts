/**
 * useImeEnterSubmit.ts — 输入框回车发送的输入法防误发（自 AiWorkspace.vue 拆出）
 *
 * 规则：
 * 1. 输入法拼写中（isComposing / keyCode 229）放行给 IME 选词，绝不提交；
 * 2. Chrome on Windows 在 Enter 确认拼音后会伴生一个尾随 Enter keydown：compositionend 后
 *    60ms 内的 Enter 既不发送也不换行；
 * 3. Shift+Enter 换行；Enter / Ctrl(Cmd)+Enter 发送；
 * 4. 其他按键交给 onOtherKey（斜杠指令联想、输入历史等）。
 */
import { onUnmounted, ref } from 'vue'

export interface ImeEnterSubmitOptions {
  /** 发送前把 DOM 当前值同步回 v-model（防御 v-model 尚未 flush 的极端场景） */
  syncValue: (value: string) => void
  submit: () => void
  onOtherKey?: (e: KeyboardEvent) => void
}

export function useImeEnterSubmit(opts: ImeEnterSubmitOptions) {
  const isComposing = ref(false)
  const compositionJustEnded = ref(false)
  // 多次 compositionend 各起一个 60ms timer 且不 clear 时，旧 timer 会提前把
  // compositionJustEnded 复位，导致尾随 Enter 误提交。保存 handle 并清除上一个 timer（#42）。
  let compositionEndTimer: ReturnType<typeof setTimeout> | null = null

  function onCompositionStart() {
    isComposing.value = true
    compositionJustEnded.value = false
    if (compositionEndTimer) { clearTimeout(compositionEndTimer); compositionEndTimer = null }
  }

  function onCompositionEnd(e: CompositionEvent) {
    isComposing.value = false
    compositionJustEnded.value = true
    if (compositionEndTimer) clearTimeout(compositionEndTimer)
    compositionEndTimer = setTimeout(() => {
      compositionJustEnded.value = false
      compositionEndTimer = null
    }, 60)

    const target = e.target as HTMLTextAreaElement
    if (target && target.value !== undefined) opts.syncValue(target.value)
  }

  function onKeyDown(e: KeyboardEvent) {
    if (isComposing.value || e.isComposing || e.keyCode === 229) return

    const isEnter = e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter' || e.keyCode === 13

    if (compositionJustEnded.value) {
      if (isEnter) e.preventDefault()
      return
    }

    if (isEnter && e.shiftKey && !e.ctrlKey && !e.metaKey) return

    if (isEnter) {
      e.preventDefault()
      e.stopPropagation()
      const ta = e.target as HTMLTextAreaElement | null
      if (ta && typeof ta.value === 'string' && ta.value) opts.syncValue(ta.value)
      opts.submit()
      return
    }

    opts.onOtherKey?.(e)
  }

  onUnmounted(() => {
    if (compositionEndTimer) clearTimeout(compositionEndTimer)
  })

  return { onCompositionStart, onCompositionEnd, onKeyDown }
}
