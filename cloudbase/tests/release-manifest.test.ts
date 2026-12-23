/**
 * 发布兼容性清单（scripts/release-manifest.mjs）
 *
 * 用真实的派生关系表做漏发演练：改一个共享源，只登记部分函数已发布，清单必须点名漏掉的那个。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { applyStatus, breakingSql, buildManifest, missedConsumers, sharedConsumers, toMarkdown } from '../../scripts/release-manifest.mjs'

type Change = { path: string; status: string }
const { consumers, stale } = sharedConsumers()

function manifest(changes: Change[], over: Record<string, unknown> = {}, sql = 'ALTER TABLE t ADD COLUMN a int;') {
  return buildManifest({
    changes, consumers, stale: [], base: 'a'.repeat(40),
    io: {
      read: () => sql, fnExists: () => true, fnHash: (fn: string) => `h-${fn}`, treeHash: () => 'tree', siteHash: () => 'site',
      extVersions: () => ['2.3.0', '2.4.0'], ...over,
    },
  })
}
const ids = (m: { items: { id: string }[] }) => m.items.map((i) => i.id)
const edit = (path: string): Change => ({ path, status: 'M' })

describe('共享源 → 函数', () => {
  it('派生文件都与真源一致；消费者与各函数实际 require 的派生文件对得上', () => {
    expect(stale).toEqual([])
    const using = readdirSync('cloudbase/functions').filter((fn) => {
      try { return readFileSync(`cloudbase/functions/${fn}/index.js`, 'utf8').includes("require('./cb-auth.js')") } catch { return false }
    })
    expect(using.length).toBeGreaterThan(5)
    const listed = ids(manifest([edit('cloudbase/_shared/cb-auth.ts')]))
    for (const fn of using) expect(listed).toContain(`fn:${fn}`)
  })

  it('间接依赖也算：改检索内核要重发 kb-api 和站点', () => {
    const inner = [...consumers.keys()].find((f) => f.startsWith('src/lib/searchCore/'))!
    expect(ids(manifest([edit(inner)]))).toEqual(['fn:kb-api', 'site'])
  })

  it('支付契约同时影响函数和站点，且函数排在站点前面', () => {
    expect(ids(manifest([edit('src/contracts/pay.ts')]))).toEqual(['fn:pay', 'site'])
  })
})

describe('漏发演练', () => {
  const change = [edit('cloudbase/_shared/share-lock.ts')]

  it('两个消费者只发了一个：点名漏掉的函数', () => {
    const m = applyStatus(manifest(change), { 'fn:share-ssr': { status: '已验证', hash: 'h-share-ssr' } })
    expect(missedConsumers(m)).toEqual([expect.stringContaining('漏了：share-admin')])
    expect(toMarkdown(m, 'head')).toMatch(/必须先解决[\s\S]*share-admin/)
  })

  it('都发了或都没发：不误报', () => {
    expect(missedConsumers(manifest(change))).toEqual([])
    const done = { 'fn:share-ssr': { status: '已执行', hash: 'h-share-ssr' }, 'fn:share-admin': { status: '已执行', hash: 'h-share-admin' } }
    expect(missedConsumers(applyStatus(manifest(change), done))).toEqual([])
  })

  it('发布后代码又变了：退回待发布并提示', () => {
    const m = applyStatus(manifest([edit('cloudbase/functions/pay/index.js')]), { 'fn:pay': { status: '已验证', hash: '旧指纹' } })
    expect(m.items[0].status).toBe('待发布')
    expect(m.notes.join()).toContain('需要重新发布')
  })
})

describe('数据库、扩展与归类', () => {
  it('先迁移，再函数、站点、扩展；测试与文档不算发布内容', () => {
    const m = manifest([
      edit('extension/background.js'), edit('src/App.vue'), edit('cloudbase/functions/pay/index.js'),
      { path: 'cloudbase/migrations/20990101000001_x.sql', status: 'A' }, edit('docs/a.md'), edit('src/__tests__/a.test.ts'),
    ])
    expect(ids(m)).toEqual(['db:20990101000001_x.sql', 'fn:pay', 'site', 'ext'])
    expect(m.issues).toEqual([])
    expect(m.unknown).toEqual([])
  })

  it('改动旧迁移、超过 10KB、扩展没升版本号都会拦下；破坏性语句会提醒', () => {
    expect(manifest([edit('cloudbase/migrations/20260101000001_x.sql')]).issues.join()).toContain('已执行过的迁移不能改')
    expect(manifest([{ path: 'cloudbase/migrations/2_x.sql', status: 'A' }], {}, '-'.repeat(11000)).issues.join()).toContain('10KB')
    expect(manifest([edit('extension/background.js')], { extVersions: () => ['2.3.0', '2.3.0'] }).issues.join()).toContain('版本号')
    expect(manifest([{ path: 'cloudbase/migrations/3_x.sql', status: 'A' }], {}, 'ALTER TABLE t DROP COLUMN a;').notes.join()).toContain('删列')
    expect(breakingSql('-- DROP TABLE t\n/* DROP COLUMN a */ SELECT 1;')).toEqual([])
  })

  it('没登记的共享源和归不了类的文件都会列出来，不会悄悄漏掉', () => {
    expect(manifest([{ path: 'cloudbase/_shared/new-guard.ts', status: 'A' }]).notes.join()).toContain('漏登记')
    expect(manifest([edit('mystery/x.js')]).unknown).toEqual(['mystery/x.js'])
  })
})
