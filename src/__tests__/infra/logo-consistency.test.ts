import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * 各处内联 logo 必须与母版 public/logo.svg 逐字一致。
 * 背景（2026-12-28）：主站 / 分享页 / 宣传页曾用「粗描边 + mask」画缝隙，mask 默认范围按不含线宽的
 * 包围盒计算，横杆外缘与圆头被裁掉一条，看起来比后台的 logo 细且棱角分明。
 */
const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const master = [...read('public/logo.svg').matchAll(/\sd="([^"]+)"/g)].map((m) => m[1])

describe('logo 各处造型一致', () => {
  it('母版是蓝、绿两条填充路径', () => {
    expect(master).toHaveLength(2)
  })

  it.each([
    'src/components/ui/BrandLogo.vue',
    'functions/_lib/share-render.ts',
    'cloudbase/functions/share-ssr/share-render.js',
    'about.html',
    'app.html',
    'admin-web/index.html',
    'scripts/admin/public/index.html',
  ])('%s 使用母版路径，且没有旧的描边画法', (file) => {
    const src = read(file)
    for (const d of master) expect(src).toContain(d)
    expect(src).not.toMatch(/M ?24 96 ?[LH]/)
  })
})
