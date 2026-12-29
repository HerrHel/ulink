/** 开启加密前的历史版本补加密；没加密的密码不得原样上云 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const rpc = vi.hoisted(() => vi.fn())
vi.mock('../../lib/dbApi.js', () => ({ dbRpc: rpc, dbFrom: vi.fn() }))

import { sealCloudHistory, sealLocalHistory } from '../../composables/domain/historySeal.js'
import { useE2ECipher } from '../../composables/domain/e2eCipher.js'
import { _fieldsNeedUnlock } from '../../lib/e2eFields.js'
import { _serializePassword } from '../../composables/domain/useSyncMapping.js'
import { decryptPasswordWithKey, encrypt, isThreePartCipher, safeBtoa } from '../../crypto.js'
import { useE2EStore } from '../../stores/e2e.js'

let key: CryptoKey
beforeEach(async () => {
  rpc.mockReset()
  key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
})
/** 单测的 localStorage 桩列不出键名，补上，否则 sealLocalHistory 一条也找不到 */
async function sealLocal(...names: string[]) {
  const ls = localStorage as unknown as Record<string, unknown>
  for (const n of names) ls[n] = ''
  try { await sealLocalHistory(key, () => true) } finally { for (const n of names) delete ls[n] }
}
type Item = { id: number; username?: string; password?: string }

describe('云端历史', () => {
  it('逐页换成密文，内容不变，已加密的字段不再提交', async () => {
    const page = Array.from({ length: 200 }, (_, i) => ({ id: i + 1, username: null, password: safeBtoa('p' + i) }))
    const pages = [page, [{ id: 500, username: '张三', password: null }]]
    const sent: Item[] = []
    rpc.mockImplementation(async (fn: string, a: { p_after: number; p_items: Item[] }) => {
      if (fn === 'my_plain_history') return { data: pages.shift() ?? [], error: null }
      sent.push(...a.p_items)
      return { data: a.p_items.length, error: null }
    })
    expect(await sealCloudHistory(key, () => true)).toBe(201)
    expect(rpc.mock.calls.filter(([f]) => f === 'my_plain_history').map(([, a]) => a.p_after)).toEqual([0, 200])
    expect(sent[0]).toEqual({ id: 1, password: expect.any(String) })
    expect(await decryptPasswordWithKey(sent[7].password!, key)).toBe('p7')
    expect(Object.keys(sent[200])).toEqual(['id', 'username'])
    expect(await decryptPasswordWithKey(sent[200].username!, key)).toBe('张三')
  })

  it('最早版本存成 JSON 文字的密文：只换写法，不再加密一层', async () => {
    const cipher = await encrypt('原密码', key)
    const [salt, iv, data] = cipher.split('.')
    const json = JSON.stringify({ encrypted: true, salt, iv, data })
    const looksLike = '{"encrypted":true}' // 恰好长这样的真密码，照常加密
    rpc.mockResolvedValueOnce({ data: [{ id: 1, username: null, password: json }, { id: 2, username: null, password: looksLike }], error: null })
      .mockResolvedValueOnce({ data: 2, error: null })
    await sealCloudHistory(key, () => true)
    const items = rpc.mock.calls[1][1].p_items as Item[]
    expect(items[0].password).toBe(cipher)
    expect(await decryptPasswordWithKey(items[1].password!, key)).toBe(looksLike)

    localStorage.setItem('lv_hist:json', JSON.stringify([{ id: 1, created_at: '1', data: { password: json } }]))
    await sealLocal('lv_hist:json')
    expect(JSON.parse(localStorage.getItem('lv_hist:json')!)[0].data.password).toEqual({ encrypted: true, salt, iv, data })
  })

  it('期间锁定或换号：不写回', async () => {
    rpc.mockResolvedValue({ data: [{ id: 1, username: 'a', password: null }], error: null })
    let n = 0
    await sealCloudHistory(key, () => n++ === 0)
    expect(rpc.mock.calls.map(([f]) => f)).toEqual(['my_plain_history'])
  })
})

it('本机历史：只换 base64 密码，账号与其他版本不动', async () => {
  const sealed = { encrypted: true, salt: 's', iv: 'i', data: 'd' }
  localStorage.setItem('lv_hist:a', JSON.stringify([
    { id: 1, created_at: '1', data: { username: 'u', password: safeBtoa('旧密码') } }, { id: 2, created_at: '2', data: { password: sealed } }]))
  localStorage.setItem('lv_hist:b', '坏数据')
  await sealLocal('lv_hist:a', 'lv_hist:b')
  const [v1, v2] = JSON.parse(localStorage.getItem('lv_hist:a')!)
  expect(v1.data.username).toBe('u')
  expect(v1.data.password).toMatchObject({ encrypted: true })
  expect(await decryptPasswordWithKey(v1.data.password, key)).toBe('旧密码')
  expect(v2.data.password).toEqual(sealed)
  expect(localStorage.getItem('lv_hist:b')).toBe('坏数据')
})

describe('上云前的密码', () => {
  it('已解锁：base64 密码换成密文再推', async () => {
    const s = useE2EStore()
    s.setEnabled(true); s.setKey(key); s.setUnlocked(true)
    const out = await useE2ECipher().encryptItem('bookmark', { title: 't', password: safeBtoa('导入的') })
    const remote = _serializePassword(out.password)
    expect(isThreePartCipher(remote)).toBe(true)
    expect(await decryptPasswordWithKey(remote, key)).toBe('导入的')
  })
  it('没开加密：保持原样', async () => {
    expect((await useE2ECipher().encryptItem('bookmark', { password: 'eA==' })).password).toBe('eA==')
  })
  it('锁定时等解锁；只改标题的不受影响', () => {
    expect(_fieldsNeedUnlock('bookmark', { password: 'eA==' })).toBe(true)
    expect(_fieldsNeedUnlock('bookmark', { password: 'eA==' }, ['password'])).toBe(true)
    expect(_fieldsNeedUnlock('bookmark', { password: 'eA==', title: 't' }, ['title'])).toBe(false)
    expect(_fieldsNeedUnlock('bookmark', { password: { encrypted: true } }, ['password'])).toBe(false)
    expect(_fieldsNeedUnlock('bookmark', { password: '' })).toBe(false)
  })
})
