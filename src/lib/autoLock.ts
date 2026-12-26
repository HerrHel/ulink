/**
 * autoLock.ts — 主密码 / 私密空间共用的自动锁定：无操作超时、页面放到后台过久
 *
 * 判断看时钟而不只靠定时器：电脑休眠时定时器不走，唤醒后页面先恢复可见、用户随手一动就会把
 * 倒计时重新归零，等于从没锁过。所以每次恢复可见、获得焦点、有操作时都先核对是否早该锁了。
 */
export interface AutoLockOptions {
  /** 无操作多久后锁定 */
  idleMs: number
  /** 页面隐藏多久后锁定 */
  hiddenMs: number
  isUnlocked: () => boolean
  lock: () => void
}

export function createAutoLock({ idleMs, hiddenMs, isUnlocked, lock }: AutoLockOptions) {
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null
  let handler: (() => void) | null = null
  let idleAt = 0
  let hiddenAt = 0

  const overdue = () => {
    const now = Date.now()
    return (!!idleAt && now >= idleAt) || (!!hiddenAt && now >= hiddenAt)
  }

  function clearHidden() {
    if (hiddenTimer) { clearTimeout(hiddenTimer); hiddenTimer = null }
    hiddenAt = 0
  }

  /** 已锁定：停掉所有倒计时（监听保留，下次解锁继续用） */
  function stop() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
    idleAt = 0
    clearHidden()
  }

  /** 解锁后、有操作时调用：重新开始倒计时；早该锁的直接锁 */
  function touch() {
    if (!isUnlocked()) { stop(); return }
    if (overdue()) { lock(); return }
    if (idleTimer) clearTimeout(idleTimer)
    idleAt = Date.now() + idleMs
    idleTimer = setTimeout(lock, idleMs)
  }

  function onChange() {
    if (document.visibilityState === 'hidden') {
      if (hiddenTimer) clearTimeout(hiddenTimer)
      hiddenAt = Date.now() + hiddenMs
      hiddenTimer = setTimeout(lock, hiddenMs)
      return
    }
    if (isUnlocked() && overdue()) { lock(); return }
    clearHidden()
  }

  function watch() {
    if (typeof document === 'undefined' || handler) return
    handler = onChange
    document.addEventListener('visibilitychange', handler)
    window.addEventListener('focus', handler)
  }

  function unwatch() {
    if (handler) {
      document.removeEventListener('visibilitychange', handler)
      window.removeEventListener('focus', handler)
      handler = null
    }
    clearHidden()
  }

  return { touch, stop, watch, unwatch }
}
