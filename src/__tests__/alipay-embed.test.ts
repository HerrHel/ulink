/** 支付宝电脑端付款码：必须是扫一次就能付的嵌入码，不能是电脑收银台网址画成的二维码 */
import { generateKeyPairSync, createVerify } from 'node:crypto'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { isAlipayEmbedUrl } from '../contracts/pay.js'

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})
vi.stubEnv('ALIPAY_APP_ID', 'test-app')
vi.stubEnv('ALIPAY_PRIVATE_KEY', privateKey)
vi.stubEnv('ALIPAY_PUBLIC_KEY', publicKey)
vi.stubEnv('ALIPAY_NOTIFY_URL', 'https://ulink.ren/pay/notify/alipay')
afterAll(() => vi.unstubAllEnvs())

const alipay = createRequire(import.meta.url)(resolve('cloudbase/functions/pay/lib/alipay.js'))
const order = { outTradeNo: 'o1', subject: 'PRO', totalCents: 1500, timeoutMinutes: 30 }
const parse = (url: string) => {
  const p = Object.fromEntries(new URL(url).searchParams)
  const { sign, ...rest } = p
  return { p, biz: JSON.parse(p.biz_content), signed: createVerify('RSA-SHA256').update(alipay.buildRequestSignContent(rest), 'utf8').verify(publicKey, sign, 'base64') }
}

describe('支付宝付款码', () => {
  it('电脑端：qrCode 是嵌入模式且不跳回，payUrl 是普通收银台；两者同一笔订单、签名都有效', async () => {
    const r = await alipay.createOrder({ ...order, isMobile: false })
    const embed = parse(r.qrCode)
    const page = parse(r.payUrl)
    expect(embed.biz).toMatchObject({ out_trade_no: 'o1', total_amount: '15.00', qr_pay_mode: '4', qrcode_width: 172 })
    expect(embed.p.return_url).toBeUndefined()
    expect(page.biz.qr_pay_mode).toBeUndefined()
    expect(page.biz.out_trade_no).toBe('o1')
    expect(page.p.return_url).toContain('https://ulink.ren/')
    expect([embed.signed, page.signed]).toEqual([true, true])
    expect(isAlipayEmbedUrl(r.qrCode)).toBe(true)
    expect(isAlipayEmbedUrl(r.payUrl)).toBe(false)
  })

  it('手机端仍是唤起 App 的网址；非支付宝网关的地址不嵌入', async () => {
    const r = await alipay.createOrder({ ...order, isMobile: true })
    expect(parse(r.payUrl).p.method).toBe('alipay.trade.wap.pay')
    expect(isAlipayEmbedUrl(r.qrCode)).toBe(false)
    for (const bad of [null, '', 'https://evil.test/gateway.do?qr_pay_mode', 'https://openapi.alipay.com.evil.test/gateway.do?qr_pay_mode']) expect(isAlipayEmbedUrl(bad)).toBe(false)
  })
})
