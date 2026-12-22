import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { installPolyfills } from '../../lib/polyfills.js'
import '../../schemas.js'

/** tsconfig 的 lib 较旧，不含这些方法的类型；业务代码也因此不会误用 */
type FindLast = <T>(this: T[], fn: (v: T) => boolean) => T | undefined
const findLast = () => Reflect.get(Array.prototype, 'findLast') as FindLast
const hasOwn = (o: object, k: string) => (Reflect.get(Object, 'hasOwn') as (o: object, k: string) => boolean)(o, k)

const targets: [object, string][] = [[Array.prototype, 'findLast'], [Object, 'hasOwn'], [AbortSignal, 'timeout']]
const originals = targets.map(([t, k]) => Object.getOwnPropertyDescriptor(t, k))

/** 模拟旧内核：删掉原生方法后再安装 */
function installOnOldBrowser() {
  for (const [t, k] of targets) Reflect.deleteProperty(t, k)
  installPolyfills()
}

afterEach(() => {
  vi.useRealTimers()
  targets.forEach(([t, k], i) => {
    const d = originals[i]
    if (d) Object.defineProperty(t, k, d)
    else Reflect.deleteProperty(t, k)
  })
})

describe('旧浏览器方法补齐', () => {
  it('findLast 从后往前找，且不可枚举', () => {
    installOnOldBrowser()
    expect(findLast().call([1, 2, 3, 4], (n: unknown) => Number(n) % 2 === 1)).toBe(3)
    expect(findLast().call([1], (n: unknown) => Number(n) > 1)).toBeUndefined()
    const keys: string[] = []
    for (const k in ['a']) keys.push(k)
    expect(keys).toEqual(['0'])
  })

  it('hasOwn 只认自有属性', () => {
    installOnOldBrowser()
    expect(hasOwn({ a: undefined }, 'a')).toBe(true)
    expect(hasOwn({}, 'toString')).toBe(false)
  })

  it('AbortSignal.timeout 到时以 TimeoutError 中止', () => {
    vi.useFakeTimers()
    installOnOldBrowser()
    const signal = AbortSignal.timeout(1000)
    vi.advanceTimersByTime(999)
    expect(signal.aborted).toBe(false)
    vi.advanceTimersByTime(1)
    expect(signal.aborted).toBe(true)
    expect(signal.reason.name).toBe('TimeoutError')
  })

  it('已有原生实现时不覆盖', () => {
    const native = findLast()
    installPolyfills()
    expect(findLast()).toBe(native)
  })
})

it('加载 schemas 后 Zod 不再探测 eval（否则每次打开页面都误报 CSP 违规）', () => {
  expect(z.config().jitless).toBe(true)
})
