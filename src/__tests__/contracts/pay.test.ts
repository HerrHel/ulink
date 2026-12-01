/**
 * contracts/pay — 支付前后端契约测试
 * 锁定：请求体窄化、订单归一化、错误码映射全覆盖（服务端每个错误码都有明确前端归类），
 * 以及云函数路由确实使用契约白名单（派生文件存在）。
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  PAY_ACTIONS,
  PAY_SERVER_ERRORS,
  isPayAction,
  normalizeOrder,
  parseCreateOrderRequest,
  parseStatusRequest,
  toPaymentError,
} from '../../contracts/pay.js'
import { t, setLocale } from '../../i18n/index.js'

describe('parse*Request', () => {
  it('create：去空格、校验渠道', () => {
    expect(parseCreateOrderRequest({ planId: ' plus_yearly ', channel: 'alipay', isMobile: 1 })).toEqual({
      ok: true,
      value: { planId: 'plus_yearly', channel: 'alipay', isMobile: true, returnUrl: undefined },
    })
    expect(parseCreateOrderRequest({ planId: 'x', channel: 'paypal' })).toEqual({ ok: false, error: 'invalid_params' })
    expect(parseCreateOrderRequest({ channel: 'wechat' }).ok).toBe(false)
  })
  it('status：sync 只认显式 true', () => {
    expect(parseStatusRequest({ orderId: 'o1', sync: 'true' })).toEqual({ ok: true, value: { orderId: 'o1', sync: false } })
    expect(parseStatusRequest({}).ok).toBe(false)
  })
})

describe('normalizeOrder', () => {
  it('缺 orderId → null；未知状态按 pending', () => {
    expect(normalizeOrder({})).toBeNull()
    expect(normalizeOrder({ orderId: 'o', status: 'weird' })?.status).toBe('pending')
  })
})

describe('toPaymentError', () => {
  it('每个服务端错误码都映射到有 i18n 文案的前端枚举', () => {
    setLocale('zh-CN')
    for (const code of PAY_SERVER_ERRORS) {
      const e = toPaymentError(code, 400)
      const text = t(`purchase.error.${e}`)
      expect(text, code).not.toBe(`purchase.error.${e}`)
    }
  })
  it('503 非显式未配置 → 暂时繁忙（不再冒充「未配置」）', () => {
    expect(toPaymentError('order_attach_failed', 503)).toBe('temporarily_unavailable')
    expect(toPaymentError(undefined, 503)).toBe('temporarily_unavailable')
    expect(toPaymentError('not_configured', 503)).toBe('not_configured')
  })
})

describe('云函数接线', () => {
  it('PAY_ACTIONS 与派生文件同步，pay 路由用契约白名单', () => {
    expect(PAY_ACTIONS).toContain('transactions')
    expect(isPayAction('orders')).toBe(true)
    const dir = resolve(process.cwd(), 'cloudbase/functions/pay')
    expect(existsSync(resolve(dir, 'pay-contract.js'))).toBe(true)
    const src = readFileSync(resolve(dir, 'index.js'), 'utf8')
    expect(src).toContain("require('./pay-contract.js')")
    expect(src).toContain('isPayAction(action)')
    expect(src).not.toContain('ALLOWED_ACTIONS')
  })
})
