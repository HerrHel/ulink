/**
 * 构建期法律渲染器（build/plugins/legal/renderer.ts，线上 /legal/*.html 的真实产出者）
 * 必须与 src/lib/legal/renderLegalDoc.ts（单测覆盖的那份）**逐字等价**。
 *
 * 为什么有两份：Vite 配置加载器打包 vite.config.ts 时曾解析不了对 src/ 的 import
 * （见 commit 8f027a05 / a80d4398），构建期只能保留一份内联副本。此前靠注释「改一处必须
 * 同步改另一处」+ 零散的字符串断言维持一致，2026-11-29 备案号就漏同步过一次；这里改为
 * 用真实文档跑两份实现、比对完整 HTML 输出，任何漂移都会直接红。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import * as built from '../../../build/plugins/legal/renderer'
import * as src from '../../lib/legal/renderLegalDoc'

const dir = resolve(process.cwd(), 'docs/legal')
const publicDocs = readdirSync(dir).filter((f) => src.isPublicLegalDoc(f))

describe('法律渲染器：构建期副本与 src 实现逐字一致', () => {
  beforeAll(async () => {
    await built.ensureMarked()
  })

  it('对外文档清单与展示顺序一致', () => {
    expect([...built.LEGAL_DOC_SEQUENCE]).toEqual([...src.LEGAL_DOC_SEQUENCE])
    expect(publicDocs.length).toBeGreaterThan(0)
  })

  it.each(publicDocs)('%s 渲染结果完全相同', (file) => {
    const md = readFileSync(resolve(dir, file), 'utf8')
    const slug = src.slugFromFileName(file)
    expect(built.slugFromFileName(file)).toBe(slug)
    const a = built.parseLegalDoc(md, slug)
    const b = src.parseLegalDoc(md, slug)
    expect(a).toEqual(b)
    expect(built.renderLegalDocHtml(a)).toBe(src.renderLegalDocHtml(b))
  })

  it('索引页渲染结果完全相同', () => {
    const docs = publicDocs.map((f) => {
      const md = readFileSync(resolve(dir, f), 'utf8')
      return src.parseLegalDoc(md, src.slugFromFileName(f))
    })
    expect(built.renderLegalIndexHtml(docs)).toBe(src.renderLegalIndexHtml(docs))
  })
})
