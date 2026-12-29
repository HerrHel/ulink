/**
 * 离线时的按需加载弹窗。
 *
 * 弹窗代码首次打开才下载，离线能不能打开取决于 Service Worker 的预缓存是否装好。首次访问还没装完
 * 就断网时，这次下载注定失败，而浏览器会记住失败的模块，联网后也只能整页刷新才恢复。
 * 所以这种情况干脆不发请求：提示一句、收起打开状态，等联网后在后台下好，用户再点即可打开。
 */
import { defineAsyncComponent, defineComponent, onMounted, type Component } from 'vue'
import { t } from '../i18n/index.js'
import { toast } from './toast.js'

/** 离线且没有 Service Worker 接管：没下载过的分包肯定拿不到 */
export function isChunkBlocked(): boolean {
  return navigator.onLine === false && !navigator.serviceWorker?.controller
}

/** 等到可以下载分包为止（联网，或离线缓存装好并接管） */
export function chunkReachable(): Promise<void> {
  if (!isChunkBlocked()) return Promise.resolve()
  return new Promise((resolve) => {
    const sw = navigator.serviceWorker as ServiceWorkerContainer | undefined
    const check = () => {
      if (isChunkBlocked()) return
      window.removeEventListener('online', check)
      sw?.removeEventListener('controllerchange', check)
      resolve()
    }
    window.addEventListener('online', check)
    sw?.addEventListener('controllerchange', check)
  })
}

/** 按需加载的弹窗；`close` 收起它的打开状态，否则界面会以为有个看不见的弹窗开着 */
export function lazyModal<T extends Component>(load: () => Promise<{ default: T }>, close: () => void): T {
  return defineAsyncComponent({
    loader: () => chunkReachable().then(load),
    // 下载期间每次打开都会挂载它，借此在离线时逐次提示
    loadingComponent: defineComponent({
      inheritAttrs: false,
      setup() {
        onMounted(() => {
          if (!isChunkBlocked()) return
          toast(t('common.offlineCannotOpen'), false)
          close()
        })
        return () => null
      },
    }),
    delay: 0,
  }) as T
}
