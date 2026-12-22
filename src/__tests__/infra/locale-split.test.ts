/** 中文文案按需拆包守卫（build/plugins/localeSplit.ts） */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CORE_KEYS, LAZY_NAMESPACES, flattenKeys, lazyNamespacesUsed, localeSplitPlugin, pickKeys } from '../../../build/plugins/localeSplit'
import { zh } from '../../locales/zh.js'
import { registerZhMessages, t, setLocale } from '../../i18n/index.js'

type Hook = (...args: unknown[]) => unknown
const plugin = localeSplitPlugin() as unknown as {
  configResolved: Hook; load: Hook; transform: Hook; resolveId: { handler: Hook }
}
plugin.configResolved({ root: '/r' })
const codeOf = (r: unknown) => (typeof r === 'string' ? r : (r as { code: string }).code)
const dictIn = (code: string) => JSON.parse(code.slice(code.indexOf('{', code.indexOf('registerZhMessages(') + 1)).replace(/\);$/, ''))

const allKeys = flattenKeys(zh as never)

describe('文案拆包', () => {
  it('首屏核心 + 各懒加载分包恰好等于全集，不漏不重', () => {
    const core = JSON.parse(codeOf(plugin.load(plugin.resolveId.handler('../locales/zh.js', '/r/src/i18n/index.ts'))).replace('export const zh = ', ''))
    const got = flattenKeys(core)
    for (const ns of LAZY_NAMESPACES) {
      const code = codeOf(plugin.load(plugin.resolveId.handler(`virtual:ulink-locale/${ns}`)))
      const keys = flattenKeys(dictIn(code.split('\n')[1]))
      expect(keys.length, ns).toBeGreaterThan(0)
      got.push(...keys)
    }
    expect(got.sort()).toEqual([...allKeys].sort())
  })

  it('CORE_KEYS 都真实存在且属于懒加载命名空间', () => {
    for (const k of CORE_KEYS) {
      expect(allKeys, k).toContain(k)
      expect(LAZY_NAMESPACES as readonly string[], k).toContain(k.split('.')[0])
    }
  })

  it('识别完整键、拼接前缀；忽略核心键与同名非文案字符串', () => {
    const lazyKey = allKeys.find((k) => k.startsWith('settings.') && !CORE_KEYS.includes(k))!
    expect(lazyNamespacesUsed(`t('${lazyKey}')`)).toEqual(['settings'])
    expect(lazyNamespacesUsed('t(`purchase.channel.${c}`)')).toEqual(['purchase'])
    expect(lazyNamespacesUsed("t('purchase.' + k)")).toEqual(['purchase'])
    expect(lazyNamespacesUsed(`t('${CORE_KEYS[0]}')`)).toEqual([])
    expect(lazyNamespacesUsed("features['ai.trial.total']")).toEqual([])
  })

  it('用到懒加载文案的模块被注入对应分包，i18n 自身与文案源文件不处理', () => {
    const code = "t('purchase.' + k)"
    expect(codeOf(plugin.transform(code, '/r/src/a.vue?vue&type=script&setup=true&lang.ts'))).toBe(`import "virtual:ulink-locale/purchase";${code}`)
    expect(plugin.transform(code, '/r/src/i18n/index.ts')).toBeNull()
    expect(plugin.transform(code, '/r/src/locales/zh.ts')).toBeNull()
    expect(plugin.transform(code, '/r/node_modules/x/a.ts')).toBeNull()
  })

  it('源码里不得用变量拼命名空间（插件识别不到）', () => {
    const files: string[] = []
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f)
        if (f === '__tests__' || f === 'locales' || f === 'i18n') continue
        if (statSync(p).isDirectory()) walk(p)
        else if (/\.(ts|vue)$/.test(f)) files.push(p)
      }
    }
    walk(resolve(process.cwd(), 'src'))
    const bad = files.filter((f) => /\bt[N]?\(\s*`\$\{/.test(readFileSync(f, 'utf8')))
    expect(bad).toEqual([])
  })

  it('pickKeys 去掉空分支；registerZhMessages 并入后可取词', () => {
    expect(pickKeys({ a: { b: '1' }, c: { d: '2' } }, (k) => k === 'a.b')).toEqual({ a: { b: '1' } })
    setLocale('zh-CN')
    registerZhMessages({ __x: { y: '并入' } })
    expect(t('__x.y')).toBe('并入')
  })
})
