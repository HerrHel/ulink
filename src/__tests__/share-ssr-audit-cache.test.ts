/**
 * share-ssr 不缓存分享内容（分享者删改后立刻生效）。假 SDK + 子进程，不连线上。
 * 桩每次从状态文件读数据，并可把子进程的时钟往后拨。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'share-audit-'))
const stateFile = join(dir, 'state.json')
const stub = join(dir, 'stub.cjs')
const ENTRY = resolve(__dirname, '../../cloudbase/functions/share-ssr/index.js')
const PORT = 20000 + Math.floor(Math.random() * 20000)

writeFileSync(stub, `
const Module = require('module'), fs = require('fs')
const read = () => JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'))
const realNow = Date.now
Date.now = () => realNow() + (read().skew || 0)
const sdk = { init: () => ({ rdb: () => ({ async rpc(name) {
  const s = read()
  if (name === 'get_share_secret') return { data: s.secret, error: null }
  if (name === 'get_public_group_verified') return s.fail ? { data: null, error: { message: 'down' } }
    : { data: { group: { id: 'g1', name: 'n', notes: '<p>' + s.notes + '</p>', bookmark_ids: [] }, bookmarks: [] }, error: null }
  return { data: null, error: null }
} }) }) }
const req = Module.prototype.require
Module.prototype.require = function (id) { return id === '@cloudbase/node-sdk' ? sdk : req.apply(this, arguments) }
`)

const open = { has_password: false, password_hash: null }
const set = (s: Record<string, unknown>) => writeFileSync(stateFile, JSON.stringify({ secret: open, notes: '', ...s }))
const page = () => new Promise<{ status: number; body: string; csp: string }>((ok, no) => {
  get({ host: '127.0.0.1', port: PORT, path: '/s/g1', agent: false }, (res) => {
    let body = ''
    res.on('data', (d) => { body += d })
    res.on('end', () => ok({ status: res.statusCode!, body, csp: String(res.headers['content-security-policy']) }))
  }).on('error', no)
})

let child: ChildProcess
beforeAll(async () => {
  set({})
  child = spawn(process.execPath, ['-r', stub, ENTRY], {
    env: { ...process.env, PORT: String(PORT), CLOUDBASE_ENV_ID: 'e', CLOUDBASE_APIKEY: 'k', SHARE_LOCK_SECRET: 'x'.repeat(32) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stderr!.resume()
  await new Promise<void>((ok) => child.stdout!.on('data', (d) => String(d).includes('listening') && ok()))
})
afterAll(async () => {
  const gone = new Promise((ok) => child.once('exit', ok))
  child.kill()
  await gone
  rmSync(dir, { recursive: true, force: true })
})

describe('share-ssr 不缓存分享内容', () => {
  it('CSP 不放行 unsafe-inline 脚本，页面自带的内联脚本都有哈希', async () => {
    for (const secret of [open, { has_password: true, password_hash: 'h' }]) {
      set({ secret, notes: '<script>evil()</script>' })
      const { body, csp } = await page()
      const scriptSrc = csp.split('; ').find((d) => d.startsWith('script-src '))!
      expect(scriptSrc).not.toContain('unsafe-inline')
      const scripts = [...body.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1])
      expect(scripts.length).toBeGreaterThan(0)
      for (const js of scripts) expect(scriptSrc).toContain(`'sha256-${createHash('sha256').update(js, 'utf8').digest('base64')}'`)
    }
  })

  it('删改内容后立即返回新内容', async () => {
    set({ notes: 'OLD-CONTENT' })
    expect((await page()).body).toContain('OLD-CONTENT')
    set({ notes: 'NEW-CONTENT' })
    const r = await page()
    expect(r.body).toContain('NEW-CONTENT')
    expect(r.body).not.toContain('OLD-CONTENT')
  })

  it('取消分享立即 404，加密码立即出密码门', async () => {
    set({ secret: null })
    expect((await page()).status).toBe(404)
    set({ secret: { has_password: true, password_hash: 'h' } })
    const r = await page()
    expect(r.body).toContain('pw-form')
    expect(r.body).not.toContain('NEW-CONTENT')
  })

  it('数据库取内容失败时返回 503，不回吐旧副本', async () => {
    set({ notes: 'NEW-CONTENT', fail: true, skew: 23 * 3600 * 1000 })
    const r = await page()
    expect(r.status).toBe(503)
    expect(r.body).not.toContain('NEW-CONTENT')
  })
})
