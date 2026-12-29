import { it, expect } from 'vitest'
import { WORKSPACE_TIPS } from '../../composables/ui/useRotatingPlaceholder.js'

it('AI 输入框的提示一行放得下（手机约 22 个汉字 / 44 个字母）', () => {
  for (const tip of WORKSPACE_TIPS) {
    expect(tip.zh.length, tip.zh).toBeLessThanOrEqual(22)
    expect(tip.en.length, tip.en).toBeLessThanOrEqual(44)
  }
})
