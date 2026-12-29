import type { Plugin } from 'vite'

/**
 * 云开发 SDK 的数据库查询代码来自 @cloudbase/wx-cloud-client-sdk，该包给小程序内联了整套
 * core-js 的 URL / Promise 补丁（约占 2/3），浏览器用不到，且补丁带顶层副作用、打包器不敢删。
 * 查询代码只在一处取用补丁里的 URL：剪掉补丁段，改用浏览器原生 URL。
 *
 * 只认唯一的起止标记；依赖升级后对不上就返回 undefined、原样打包（体积回升，功能不受影响）。
 */
export function slimRdbClient(source: string): string | undefined {
  const starts = [...source.matchAll(/function (\w+)\(e\)\{return e&&e\.__esModule&&Object\.prototype\.hasOwnProperty\.call\(e,"default"\)\?e\.default:e\}var /g)]
  if (starts.length !== 1) return
  const interop = starts[0][1].replace(/\$/g, '\\$&')
  const ends = [...source.matchAll(new RegExp(`;var (\\w+)=${interop}\\(\\w+\\.URL\\),`, 'g'))]
  if (ends.length !== 1 || ends[0].index < starts[0].index) return
  return source.slice(0, starts[0].index) + `var ${ends[0][1]}=URL,` + source.slice(ends[0].index + ends[0][0].length)
}

export function slimRdbClientPlugin(): Plugin {
  return {
    name: 'ulink-slim-rdb-client',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').endsWith('/wx-cloud-client-sdk/lib/wxCloudClientSDK.esm.js')) return
      const slim = slimRdbClient(code)
      if (!slim) this.warn('wx-cloud-client-sdk 结构有变，未能剪掉浏览器用不到的补丁，请检查 build/plugins/slimRdbClient.ts')
      return slim
    },
  }
}
