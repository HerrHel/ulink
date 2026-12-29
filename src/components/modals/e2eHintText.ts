/**
 * E2E 三态门控 hint 文案与字段开放判定（A6-004/A2-004）
 *
 * 从 BookmarkModal.vue / ChildBookmarkEditModal.vue 抽出的纯逻辑——两消费方此前内联同形
 * 重复实现，抽独立纯模块供单测护栏 + 单一真相源防两份漂移。
 *
 * 三态语义（E2E 启用 × 解锁）：
 *   - disabled  | unlocked?  → fieldsOpen=false | hint 「开启加密后可保存账号密码」（引导用户去开启）
 *   - enabled   | locked     → fieldsOpen=false | hint 「点击解锁后可编辑」（引导用户去解锁）
 *   - enabled   | unlocked   → fieldsOpen=true  | hint 不显示（账户、密码两个输入框直接可用）
 *
 * 文案走 i18n（modal.bookmark.e2eHint*）：曾写死中文，英文界面也显示中文提示。
 *
 * 安全引导价值：错配 hint 文案会让用户误判当前为何不能编辑
 *   - 「不能编辑=没开 E2E」误判 → 用户去重置主密码而非解锁，丢失已加密数据
 *   - 「不能编辑=没解锁」误判 → 用户去开启 E2E 而非解锁，误覆盖已有加密态
 */

import { t } from '../../i18n/index.js'

export interface E2EState {
  enabled: boolean
  unlocked: boolean
}

/** 字段开放：仅「已启用且已解锁」才开放账户/密码输入 */
export function e2eFieldsOpen(state: E2EState): boolean {
  return state.enabled && state.unlocked
}

/**
 * 账户与密码合成一行时的 hint：
 *   enabled && !unlocked → 「点击解锁后可编辑」
 *   disabled             → 「开启加密后可保存账号密码」
 * 已解锁时字段直接显示、不渲染提示，返回值不可见。
 */
export function e2eHintBoth(state: E2EState): string {
  return state.enabled && !state.unlocked
    ? t('modal.bookmark.e2eHintUnlockBoth')
    : t('modal.bookmark.e2eHintEnableBoth')
}
