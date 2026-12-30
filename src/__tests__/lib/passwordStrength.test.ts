import { describe, expect, it } from 'vitest'
import { isUsablePassword, weakReason } from '../../lib/passwordStrength.js'

describe('主密码强度', () => {
  it.each([
    ['12345678', 'digits'], ['87654321', 'digits'], ['11111111', 'digits'], ['19990101', 'digits'], ['83047261', 'digits'],
    ['13800138000', 'digits'], ['13958276431', 'digits'], ['123456789012345', 'digits'],
    ['password', 'common'], ['P@ssw0rd123', 'common'], ['password123!', 'common'], ['woaini1314', 'common'], ['admin888', 'common'],
    ['iloveyou2024', 'common'], ['zhangsan123', 'common'],
    ['aaaaaaaaaaaaaaaaaaaa', 'sequence'], ['abcdefghijkl', 'sequence'], ['qwertyuiop', 'sequence'], ['1qaz2wsx3edc', 'sequence'],
    ['abcabcabcabc', 'sequence'], ['qwer1234', 'sequence'], ['abc12345', 'sequence'], ['a1234567', 'sequence'],
    ['xiaoming', 'short'],
  ])('太容易猜：%s（%s）', (pw, reason) => {
    expect(weakReason(pw)).toBe(reason)
    expect(isUsablePassword(pw)).toBe(false)
  })
  it.each(['k7#mQ2vx', 'g4tw9bz2', '蓝鲸散步喝咖啡吧', 'river tuba candle', 'Cb-e2e-master-pw-9x', 'mySecurePassword123', '730264918257306',
    // 普通用户最常见的写法，不该被拦
    'lihua123', 'Lihua123', 'zhang1990', 'hjkw8492', '830472619358'])('可以用：%s', (pw) => {
    expect(weakReason(pw)).toBeNull()
    expect(isUsablePassword(pw)).toBe(true)
  })
  it('不足 8 位不算「太容易猜」，但也不能用', () => {
    expect(weakReason('a1!')).toBeNull()
    expect(isUsablePassword('a1!')).toBe(false)
  })
})
