/**
 * passwordStrength — 主密码是否太容易猜
 *
 * 主密码的校验数据会存到云端，拿到它的人可以离线一个个试，所以只看长度不够：
 * 估算「要试多少次」，连号、重复、常见词都按一次就能猜到来算。只在设置新主密码时用，
 * 解锁与跟随其他设备时不检查，免得把老用户挡在外面。
 */
const MIN_BITS = 40
/** 字母加数字的组合放宽一点：lihua123 这类最常见的写法不该被拦 */
const MIN_BITS_MIXED = 36
/** 只有数字：约等于 12 位没有规律的数字，手机号和日期不够 */
const MIN_BITS_DIGITS = 39

// 小写、按还原后的形式写（p@ssw0rd → password）
const COMMON = [
  'password', 'passwd', 'passcode', 'iloveyou', 'welcome', 'monkey', 'dragon', 'master', 'admin', 'administrator',
  'letmein', 'login', 'sunshine', 'princess', 'football', 'baseball', 'superman', 'batman', 'shadow', 'michael',
  'freedom', 'whatever', 'trustno', 'starwars', 'secret', 'hello', 'google', 'facebook', 'computer', 'internet',
  'woaini', 'nihao', 'mima', 'zhimima', 'zhumima', 'wodemima', 'zhangsan', 'aini', 'ulink', 'yulian', 'linkvault',
  'test', 'root', 'user', 'love', 'pass',
].sort((a, b) => b.length - a.length)

const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', '1qaz2wsx3edc4rfv5tgb6yhn7ujm']
const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', $: 's', '!': 'i' }

/** b 是不是接着 a 顺手按出来的：重复、连号、键盘相邻 */
function follows(a: string, b: string): boolean {
  if (a === b || Math.abs(a.charCodeAt(0) - b.charCodeAt(0)) === 1) return true
  return ROWS.some((r) => {
    const i = r.indexOf(a)
    return i >= 0 && (r[i + 1] === b || r[i - 1] === b)
  })
}

interface Guess {
  /** 猜中大约需要多少次（以 2 为底的对数） */
  bits: number
  /** 含常见词 */
  common: boolean
  /** 有连号、重复或键盘相邻的一串 */
  sequence: boolean
}

function guess(password: string): Guess {
  let rest = password.toLowerCase()
  let plain = [...rest].map((c) => LEET[c] ?? c).join('')
  if (plain.length !== rest.length) plain = rest
  let bits = 0
  const seen = new Set<string>()
  for (const word of COMMON) {
    for (let i = plain.indexOf(word); i >= 0; i = plain.indexOf(word)) {
      if (!seen.has(word)) bits += 7
      seen.add(word)
      plain = plain.slice(0, i) + ' ' + plain.slice(i + word.length)
      rest = rest.slice(0, i) + ' ' + rest.slice(i + word.length)
    }
  }
  const pool = (/[a-z]/.test(password) ? 26 : 0) + (/[A-Z]/.test(password) ? 26 : 0) + (/\d/.test(password) ? 10 : 0)
    + (/[!-/:-@[-`{-~ ]/.test(password) ? 33 : 0) + (/[^\x20-\x7e]/.test(password) ? 1000 : 0)
  const perChar = Math.log2(pool || 1)

  // 整段重复（abcabcabc）只算一段
  const unit = /^(.+?)\1+$/s.exec(rest)?.[1] ?? rest
  let prev = ''
  let run = 1
  let sequence = unit !== rest
  for (const c of unit) {
    run = prev && prev !== ' ' && follows(prev, c) ? run + 1 : 1
    // 连着 3 个起才算顺手按的，两个相邻可能只是碰巧
    if (run > 2) sequence = true
    bits += c === ' ' ? 0 : run > 2 ? 1 : perChar
    prev = c
  }
  return { bits, common: seen.size > 0, sequence }
}

/** 太容易猜的原因：只有数字 / 含常见词 / 连号重复 / 种类太少又不够长 */
export type WeakReason = 'digits' | 'common' | 'sequence' | 'short'

/** 够长但太容易猜时返回原因（长度不足由「还需几位」提示） */
export function weakReason(password: string): WeakReason | null {
  if (password.length < 8) return null
  const { bits, common, sequence } = guess(password)
  if (/^\d+$/.test(password)) return bits < MIN_BITS_DIGITS ? 'digits' : null
  const min = /[a-z]/i.test(password) && /\d/.test(password) ? MIN_BITS_MIXED : MIN_BITS
  if (bits >= min) return null
  return common ? 'common' : sequence ? 'sequence' : 'short'
}

/** 能不能用作新主密码 */
export function isUsablePassword(password: string): boolean {
  return password.length >= 8 && !weakReason(password)
}
