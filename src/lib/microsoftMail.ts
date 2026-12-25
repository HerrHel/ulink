/**
 * 是否微软系个人邮箱（Outlook / Hotmail / Live / MSN）。
 * 这些邮箱常把 ulink.ren 的验证码拦进垃圾邮件（2026-12-25 实测 Hotmail），据此显示提醒。
 * 只看域名：自有域名托管在微软的企业邮箱认不出来，仍由通用的「含垃圾箱」文案兜底。
 */
const MS_MAIL_DOMAIN = /^(?:(?:outlook|hotmail|live)\.(?:com|[a-z]{2}|com?\.[a-z]{2})|msn\.com|windowslive\.com|passport\.com)$/

export function isMicrosoftMail(email: string): boolean {
  const at = email.lastIndexOf('@')
  return at > 0 && MS_MAIL_DOMAIN.test(email.slice(at + 1).trim().toLowerCase())
}
