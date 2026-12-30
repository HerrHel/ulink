/**
 * chunkLoadRecovery 单测：旧 HTML 指向已清理的 hashed asset → 清缓存 + 刷新一次；
 * 60s 内不重复自愈（防刷新死循环）；非本站 /assets/ 资源不触发。
 */
import { describe, it, expect, vi } from 'vitest'
import { holdReload, installChunkLoadRecovery, loadOptionalChunk, retryChunkUrl } from '../../lib/chunkLoadRecovery.js'

/** 最小事件宿主：手动派发，不依赖 jsdom 的 window 生命周期 */
function makeHost() {
  const listeners = new Map<string, EventListener>()
  return {
    host: {
      addEventListener: (type: string, cb: EventListener) => { listeners.set(type, cb) },
      removeEventListener: (type: string) => { listeners.delete(type) },
    } as any,
    emit(type: string, event: unknown) { listeners.get(type)?.(event as Event) },
    has(type: string) { return listeners.has(type) },
  }
}

function makeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v) },
    dump: () => Object.fromEntries(map),
  }
}

// 测试里把 https://ulink.ren/ 视作本站（jsdom 的 location.origin 是 localhost）
const SAME_ORIGIN = (u: string) => String(u).startsWith('https://ulink.ren/')

function assetError(tagName: string, url: string) {
  return { target: { tagName, src: tagName === 'SCRIPT' ? url : undefined, href: tagName === 'LINK' ? url : undefined } }
}

