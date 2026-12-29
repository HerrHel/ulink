/**
 * 渠道退款单测（本地管理页「一键原路退款」的底层）：
 * 金额单位、幂等退款单号、接口错误透传，都是真金白银的边界。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const requireCjs = createRequire(import.meta.url)
const PAY_LIB = join(process.cwd(), 'cloudbase/functions/pay/lib')
const wxpay = requireCjs(join(PAY_LIB, 'wxpay.js')) as {
  createRefund: (p: Record<string, unknown>) => Promise<{ refundId: string | null; outRefundNo: string; status: string | null }>
}
const alipay = requireCjs(join(PAY_LIB, 'alipay.js')) as {
  refundOrder: (p: Record<string, unknown>) => Promise<{ refundId: string | null; status: string | null }>
}
// 本地管理页是纯 .mjs 脚本，没有类型声明；这里测试的就是脚本行为
// @ts-expect-error no d.ts for admin scripts
import { loadChannelEnv, refundNo, refundToChannel } from '../../scripts/admin/channel-refund.mjs'
// @ts-expect-error no d.ts for admin scripts
import { InputError, refundTarget } from '../../scripts/admin/queries.mjs'

const keys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})
const ORIGINAL = { ...process.env }
const realFetch = globalThis.fetch

interface Call { url: string; init: RequestInit }
let calls: Call[] = []
function mockFetch(status: number, body: unknown) {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init || {} })
    return new Response(JSON.stringify(body), { status })
  }) as typeof fetch
}

beforeEach(() => {
  calls = []
  Object.assign(process.env, {
    ALIPAY_APP_ID: 'app', ALIPAY_PRIVATE_KEY: keys.privateKey, ALIPAY_PUBLIC_KEY: keys.publicKey,
    WXPAY_APPID: 'app', WXPAY_MCHID: '1900000001', WXPAY_SERIAL_NO: 'SERIAL1', WXPAY_PRIVATE_KEY: keys.privateKey,
    WXPAY_APIV3_KEY: 'k'.repeat(32), WXPAY_PUBLIC_KEY: keys.publicKey, WXPAY_NOTIFY_URL: 'https://example.test/n',
  })
  delete process.env.ALIPAY_GATEWAY
})
afterEach(() => {
  process.env = { ...ORIGINAL }
  globalThis.fetch = realFetch
})

describe('微信退款 createRefund', () => {
  it('POST /v3/refund/domestic/refunds，金额用分、带商户签名', async () => {
    mockFetch(200, { refund_id: 'wx-refund-1', out_refund_no: 'RF_abc', status: 'PROCESSING' })
    const r = await wxpay.createRefund({
      outTradeNo: 'abc', transactionId: 'wx-tx-1',
      refundCents: 1500, totalCents: 1500, outRefundNo: 'RF_abc', reason: '测试订单',
    })
    expect(r).toMatchObject({ refundId: 'wx-refund-1', outRefundNo: 'RF_abc', status: 'PROCESSING' })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://api.mch.weixin.qq.com/v3/refund/domestic/refunds')
    expect(calls[0].init.method).toBe('POST')
    expect(String((calls[0].init.headers as Record<string, string>).Authorization)).toMatch(/^WECHATPAY2-SHA256-RSA2048 mchid="1900000001",.*serial_no="SERIAL1"$/)
    const body = JSON.parse(String(calls[0].init.body))
    expect(body).toEqual({
      transaction_id: 'wx-tx-1',
      out_refund_no: 'RF_abc',
      reason: '测试订单',
      notify_url: 'https://example.test/n',
      amount: { refund: 1500, total: 1500, currency: 'CNY' },
    })
  })

  it('没有 transaction_id 时用 out_trade_no；原因截断到 80 字', async () => {
    mockFetch(200, { refund_id: 'r', out_refund_no: 'RF_abc', status: 'SUCCESS' })
    await wxpay.createRefund({ outTradeNo: 'abc', refundCents: 1500, totalCents: 1500, outRefundNo: 'RF_abc', reason: '退'.repeat(120) })
    const body = JSON.parse(String(calls[0].init.body))
    expect(body.transaction_id).toBeUndefined()
    expect(body.out_trade_no).toBe('abc')
    expect(body.reason).toHaveLength(80)
  })

  it('渠道拒绝（4xx）→ 抛错带错误码，不假装成功', async () => {
    mockFetch(403, { code: 'NOT_ENOUGH', message: '基本账户余额不足' })
    await expect(wxpay.createRefund({ outTradeNo: 'abc', refundCents: 1500, totalCents: 1500, outRefundNo: 'RF_abc' }))
      .rejects.toMatchObject({ code: 'NOT_ENOUGH', status: 403 })
  })
})

describe('支付宝退款 refundOrder', () => {
  it('method=alipay.trade.refund，金额用元、带 out_request_no', async () => {
    mockFetch(200, { alipay_trade_refund_response: { code: '10000', fund_change: 'Y', trade_no: 'ali-trade-1', refund_fee: '15.00' } })
    const r = await alipay.refundOrder({ outTradeNo: 'abc', refundCents: 1500, outRequestNo: 'RF_abc', reason: '测试订单' })
    expect(r).toMatchObject({ refundId: 'ali-trade-1', status: 'SUCCESS' })
    const params = new URLSearchParams(String(calls[0].init.body))
    expect(params.get('method')).toBe('alipay.trade.refund')
    expect(params.get('sign_type')).toBe('RSA2')
    expect(params.get('sign')).toBeTruthy()
    expect(JSON.parse(params.get('biz_content') || '{}')).toEqual({
      out_trade_no: 'abc', refund_amount: '15.00', out_request_no: 'RF_abc', refund_reason: '测试订单',
    })
  })

  it('fund_change=N → 标为未确认，不当成功', async () => {
    mockFetch(200, { alipay_trade_refund_response: { code: '10000', fund_change: 'N', trade_no: 't' } })
    const r = await alipay.refundOrder({ outTradeNo: 'abc', refundCents: 1500, outRequestNo: 'RF_abc' })
    expect(r.status).toBe('UNCONFIRMED')
  })

  it('业务失败 → 抛错带 sub_code', async () => {
    mockFetch(200, { alipay_trade_refund_response: { code: '40004', sub_code: 'ACQ.TRADE_STATUS_ERROR', sub_msg: '交易状态不合法' } })
    await expect(alipay.refundOrder({ outTradeNo: 'abc', refundCents: 1500, outRequestNo: 'RF_abc' }))
      .rejects.toMatchObject({ code: 'ACQ.TRADE_STATUS_ERROR' })
  })
})

describe('本地管理页退款编排', () => {
  it('退款单号按订单号 + 已退金额生成（重试幂等）', () => {
    expect(refundNo('0123456789abcdef0123456789abcdef', 0)).toBe('RF_0123456789abcdef0123456789abcdef')
    expect(refundNo('0123456789abcdef0123456789abcdef', 500)).toBe('RF_0123456789abcdef0123456789abcdef_500')
    expect(refundNo('0123456789abcdef0123456789abcdef', 500).length).toBeLessThanOrEqual(64)
  })

  it('refundToChannel 走微信并传对金额与单号', async () => {
    mockFetch(200, { refund_id: 'r1', out_refund_no: 'RF_abc', status: 'PROCESSING' })
    const r = await refundToChannel({
      channel: 'wechat', orderId: 'abc', transactionId: 'tx1', totalCents: 1500, refundCents: 1500, refundedBefore: 0, reason: '测试',
    })
    expect(r).toMatchObject({ refundId: 'r1', outRefundNo: 'RF_abc', status: 'PROCESSING' })
    expect(calls[0].url).toContain('/v3/refund/domestic/refunds')
  })

  it('订单号非法 → 读订单前就被拒绝', () => {
    expect(() => refundTarget("abc'; DROP TABLE orders;--")).toThrow(InputError)
  })
})

describe('读取本机渠道密钥', () => {
  it('引号内的多行 PEM 读全；单行、单引号、空值照旧，且不吞下一行', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lv-env-'))
    const file = join(dir, 'env')
    const names = ['WXPAY_T_PEM', 'WXPAY_T_LINE', 'ALIPAY_T_EMPTY', 'ALIPAY_T_QUOTE', 'ALIPAY_T_LAST']
    try {
      writeFileSync(file, ['WXPAY_T_PEM="-----BEGIN X-----', 'abc=', '-----END X-----"', 'WXPAY_T_LINE=-----BEGIN X-----\\nabc', 'ALIPAY_T_EMPTY=',
        "ALIPAY_T_QUOTE = 'v 1' ", 'OTHER=1', 'ALIPAY_T_LAST=9'].join('\r\n'))
      loadChannelEnv(file)
      expect(names.map((n) => process.env[n])).toEqual(['-----BEGIN X-----\nabc=\n-----END X-----', '-----BEGIN X-----\\nabc', '', 'v 1', '9'])
    } finally {
      for (const n of names) delete process.env[n]
      rmSync(dir, { recursive: true })
    }
  })
})
