/**
 * 离线时的按需加载弹窗。
 *
 * 弹窗代码首次打开才下载，离线能不能打开取决于 Service Worker 的预缓存是否装好。首次访问还没装完
 * 就断网时，这次下载注定失败，而浏览器会记住失败的模块，联网后也只能整页刷新才恢复。
 * 所以这种情况干脆不发请求：提示一句、收起打开状态，等联网后在后台下好，用户再点即可打开。
 * 联网但没下载成功（弱网、旧版本文件已撤下）同样提示并收起，下次点再重新下载。
 */
import { defineAsyncComponent, defineComponent, onBeforeUnmount, onMounted, type Component } from 'vue'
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
  // 只在用户正等着它打开时提示；后台补下载失败不打扰
  let waiting = false
  return defineAsyncComponent({
    // 下载失败时 chunkLoadRecovery 会拦下报错，import() 可能兑现为空：不当成失败处理就再也打不开
    loader: () => chunkReachable().then(load).then((mod) => {
      if (!mod?.default) throw new Error('弹窗代码没有下载成功')
      return mod
    }),
    onError(_err, _retry, fail) {
      if (waiting) {
        toast(t('common.loadFailedRetry'), false)
        close()
      }
      fail()
    },
    // 下载期间每次打开都会挂载它，借此在离线时逐次提示
    loadingComponent: defineComponent({
      inheritAttrs: false,
      setup() {
        onBeforeUnmount(() => { waiting = false })
        onMounted(() => {
          waiting = true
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