describe('installChunkLoadRecovery', () => {
  it('script 资源加载失败 → 清 workbox 缓存并刷新一次', async () => {
    const { host, emit } = makeHost()
    const clearCaches = vi.fn().mockResolvedValue(undefined)
    const reload = vi.fn()
    installChunkLoadRecovery({ sameOrigin: SAME_ORIGIN, window: host, clearCaches, reload, storage: makeStorage(), warn: () => {} })

    emit('error', assetError('SCRIPT', 'https://ulink.ren/assets/app-abc123.js'))
    await Promise.resolve()
    await Promise.resolve()

    expect(clearCaches).toHaveBeenCalledTimes(1)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('只清明确失败的同源分包，保留已下载的其他资源及页面缓存', async () => {
    const { host, emit } = makeHost()
    const remove = vi.fn(async () => true)
    const open = vi.fn(async () => ({ delete: remove }))
    const reload = vi.fn()
    vi.stubGlobal('caches', { keys: async () => ['pages-cache', 'workbox-precache-v2-app', 'other'], open })
    const dispose = installChunkLoadRecovery({ window: host, storage: makeStorage(), reload, warn: () => {} })
    try {
      const asset = location.origin + '/assets/test-xyz.js'
      emit('error', assetError('SCRIPT', asset))
      await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
      expect(open.mock.calls).toEqual([['workbox-precache-v2-app']])
      expect(remove.mock.calls).toEqual([[asset, { ignoreSearch: true }]])
    } finally {
      dispose()
      vi.unstubAllGlobals()
    }
  })

  it('css（LINK）失效同样自愈', async () => {
    const { host, emit } = makeHost()
    const clearCaches = vi.fn().mockResolvedValue(undefined)
    const reload = vi.fn()
    installChunkLoadRecovery({ sameOrigin: SAME_ORIGIN, window: host, clearCaches, reload, storage: makeStorage(), warn: () => {} })

    emit('error', assetError('LINK', 'https://ulink.ren/assets/main-def456.css'))
    await Promise.resolve()
    await Promise.resolve()

    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('60s 内第二次失败不再刷新（防刷新死循环）', async () => {
    const { host, emit } = makeHost()
    const clearCaches = vi.fn().mockResolvedValue(undefined)
    const reload = vi.fn()
    let t = 1_000_000
    installChunkLoadRecovery({ sameOrigin: SAME_ORIGIN,
      window: host, clearCaches, reload, storage: makeStorage(), warn: () => {}, now: () => t,
    })

    emit('error', assetError('SCRIPT', 'https://ulink.ren/assets/app-abc123.js'))
    await Promise.resolve(); await Promise.resolve()
    expect(reload).toHaveBeenCalledTimes(1)

    t += 5_000 // 5s 后再失败
    emit('error', assetError('SCRIPT', 'https://ulink.ren/assets/app-abc123.js'))
    await Promise.resolve(); await Promise.resolve()
    expect(reload).toHaveBeenCalledTimes(1) // 没重复刷
    expect(clearCaches).toHaveBeenCalledTimes(1)
  })

  it('超过 60s 后允许再次自愈', async () => {
    const { host, emit } = makeHost()
    const reload = vi.fn()
    let t = 1_000_000
    installChunkLoadRecovery({ sameOrigin: SAME_ORIGIN,
      window: host, clearCaches: vi.fn().mockResolvedValue(undefined), reload,
      storage: makeStorage(), warn: () => {}, now: () => t,
    })
    emit('error', assetError('SCRIPT', 'https://ulink.ren/assets/app-a.js'))
    await Promise.resolve(); await Promise.resolve()
    t += 61_000
    emit('error', assetError('SCRIPT', 'https://ulink.ren/assets/app-b.js'))
    await Promise.resolve(); await Promise.resolve()
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it('非本站 /assets/ 资源失败不触发（第三方脚本、图片等）', async () => {
    const { host, emit } = makeHost()
    const reload = vi.fn()
    installChunkLoadRecovery({ sameOrigin: SAME_ORIGIN,
      window: host, clearCaches: vi.fn().mockResolvedValue(undefined), reload,
      storage: makeStorage(), warn: () => {},
    })
    // 关键回归：第三方 CDN 恰好带 /assets/ 段也不能触发自愈（否则会清掉本站离线缓存）
    emit('error', assetError('SCRIPT', 'https://cdn.third-party.com/assets/widget.js'))
    emit('error', assetError('LINK', 'https://cdn.third-party.com/assets/theme.css'))
    emit('error', assetError('IMG', 'https://ulink.ren/assets/logo.png'))
    await Promise.resolve(); await Promise.resolve()
    expect(reload).not.toHaveBeenCalled()
  })

  it('动态导入失败只清理错误中明确指出的本站分包，跳过外站', async () => {
    const { host, emit } = makeHost()
    const clearCaches = vi.fn().mockResolvedValue(undefined)
    const reload = vi.fn()
    installChunkLoadRecovery({ sameOrigin: SAME_ORIGIN, window: host, clearCaches, reload, storage: makeStorage(), warn: () => {} })
    const fail = (url: string) => emit('vite:preloadError', { payload: new Error('Failed to fetch dynamically imported module: ' + url) })
    fail('https://other.example/assets/old.js')
    expect(clearCaches).not.toHaveBeenCalled()
    fail('https://ulink.ren/assets/old.js')
    expect(clearCaches).toHaveBeenCalledWith('https://ulink.ren/assets/old.js')
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
  })

  it('vite:preloadError → 自愈并 preventDefault（避免未捕获错误冒到全局）', async () => {
    const { host, emit, has } = makeHost()
    const reload = vi.fn()
    installChunkLoadRecovery({ sameOrigin: SAME_ORIGIN,
      window: host, clearCaches: vi.fn().mockResolvedValue(undefined), reload,
      storage: makeStorage(), warn: () => {},
    })
    expect(has('vite:preloadError')).toBe(true)
    const preventDefault = vi.fn()
    emit('vite:preloadError', { preventDefault })
    await Promise.resolve(); await Promise.resolve()
    expect(preventDefault).toHaveBeenCalled()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('清缓存失败也会刷新（不能因为清缓存抛错就停在白屏）', async () => {
    const { host, emit } = makeHost()
    const reload = vi.fn()
    installChunkLoadRecovery({ sameOrigin: SAME_ORIGIN,
      window: host, clearCaches: vi.fn().mockRejectedValue(new Error('quota')), reload,
      storage: makeStorage(), warn: () => {},
    })
    emit('error', assetError('SCRIPT', 'https://ulink.ren/assets/app-x.js'))
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('无 window 宿主 → 返回 no-op disposer（SSR / 测试环境安全）', () => {
    const dispose = installChunkLoadRecovery({ sameOrigin: SAME_ORIGIN, window: null })
    expect(typeof dispose).toBe('function')
    expect(() => dispose()).not.toThrow()
  })

  it('disposer 卸载后不再响应事件', async () => {
    const { host, emit, has } = makeHost()
    const reload = vi.fn()
    const dispose = installChunkLoadRecovery({ sameOrigin: SAME_ORIGIN,
      window: host, clearCaches: vi.fn().mockResolvedValue(undefined), reload,
      storage: makeStorage(), warn: () => {},
    })
    dispose()
    expect(has('error')).toBe(false)
    expect(has('vite:preloadError')).toBe(false)
    emit('error', assetError('SCRIPT', 'https://ulink.ren/assets/app-y.js'))
    await Promise.resolve()
    expect(reload).not.toHaveBeenCalled()
  })
})

describe('离线和未保存编辑保护', () => {
  it.each(['offline', 'modal'])('%s 时保留缓存和当前页面', async mode => {
    const { host, emit } = makeHost()
    const clearCaches = vi.fn(async () => {})
    const reload = vi.fn()
    const dispose = installChunkLoadRecovery({ window: host, clearCaches, reload, storage: makeStorage(), sameOrigin: SAME_ORIGIN })
    try {
      vi.stubGlobal('navigator', { onLine: mode !== 'offline' })
      vi.stubGlobal('document', { querySelector: (s: string) => s === '.modal-mask.open' && mode === 'modal' })
      emit('error', assetError('SCRIPT', 'https://ulink.ren/assets/app-test.js'))
      emit('vite:preloadError', { preventDefault: vi.fn() })
      await Promise.resolve()
      expect(clearCaches).not.toHaveBeenCalled()
      expect(reload).not.toHaveBeenCalled()
    } finally {
      dispose()
      vi.unstubAllGlobals()
    }
  })
})

describe('AI 处理期间', () => {
  it('自愈刷新推迟到处理结束，不丢提问也不放弃自愈', async () => {
    vi.useFakeTimers()
    const { host, emit } = makeHost()
    const reload = vi.fn()
    const dispose = installChunkLoadRecovery({ sameOrigin: SAME_ORIGIN, window: host, clearCaches: async () => {}, reload, storage: makeStorage(), warn: () => {} })
    try {
      let finish!: () => void
      const work = holdReload(() => new Promise<void>((ok) => { finish = ok }))
      emit('vite:preloadError', { preventDefault: vi.fn() })
      emit('error', assetError('SCRIPT', 'https://ulink.ren/assets/x-abc.js'))
      await vi.advanceTimersByTimeAsync(30_000)
      expect(reload).not.toHaveBeenCalled()
      finish()
      await work
      await vi.advanceTimersByTimeAsync(5000)
      expect(reload).toHaveBeenCalledTimes(1)
    } finally {
      dispose()
      vi.useRealTimers()
    }
  })
})

describe('loadOptionalChunk（后台加载、失败不刷新页面）', () => {
  it('加载期间的失败事件不触发自愈，结束后恢复正常自愈', async () => {
    const { host, emit } = makeHost()
    const reload = vi.fn()
    installChunkLoadRecovery({ sameOrigin: SAME_ORIGIN, window: host, clearCaches: async () => {}, reload, storage: makeStorage(), warn: () => {} })
    const preventDefault = vi.fn()

    await expect(loadOptionalChunk(async () => {
      emit('vite:preloadError', { preventDefault })
      throw new Error('load failed')
    })).rejects.toThrow('load failed')
    // <link modulepreload> 的失败事件会晚于 import() 落定才到
    emit('error', assetError('LINK', 'https://ulink.ren/assets/cloudbaseSdk-abc.js'))
    emit('error', assetError('LINK', 'https://ulink.ren/assets/syncTraffic-abc.js'))
    await Promise.resolve()
    expect(reload).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()

    emit('error', assetError('SCRIPT', 'https://ulink.ren/assets/app-abc.js'))
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
  })

  it('import() 被以 undefined 兑现时按失败处理', async () => {
    await expect(loadOptionalChunk(async () => undefined)).rejects.toThrow()
  })
})

describe('retryChunkUrl', () => {
  it('没有 <link> 时从报错信息取原地址，只认本站的同名分包', () => {
    const err = (u: string) => new TypeError(`Failed to fetch dynamically imported module: ${u}`)
    const at = `${location.origin}/assets/syncTraffic-abc.js`
    expect(retryChunkUrl('syncTraffic', err(at))).toMatch(new RegExp(`^${at}\\?retry=\\d+$`))
    // 再次失败时报错里已带参数，不能越拼越长
    expect(retryChunkUrl('syncTraffic', err(`${at}?retry=1`))).toMatch(/\.js\?retry=\d+$/)
    expect(retryChunkUrl('syncTraffic', err(`${location.origin}/assets/app-abc.js`))).toBe('')
    expect(retryChunkUrl('syncTraffic', err('https://evil.example/assets/syncTraffic-abc.js'))).toBe('')
  })

  it('取预加载 <link> 的地址并换参数；没有 <link> 时返回空串', () => {
    expect(retryChunkUrl('syncTraffic')).toBe('')
    const link = document.createElement('link')
    link.href = '/assets/syncTraffic-abc.js?retry=1'
    document.head.append(link)
    try {
      expect(retryChunkUrl('syncTraffic')).toMatch(/\/assets\/syncTraffic-abc\.js\?retry=\d{10,}$/)
    } finally { link.remove() }
  })
})
