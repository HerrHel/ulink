/**
 * toast.ts — Toast / Confirm / Choice 快捷入口
 *
 * 简洁的同步函数签名，内部委托至 useToastStore。
 * 调用方无需在 setup 内使用 useToastStore()。
 */
import { useToastStore, type ToastExtra } from '../stores/toast.js'

export function toast(msg: string, ok = true): void {
  try { useToastStore().show(msg, ok) } catch { /* Pinia 未初始化 */ }
}

export function toastWithUndo(msg: string, undoFn: () => void, duration = 6000, extra?: ToastExtra): void {
  try { useToastStore().showWithUndo(msg, undoFn, duration, undefined, extra) } catch { /* Pinia 未初始化 */ }
}

/** 带一个动作按钮的提示（如「登录」）：复用撤销 toast 的外观，按钮文字自定义 */
export function toastWithAction(msg: string, actionLabel: string, actionFn: () => void, duration = 8000, extra?: ToastExtra): void {
  try { useToastStore().showWithUndo(msg, actionFn, duration, actionLabel, extra) } catch { /* Pinia 未初始化 */ }
}

/** danger：删除、清空、停止分享等操作传 true，确定按钮显示为红色 */
export function showConfirm(msg: string, danger = false): Promise<boolean> {
  try { return useToastStore().showConfirm(msg, danger) } catch { return Promise.resolve(false) }
}

export function showChoice(message: string, options: Array<{ id: string; label: string; description?: string }>, cancelLabel = '取消'): Promise<string | null> {
  try { return useToastStore().showChoice(message, options, cancelLabel) } catch { return Promise.resolve(null) }
}
