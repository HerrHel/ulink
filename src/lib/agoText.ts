/** agoText.ts — 收藏时间的口语说法（5分钟前 / 昨天 / 3个月前），措辞由浏览器按界面语言给出 */
import { getLocale, t } from '../i18n/index.js'

const MIN = 60_000
const DAY = 86_400_000

export function agoText(ts: number | undefined, now = Date.now()): string {
  if (!ts || ts <= 0) return ''
  const rtf = new Intl.RelativeTimeFormat(getLocale(), { numeric: 'auto' })
  const diff = Math.max(0, now - ts)
  // 「昨天」按日历日算，不按满 24 小时
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(Math.min(ts, now)).setHours(0, 0, 0, 0)) / DAY)
  if (days < 1 || diff < 60 * MIN) {
    const mins = Math.floor(diff / MIN)
    if (mins < 1) return t('msg.justNow')
    return mins < 60 ? rtf.format(-mins, 'minute') : rtf.format(-Math.floor(mins / 60), 'hour')
  }
  if (days < 30) return rtf.format(-days, 'day')
  return days < 365 ? rtf.format(-Math.floor(days / 30), 'month') : rtf.format(-Math.floor(days / 365), 'year')
}
