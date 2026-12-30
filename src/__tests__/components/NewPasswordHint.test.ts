/** 新主密码的提示要说清原因，且紧跟在输入框后面（底部会被手机键盘挡住） */
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import NewPasswordHint from '../../components/modals/NewPasswordHint.vue'

describe('NewPasswordHint', () => {
  it.each([
    ['abc', '还需 5 位'], ['13958276431', '请加上字母'], ['password123', '常见的词'], ['qwer1234', '连着或重复'], ['xiaoming', '加几个数字'],
  ])('%s → %s', (password, text) => {
    expect(mount(NewPasswordHint, { props: { password } }).text()).toContain(text)
  })
  it('没填或能用时不显示', () => {
    for (const password of ['', 'lihua123']) expect(mount(NewPasswordHint, { props: { password } }).text()).toBe('')
  })
})
