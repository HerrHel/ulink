/**
 * 常见邮箱后缀的拼写提醒（gamil.com → gmail.com）：验证码发到不存在的地址，用户只会一直等。
 * 只给建议，不拦发送；拿不准的一律不提醒，免得把真实存在的域名说成写错。
 */
const NAMES: Record<string, string> = {
  gmail: 'gmail.com', outlook: 'outlook.com', hotmail: 'hotmail.com', foxmail: 'foxmail.com', icloud: 'icloud.com',
  qq: 'qq.com', '163': '163.com', '126': '126.com', sina: 'sina.com', yahoo: 'yahoo.com',
}
/** 名字太短的差一个字就可能是别家，只认后缀写错 */
const FUZZY = ['gmail', 'outlook', 'hotmail', 'foxmail', 'icloud']
/** 与上面只差一个字、但真实存在的邮箱 */
const REAL = new Set(['mail', 'ymail', 'email'])
const BAD_TLD = new Set(['con', 'cmo', 'ocm', 'comm', 'coom', 'cm', 'co', 'om', 'vom', 'xom', 'cim', 'cpm', 'cn.com', 'c0m', 'comn', 'coml'])

/** 多一个、少一个、错一个，或相邻两个字母颠倒 */
function oneOff(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1 || a === b) return false
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  const x = a.slice(i), y = b.slice(i)
  return x.slice(1) === y.slice(1) || x.slice(1) === y || x === y.slice(1)
    || (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2))
}

/** 像是写错时返回改好的完整地址，否则返回空串 */
export function suggestEmail(email: string): string {
  const at = email.lastIndexOf('@')
  if (at < 1) return ''
  const user = email.slice(0, at)
  const raw = email.slice(at + 1).toLowerCase()
  // 中文输入法容易打出句号、逗号；漏掉点的写成 qqcom
  const domain = raw.replace(/[。，,]/g, '.').replace(/^([^.]+)com$/, (all, n: string) => (NAMES[n] ? `${n}.com` : all))
  const dot = domain.indexOf('.')
  if (dot < 1) return ''
  const name = domain.slice(0, dot), tld = domain.slice(dot + 1)
  const fixed = NAMES[name] ? name : REAL.has(name) ? undefined : FUZZY.find((n) => oneOff(name, n))
  if (!fixed) return ''
  const target = NAMES[fixed]
  if (domain === target) return raw === target ? '' : `${user}@${target}`
  return tld === 'com' || BAD_TLD.has(tld) ? `${user}@${target}` : ''
}
