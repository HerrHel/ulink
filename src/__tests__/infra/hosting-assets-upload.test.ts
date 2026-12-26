import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error 发布脚本是纯 JS，无类型声明
import { checkServed, pickForVerify, prepareAsset, runPool } from '../../../scripts/upload-hosting-assets.mjs'

const CACHE = 'public, max-age=31536000, immutable'
const js = Buffer.from('const 与链 = "ulink";\n'.repeat(200))

describe('发布前压缩 assets', () => {
  it('脚本压成 Brotli，解开后与原文一致', () => {
    const a = prepareAsset('assets/app-AbCd12_-.js', js)
    expect(a.encoding).toBe('br')
    expect(a.contentType).toBe('application/javascript')
    expect(a.body.length).toBeLessThan(js.length)
    expect(brotliDecompressSync(a.body).equals(js)).toBe(true)
  })

  it('压完反而更大的小文件原样上传，不带压缩标记', () => {
    const tiny = Buffer.from('a')
    const a = prepareAsset('assets/tiny-AbCd1234.js', tiny)
    expect(a.encoding).toBeUndefined()
    expect(a.body).toBe(tiny)
  })

  it('不带内容哈希的文件名、未登记的类型一律拒绝', () => {
    expect(() => prepareAsset('assets/app.js', js)).toThrow('内容哈希')
    expect(() => prepareAsset('assets/app-AbCd1234.wasm', js)).toThrow('未登记')
  })

  it('核对首屏引用的全部文件，加上体积最大的几个', () => {
    const assets = Array.from({ length: 12 }, (_, i) =>
      prepareAsset(`assets/c${i}-AbCd1234.js`, Buffer.alloc(100 * (i + 1), 'x')))
    const html = '<script src="/assets/c0-AbCd1234.js"></script><link href="/assets/c11-AbCd1234.js">'
    const picked = pickForVerify(assets, html).map((a: { path: string }) => a.path)
    expect(picked).toContain('assets/c0-AbCd1234.js')
    expect(picked).toHaveLength(6)
  })

  it('线上没压缩、缓存头不对、内容不一致都会被查出来', () => {
    const a = prepareAsset('assets/app-AbCd1234.js', js)
    const ok = { status: 200, encoding: 'br', cacheControl: CACHE, body: js }
    expect(checkServed(a, ok)).toBeNull()
    expect(checkServed(a, { ...ok, status: 404 })).toContain('404')
    expect(checkServed(a, { ...ok, encoding: null })).toContain('压缩格式')
    expect(checkServed(a, { ...ok, cacheControl: 'public, max-age=300' })).toContain('缓存头')
    expect(checkServed(a, { ...ok, body: Buffer.from('旧内容') })).toContain('不一致')
  })

  it('并发执行：全部处理一遍；有一个失败就停止派发并报错', async () => {
    const seen: number[] = []
    await runPool([1, 2, 3, 4, 5], 2, async (n: number) => { seen.push(n) })
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5])
    const worker = vi.fn(async (n: number) => { if (n === 1) throw new Error('断网') })
    await expect(runPool(Array.from({ length: 50 }, (_, i) => i + 1), 2, worker)).rejects.toThrow('断网')
    expect(worker.mock.calls.length).toBeLessThan(10)
  })
})

describe('部署顺序', () => {
  const ci = readFileSync(resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf8')
  it('先传压缩资源并移出 dist，再发布其余文件，避免被未压缩的原文件覆盖', () => {
    const upload = ci.indexOf('node scripts/upload-hosting-assets.mjs')
    const move = ci.indexOf('mv dist/assets ')
    const deploy = ci.indexOf('$CLI hosting deploy ./dist')
    expect(upload).toBeGreaterThan(0)
    expect(move).toBeGreaterThan(upload)
    expect(deploy).toBeGreaterThan(move)
  })
})
