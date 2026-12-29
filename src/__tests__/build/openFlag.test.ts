/** 临时起服务常写成 `vite --open false`，Vite 会把 false 当网址，弹出 http://localhost:端口/false。 */
import { describe, expect, it } from 'vitest'
import { resolveConfig, type InlineConfig } from 'vite'
import { openFlagPlugin } from '../../../build/plugins/openFlag'
import pkg from '../../../package.json'

const resolve = (server: InlineConfig['server']) =>
  resolveConfig({ configFile: false, logLevel: 'silent', plugins: [openFlagPlugin()], server }, 'serve')

describe('启动服务时的自动打开浏览器', () => {
  it('--open false 按「不打开」处理，开发与预览都一样', async () => {
    const config = await resolve({ open: 'false' })
    expect(config.server.open).toBe(false)
    expect(config.preview.open).toBe(false)
  })

  it('--open 与指定路径照旧', async () => {
    expect((await resolve({ open: true })).server.open).toBe(true)
    expect((await resolve({ open: '/app' })).server.open).toBe('/app')
  })

  it('只有 npm run dev 主动打开浏览器', () => {
    expect(pkg.scripts.dev).toBe('vite --open')
    expect(pkg.scripts.preview).not.toContain('--open')
  })
})
