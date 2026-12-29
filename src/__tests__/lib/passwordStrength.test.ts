import { describe, expect, it } from 'vitest'
import { isUsablePassword, isWeakPassword } from '../../lib/passwordStrength.js'

describe('主密码强度', () => {
  it.each(['12345678', '87654321', '11111111', 'aaaaaaaaaaaaaaaaaaaa', 'abcdefghijkl', 'qwertyuiop', '1qaz2wsx3edc', 'password', 'P@ssw0rd123',
    'password123!', '19990101', '13800138000', 'woaini1314', 'abcabcabcabc', 'admin888', 'iloveyou2024', 'zhangsan123'])('太容易猜：%s', (pw) => {
    expect(isWeakPassword(pw)).toBe(true)
    expect(isUsablePassword(pw)).toBe(false)
  })
  it.each(['k7#mQ2vx', 'g4tw9bz2', '蓝鲸散步喝咖啡吧', 'river tuba candle', 'Cb-e2e-master-pw-9x', 'mySecurePassword123', '730264918257306'])('可以用：%s', (pw) => {
    expect(isUsablePassword(pw)).toBe(true)
  })
  it('不足 8 位不算「太容易猜」，但也不能用', () => {
    expect(isWeakPassword('a1!')).toBe(false)
    expect(isUsablePassword('a1!')).toBe(false)
  })
})
