/**
 * 云开发查询代码剪掉小程序补丁后，发出的请求必须与原包逐字一致。
 * 依赖升级导致剪切失效时这里会先红，避免包体悄悄变大或查询出错。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { slimRdbClient } from '../../../build/plugins/slimRdbClient'

const source = readFileSync(resolve('node_modules/@cloudbase/wx-cloud-client-sdk/lib/wxCloudClientSDK.esm.js'), 'utf8')

type Db = any
const load = async (code: string) => (await import(/* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)) as any

async function record(code: string, status = 200, body: unknown = [{ id: '1' }]) {
  const { generatePGClient } = await load(code)
  const log: unknown[] = []
  const fetch = async (url: unknown, init: any) => {
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((v, k) => { headers[k] = v })
    log.push([String(url), init.method, init.body ?? null, headers])
    return new Response(init.method === 'HEAD' ? null : JSON.stringify(body), { status, headers: { 'content-range': '0-0/7' } })
  }
  const db: Db = generatePGClient({ config: { env: 'e' } }, { pgBaseUrl: 'https://x.test/v1/rdb/rest', fetch })()
  const text = '中文 a&b=c+d,(e)"f"%/?#\u{1F600}'
  const queries: Array<() => PromiseLike<any>> = [
    () => db.from('bookmarks').select('id, title,updated_at').eq('user_id', text).order('updated_at', { ascending: false }).limit(5),
    () => db.from('bookmarks').select('*', { count: 'exact', head: true }).neq('a', 1).is('deleted_at', null),
    () => db.from('t').select('*').in('id', ['a', 'b,c', text]).gt('n', 1).gte('n', 2).lt('n', 9).lte('n', 8).range(10, 19),
    () => db.from('t').select().or('a.eq.1,b.is.null').not('c', 'is', null).ilike('d', '%x_y%').contains('e', ['1']),
    () => db.from('t').select('*').eq('id', '1').maybeSingle(),
    () => db.from('t').select('*').eq('id', '1').single(),
    () => db.from('t').insert([{ a: 1, 'b"c': text }, { d: 2 }]).select('id'),
    () => db.from('t').upsert([{ id: '1', a: null }], { onConflict: 'user_id,id', ignoreDuplicates: true }),
    () => db.from('t').update({ a: text }).eq('id', '1').select(),
    () => db.from('t').delete().match({ id: '1', user_id: 'u' }),
    () => db.rpc('do_it', { p: text, n: 1 }),
    () => db.rpc('read_it', { p: text }, { get: true }),
  ]
  const results = []
  for (const q of queries) results.push(await q())
  return JSON.parse(JSON.stringify({ log, results }))
}

describe('slimRdbClient', () => {
  const slim = slimRdbClient(source)

  it('能识别当前版本并剪掉一半以上', () => {
    expect(slim).toBeTruthy()
    expect(slim!.length).toBeLessThan(source.length / 2)
  })

  it('请求与返回结果和原包一致', async () => {
    const before = await record(source)
    expect(before.log).toHaveLength(12)
    expect(await record(slim!)).toEqual(before)
  })

  it('服务端报错时的结果和原包一致', async () => {
    const err = { message: '拒绝', code: '42501', details: null, hint: null }
    expect(await record(slim!, 403, err)).toEqual(await record(source, 403, err))
  })

  it('结构对不上时不改动', () => {
    expect(slimRdbClient('export const a = 1')).toBeUndefined()
    expect(slimRdbClient(source + source)).toBeUndefined()
  })
})
