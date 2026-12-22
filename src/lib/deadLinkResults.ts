/**
 * 死链检测结果表（内存态，按书签 id）。
 *
 * 单独成模块：每张卡片都要读它显示徽标，而检测本体（useDeadLinkChecker + deadLinkDecision）
 * 只有设置页 / 死链弹层才用，不该跟着卡片进首屏。
 */
import { reactive } from 'vue'
import type { CheckResult } from './deadLinkDecision.js'

export const deadLinkResults = reactive<Record<string, CheckResult>>({})
