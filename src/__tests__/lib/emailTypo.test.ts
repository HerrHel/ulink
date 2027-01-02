import { describe, expect, it } from 'vitest'
import { suggestEmail } from '../../lib/emailTypo.js'

describe('suggestEmail', () => {
  it.each([
    ['gamil.com', 'gmail.com'], ['gmial.com', 'gmail.com'], ['gmai.com', 'gmail.com'], ['gmaill.com', 'gmail.com'], ['gnail.com', 'gmail.com'],
    ['gmail.con', 'gmail.com'], ['gamil.con', 'gmail.com'], ['GAMIL.com', 'gmail.com'],
    ['outlok.com', 'outlook.com'], ['hotmial.com', 'hotmail.com'], ['foxmai.com', 'foxmail.com'], ['iclod.com', 'icloud.com'],
    ['qq.con', 'qq.com'], ['qq.comm', 'qq.com'], ['qqcom', 'qq.com'], ['qq。com', 'qq.com'], ['163,com', '163.com'], ['126.cm', '126.com'],
  ])('%s → %s', (bad, good) => {
    expect(suggestEmail(`Zhang.san@${bad}`)).toBe(`Zhang.san@${good}`)
  })

  it.each(['qq.com', 'gmail.com', 'QQ.com', 'vip.qq.com', 'mail.com', 'ymail.com', 'email.com', 'live.com', '188.com', '139.com', 'aq.com', 'hotmail.co.uk', 'outlook.jp', 'yahoo.co.jp', 'sina.cn', 'ulink.ren', 'qq', 'gmail', 'gmail.', ''])('%s 不提醒', (d) => {
    expect(suggestEmail(`a@${d}`)).toBe('')
  })

  it('还没输入完整时不提醒', () => {
    for (const v of ['', 'abc', '@gamil.com', 'gamil.com']) expect(suggestEmail(v)).toBe('')
  })
})
