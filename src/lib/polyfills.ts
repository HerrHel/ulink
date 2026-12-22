/**
 * polyfills.ts — 旧版浏览器缺失的运行时方法（main.ts 首个导入）。
 *
 * Vite 只降级语法，不补运行时方法；第三方库直接调用时会在旧内核上崩溃。
 * 2026-12-22 线上实例：Chrome 96 打开分组编辑器，TipTap 调 findLast 报错，整个卡片区落入错误兜底。
 * 只补产物里确实无保护使用的方法，升级依赖后可重新扫描 dist。
 */

function define(target: object, name: string, value: unknown): void {
  if (name in target) return
  // 不可枚举：避免被 for...in 遍历到
  Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false })
}

export function installPolyfills(): void {
  // Chrome 97 / Safari 15.4：TipTap 派发事务时使用
  define(Array.prototype, 'findLast', function findLast(
    this: unknown[], predicate: (value: unknown, index: number, array: unknown[]) => unknown, thisArg?: unknown,
  ) {
    for (let i = this.length - 1; i >= 0; i--) {
      const value = this[i]
      if (predicate.call(thisArg, value, i, this)) return value
    }
    return undefined
  })

  // Chrome 93 / Safari 15.4：TipTap 解析扩展属性时使用
  define(Object, 'hasOwn', (target: object, key: PropertyKey) => Object.prototype.hasOwnProperty.call(target, key))

  // Chrome 103 / Safari 16：AI 请求超时使用
  if (typeof AbortSignal !== 'undefined') {
    define(AbortSignal, 'timeout', (ms: number) => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), ms)
      return controller.signal
    })
  }
}

installPolyfills()
