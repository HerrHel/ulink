/**
 * activeDay.ts — 登录用户每天记一次「今天来过」
 *
 * 不带任何参数：账号由登录身份得出，日期由服务器按北京时间取。只记哪天来过，不记时间、次数、网址或内容。
 * 口径写在隐私政策 1.3 / 5.3 与迁移 20261230000002，要多记任何东西都得先改那两处。
 */
import { isSyncAllowedFor } from './dataOwner.js'
import { dbRpc } from './dbApi.js'
import { isErrorReportingEnabled } from './errorReporter.js'
import { safeGetItem, safeSetItem } from './storageSafe.js'

/** 本机记过的那一天（随账号走） */
export const ACTIVE_DAY_KEY = 'lv_active_day'
/** 没记成时隔多久再试，免得每次切回窗口都发请求 */
const RETRY_MS = 10 * 60_000
const DAY_MS = 86_400_000
const CN_OFFSET_MS = 8 * 3_600_000

let _triedAt = 0
let _triedFor = ''

export async function recordActiveDay(uid: string | undefined): Promise<void> {
  // 本机开发与自动化测试不计；后台标签页自己恢复的不算来过
  if (!uid || !isErrorReportingEnabled() || navigator.webdriver) return
  if (document.visibilityState === 'hidden' || !isSyncAllowedFor(uid)) return
  const now = Date.now()
  const day = String(Math.floor((now + CN_OFFSET_MS) / DAY_MS))
  if (safeGetItem(ACTIVE_DAY_KEY) === day) return
  const attempt = `${uid}|${day}`
  if (_triedFor === attempt && now - _triedAt < RETRY_MS) return
  _triedFor = attempt
  _triedAt = now
  try {
    const { data, error } = await dbRpc<boolean>('record_my_active_day')
    // 期间换了账号就不落标记，否则新账号当天会漏记
    if (!error && data === true && isSyncAllowedFor(uid)) safeSetItem(ACTIVE_DAY_KEY, day)
  } catch { /* 统计失败不打扰用户 */ }
}
