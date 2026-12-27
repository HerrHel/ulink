import { test } from 'node:test'
import assert from 'node:assert/strict'
import { observe } from './monitor-production.mjs'

function run(change) {
  let time = 0
  return observe(async url => {
    const path = new URL(url).pathname
    const category = path.endsWith('categories')
    const body = path === '/app' ? '<div id="app"></div>' :
      JSON.stringify({ commit: 'a'.repeat(40), ok: true, service: 'ulink-kb' })
    return change(path, () => { time += 6000 }) ?? new Response(body, { status: category ? 401 : 200 })
  }, async () => {}, () => time)
}

test('正常返回和一次冷启动不报警', async () => {
  let first = true
  const report = await run(path => {
    if (path === '/app' && first) { first = false; throw new Error('timeout') }
  })
  assert.deepEqual(report.failures, [])
  assert.equal(report.rows.length, 12)
})

test('连续慢请求、伪健康页和一次匿名成功都会报警', async () => {
  let first = true
  const report = await run((path, slow) => {
    if (path === '/app') slow()
    if (path.endsWith('health')) return new Response('unexpected-content')
    if (path.endsWith('categories') && first) {
      first = false
      return new Response('do-not-log')
    }
  })
  for (const path of ['/app', '/kb-api/health', '/kb-api/v1/categories']) assert.ok(report.failures.includes(path))
  assert.doesNotMatch(JSON.stringify(report), /do-not-log|unexpected-content/)
})
