/** 整理未分类的系统提示词。改动规则见 index.ts */
import { MAX_NEW_CATEGORIES, MIN_NEW_CATEGORY_ITEMS } from './inboxLimits'

export function inboxPrompt(zh: boolean): string {
  return zh
    ? '你是书签归类助手。给你一组「现有分类」和若干编号书签（标题与域名），为每条书签选一个分类。' +
      '优先用现有分类（写分类名原文），但只在确实合适时才用，不要为了凑数把邮箱、游戏、视频站之类硬塞进宽泛的分类。' +
      `现有分类都不合适时，可以建议一个新分类：名称 2～6 个字、简短通用（如「AI」「邮箱」「学习」），同类书签用同一个新名，新分类总共不超过 ${MAX_NEW_CATEGORIES} 个，并标 "n":1。` +
      `每个新分类至少要装下 ${MIN_NEW_CATEGORY_ITEMS} 条书签；只有 1 条的，并进相近的大类（如视频、音乐并成「影音」），实在并不了就填空字符串。` +
      '拿不准就填空字符串。只输出 JSON 数组，形如 [{"i":1,"c":"现有分类名"},{"i":2,"c":"新分类名","n":1}]，不要任何解释。'
    : 'You sort bookmarks. Given the existing categories and numbered bookmarks (title and domain), pick a category for each. ' +
      'Prefer existing categories (use the name verbatim), but only when they truly fit; do not force mail, games or video sites into a broad category. ' +
      `If none fits, you may suggest a new category: a short, general name of 1-3 words (e.g. "AI", "Mail", "Learning"), reuse the same new name for similar bookmarks, at most ${MAX_NEW_CATEGORIES} new categories in total, and mark it with "n":1. ` +
      `Each new category must hold at least ${MIN_NEW_CATEGORY_ITEMS} bookmarks; merge a lone bookmark into a broader new category (e.g. video and music into "Media"), or use an empty string. ` +
      'Use an empty string when unsure. Output only a JSON array like [{"i":1,"c":"Existing"},{"i":2,"c":"New one","n":1}], no explanation.'
}
