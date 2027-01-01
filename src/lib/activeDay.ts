/**
 * activeDay.ts — 登录用户打开或切回本站时记一次「来过」
 *
 * 不带任何参数：账号由登录身份得出，日期与时间由服务器取。只记哪天来过、最后一次是几点（每次覆盖，不留历史），
 * 不记次数、网址或内容。口径写在隐私政策 1.3 / 5.3 与迁移 20270102000001，要多记任何东西都得先改那两处。
 */
import { isSyncAllowedFor } from './dataOwner.js'
import { dbRpc } from './dbApi.js'
import { isErrorReportingEnabled } from './errorReporter.js'
import { safeGetItem, safeSetItem } from './storageSafe.js'

/** 本机上次记成的时间（毫秒，随账号走；旧版存的是天数，数值小，会当作很久以前） */
export const ACTIVE_DAY_KEY = 'lv_active_day'
/** 至少隔这么久才再记或重试，免得每次切回窗口都发请求；所以最后来访时间有约 10 分钟误差 */
const MIN_GAP_MS = 10 * 60_000
const DAY_MS = 86_400_000
const CN_OFFSET_MS = 8 * 3_600_000

const dayOf = (ms: number) => Math.floor((ms + CN_OFFSET_MS) / DAY_MS)

let _triedAt = 0
let _triedFor = ''

export async function recordActiveDay(uid: string | undefined): Promise<void> {
  // 本机开发与自动化测试不计；后台标签页自己恢复的不算来过
  if (!uid || !isErrorReportingEnabled() || navigator.webdriver) return
  if (document.visibilityState === 'hidden' || !isSyncAllowedFor(uid)) return
  const now = Date.now()
  const last = Number(safeGetItem(ACTIVE_DAY_KEY)) || 0
  // 过了零点照常记新的一天；本机时钟被调回过去（last 在将来）时不受限制
  if (dayOf(last) === dayOf(now) && last <= now && now - last < MIN_GAP_MS) return
  const attempt = `${uid}|${dayOf(now)}`
  if (_triedFor === attempt && now - _triedAt < MIN_GAP_MS) return
  _triedFor = attempt
  _triedAt = now
  try {
    const { data, error } = await dbRpc<boolean>('record_my_active_day')
    // 期间换了账号就不落标记，否则新账号当天会漏记
    if (!error && data === true && isSyncAllowedFor(uid)) safeSetItem(ACTIVE_DAY_KEY, String(now))
  } catch { /* 统计失败不打扰用户 */ }
}
