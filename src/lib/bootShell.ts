/**
 * 首屏骨架的撤场（骨架本体在 app.html，说明见 build/plugins/bootShell.ts）。
 *
 * 骨架留到本地书签读完再撤：Vue 挂载时数据还没从 IndexedDB 读出来，过早撤掉会先露出空列表，
 * 随后内容再顶进来。骨架在场时 app.html 的内联样式让 .lv-panel 保持 visibility:hidden。
 */
import { nextTick } from 'vue'
import { whenDataReady } from './dataReady.js'

/** 兜底：本地库打开卡住时也要让界面可用 */
const MAX_WAIT_MS = 3000

export function removeBootShell(): void {
  document.querySelector('.boot')?.remove()
}

export function dismissBootShellWhenReady(): void {
  if (!document.querySelector('.boot')) return
  const timer = setTimeout(removeBootShell, MAX_WAIT_MS)
  void whenDataReady().then(() => nextTick()).then(() => {
    clearTimeout(timer)
    removeBootShell()
  })
}
