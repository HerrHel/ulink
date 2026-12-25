import { describe, it, expect } from 'vitest'
import { isMicrosoftMail } from '../lib/microsoftMail'

describe('isMicrosoftMail', () => {
  it.each(['a@outlook.com', 'a@Hotmail.com ', 'a@msn.com', 'a@live.cn', 'a@hotmail.co.uk', 'a@outlook.com.br', 'a@windowslive.com'])('%s 是微软邮箱', (e) => {
    expect(isMicrosoftMail(e)).toBe(true)
  })
  it.each(['', 'outlook.com', '@msn.com', 'a@qq.com', 'a@gmail.com', 'outlook.com@qq.com', 'a@notoutlook.com', 'a@outlook.com.evil.org', 'a@live.example.com'])('「%s」不是', (e) => {
    expect(isMicrosoftMail(e)).toBe(false)
  })
})
