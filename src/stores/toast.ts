/**
 * toast.ts — Toast / Confirm / Undo / Choice 状态 Store
 *
 * Toast / Confirm / Undo / Choice 全部走 Pinia action，无模块级可变状态；
 */
import { ref, reactive } from 'vue'
import { defineStore } from 'pinia'
import { TOAST_FADE_MS, TOAST_REMOVE_MS } from '../config/constants.js'

interface ToastItem {
  id: number
  ok: boolean
  msg: string
  opacity: string
  transform: string
  transition: string
}

/** detail：另起一行的小字（如分类与收藏时间），标题再长也不会被挤掉 */
export interface ToastExtra { label: string; run: () => void; detail?: string }

interface UndoToast {
  msg: string
  undoFn: () => void
  /** 动作按钮文字；缺省为「撤销」 */
  actionLabel?: string
  /** 另一个动作（如「修改」），排在主按钮前；有它就不再显示「确定」，避免按钮过多 */
  extra?: ToastExtra
  countdown: number
  cls: string
}

interface ChoiceOption {
  id: string
  label: string
  description?: string
}

interface ChoiceDialog {
  message: string
  options: ChoiceOption[]
  cancelLabel?: string
}

export const useToastStore = defineStore('toast', () => {
  const toasts = ref<ToastItem[]>([])
  const undoToast = ref<UndoToast | null>(null)
  const confirmOpen = ref(false)
  const confirmMessage = ref('')
  /** 删除、清空等不可轻易挽回的操作：确定按钮用红色 */
  const confirmDanger = ref(false)
  const choiceOpen = ref(false)
  const choiceDialog = ref<ChoiceDialog | null>(null)

  let toastIdCounter = 0
  let _confirmResolve: ((value: boolean) => void) | null = null
  let _choiceResolve: ((value: string | null) => void) | null = null
  let _dismissTimer: ReturnType<typeof setTimeout> | null = null
  let _countdownTimer: ReturnType<typeof setInterval> | null = null
  let _undoGeneration = 0

  // ── Toast ──

  function show(msg: string, ok = true) {
    const id = ++toastIdCounter
    // 必须用 reactive：ref([]) 中 push 后模板持有的是 proxy，改原始对象不会触发渲染
    const item = reactive<ToastItem>({
      id, ok, msg,
      opacity: '1', transform: '', transition: '',
    })
    toasts.value.push(item)

    setTimeout(() => {
      item.opacity = '0'
      item.transform = 'translateY(-12px)'
      item.transition = 'all 0.25s ease-in'
    }, TOAST_FADE_MS)

    setTimeout(() => {
      const idx = toasts.value.findIndex(t => t.id === id)
      if (idx !== -1) toasts.value.splice(idx, 1)
    }, TOAST_REMOVE_MS)
  }

  // ── Undo Toast ──

  function showWithUndo(msg: string, undoFn: () => void, duration = 6000, actionLabel?: string, extra?: ToastExtra) {
    dismissUndo()
    // dismissUndo 为旧 toast 建的 300ms 退场 timer 占用了 _dismissTimer；
    // 下面要覆盖该引用，必须先取消它，否则旧 timer 会在 300ms 后清掉新 toast。
    if (_dismissTimer) {
      clearTimeout(_dismissTimer)
      _dismissTimer = null
    }

    const gen = ++_undoGeneration
    undoToast.value = {
      msg,
      undoFn,
      actionLabel,
      extra,
      countdown: Math.ceil(duration / 1000),
      cls: '',
    }

    setTimeout(() => {
      if (undoToast.value && gen === _undoGeneration) {
        undoToast.value.cls = 'undo-toast-in'
      }
    }, 10)

    let remaining = duration
    _countdownTimer = setInterval(() => {
      remaining -= 1000
      if (gen !== _undoGeneration) {
        if (_countdownTimer) { clearInterval(_countdownTimer); _countdownTimer = null }
        return
      }
      if (undoToast.value && remaining > 0) {
        undoToast.value.countdown = Math.ceil(remaining / 1000)
      }
    }, 1000)

    _dismissTimer = setTimeout(() => {
      if (gen === _undoGeneration) dismissUndo()
    }, duration)
  }

  function dismissUndo() {
    if (_countdownTimer) {
      clearInterval(_countdownTimer)
      _countdownTimer = null
    }
    if (_dismissTimer) {
      clearTimeout(_dismissTimer)
      _dismissTimer = null
    }
    if (undoToast.value) {
      const gen = _undoGeneration
      undoToast.value.cls = 'undo-toast-out'
      // 动画 300ms 后清除 DOM；generation 校验防止旧退场回调清掉新一轮 toast
      _dismissTimer = setTimeout(() => {
        if (gen !== _undoGeneration) return
        _dismissTimer = null
        undoToast.value = null
      }, 300)
    }
  }

  // ── Confirm Dialog ──

  function showConfirm(msg: string, danger = false): Promise<boolean> {
    confirmMessage.value = msg
    confirmDanger.value = danger
    confirmOpen.value = true

    return new Promise((resolve) => {
      // 若已有挂起的 confirm 则先拒绝
      if (_confirmResolve) _confirmResolve(false)
      _confirmResolve = resolve
    })
  }

  function resolveConfirm(confirmed: boolean) {
    confirmOpen.value = false
    if (_confirmResolve) {
      _confirmResolve(confirmed)
      _confirmResolve = null
    }
  }

  function onConfirmOpenChange(open: boolean) {
    confirmOpen.value = open
    if (!open && _confirmResolve) {
      _confirmResolve(false)
      _confirmResolve = null
    }
  }

  // ── Choice Dialog ──

  function showChoice(message: string, options: ChoiceOption[], cancelLabel = '取消'): Promise<string | null> {
    choiceDialog.value = { message, options, cancelLabel }
    choiceOpen.value = true

    return new Promise((resolve) => {
      // 若已有挂起的 choice 则先取消
      if (_choiceResolve) _choiceResolve(null)
      _choiceResolve = resolve
    })
  }

  function resolveChoice(optionId: string | null) {
    choiceOpen.value = false
    if (_choiceResolve) {
      _choiceResolve(optionId)
      _choiceResolve = null
    }
  }

  function onChoiceOpenChange(open: boolean) {
    choiceOpen.value = open
    if (!open && _choiceResolve) {
      _choiceResolve(null)
      _choiceResolve = null
    }
  }

  return {
    toasts, undoToast, confirmOpen, confirmMessage, confirmDanger, choiceOpen, choiceDialog,
    show, showWithUndo, dismissUndo,
    showConfirm, resolveConfirm, onConfirmOpenChange,
    showChoice, resolveChoice, onChoiceOpenChange,
  }
})
