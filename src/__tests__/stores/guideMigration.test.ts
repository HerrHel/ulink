/** 上手指南迁移：用户没动过的旧版官方指南换成新版，改过的不碰 */
import { describe, it, expect } from 'vitest'
import { isUneditedOldGuide } from '../../stores/migrations.js'
import { getWelcomeNotes, LANDING_CARD_BM_ID } from '../../config/welcome-data.js'
import { OFFICIAL_SITE_LANDING_ID } from '../../stores/dataActionsBookmarks.js'

// 2026-12-29 改成手机电脑通用说法之前的原文：把改动倒推回去
const zhBeforeNeutral = () => getWelcomeNotes('zh-CN')
  .replace('在分类栏切换分类（手机点左上角菜单），顶部可以搜索，电脑上也可以按 <code>Ctrl+K</code>', '左侧切换分类，顶栏支持搜索（<code>Ctrl+K</code>）与网格/列表视图切换')
  .replace('点 <strong>+</strong> 新建，电脑上也可以按 <code>Ctrl+N</code>；在「设置 → 数据与维护」导入书签', '顶栏 <strong>+</strong> 或 <code>Ctrl+N</code> 快速新建；卡片右上角或「设置 → 数据与维护」支持导入书签')
  .replace('电脑上把书签拖进笔记即可收纳；支持', '外部书签拖入笔记即可收纳；支持')
const enBeforeNeutral = () => getWelcomeNotes('en-US')
  .replace('Switch categories in the category bar (on phones, tap the menu at the top left); search at the top, or press <code>Ctrl+K</code> on a computer', 'Switch categories on the left; use the top bar for search (<code>Ctrl+K</code>) and layout toggles')
  .replace('Tap <strong>+</strong> to add, or press <code>Ctrl+N</code> on a computer; import bookmarks in Settings', 'Click <strong>+</strong> or press <code>Ctrl+N</code> to add; click "Import" on this card or go to Settings')
  .replace('On a computer, drag cards into notes to curate; add', 'Drag external cards into notes to curate; add')
// 上一版 = 当前版去掉「看看宣传页」那一段（2026-11-25 新增）
const dropLanding = (html: string) => html.replace(/<p>[^<]*<span class="group-inline-card"[^>]*data-bm-id="bm_ulink_landing"[\s\S]*?<\/span><\/span><\/p>/, '')
const prevZh = () => dropLanding(zhBeforeNeutral())
// 英文版另有一步：导入按钮改名「Import」（2026-11-25，带宣传页卡片那版之后）
const enBeforeImportRename = () => enBeforeNeutral().replace('click "Import" on this card', 'click "Import Bookmarks" on this card')
const prevEn = () => dropLanding(enBeforeImportRename())
// 再上一版（eb264055）与上一版的差异只在这几处措辞，倒推即可复原
const prev2Zh = () => prevZh()
  .replace('「设置 → 数据与维护」', '「设置 → 数据管理」')
  .replace('主题外观与数据加密', '主题外观与端到端加密')
const prev2En = () => prevEn()
  .replace('Settings → Data &amp; Maintenance', 'Settings → Data')
  .replace('theme appearance, and encryption', 'theme appearance, and E2E encryption')

describe('isUneditedOldGuide', () => {
  it('上一版中英文原文识别为未编辑旧版', () => {
    expect(isUneditedOldGuide(zhBeforeNeutral())).toBe(true)
    expect(isUneditedOldGuide(enBeforeNeutral())).toBe(true)
    expect(isUneditedOldGuide(prevZh())).toBe(true)
    expect(isUneditedOldGuide(prevEn())).toBe(true)
    expect(isUneditedOldGuide(prev2Zh())).toBe(true)
    expect(isUneditedOldGuide(prev2En())).toBe(true)
    expect(isUneditedOldGuide(enBeforeImportRename())).toBe(true)
  })

  it('当前版本带「宣传页」内联卡片，引用的 id 与官网书签常量一致', () => {
    for (const html of [getWelcomeNotes('zh-CN'), getWelcomeNotes('en-US')]) {
      expect(html).toContain('data-bm-id="' + OFFICIAL_SITE_LANDING_ID + '"')
      expect(prevZh()).not.toContain(OFFICIAL_SITE_LANDING_ID)
    }
    expect(LANDING_CARD_BM_ID).toBe(OFFICIAL_SITE_LANDING_ID)
  })

  it('只认文字：标签/属性被编辑器重排不影响识别', () => {
    const reserialized = prevZh().replace(/<span class="gic-btn">/g, '<span data-x="1" class="gic-btn">')
    expect(isUneditedOldGuide(reserialized)).toBe(true)
  })

  it('用户改过一个字就不替换', () => {
    expect(isUneditedOldGuide(prevZh().replace('欢迎使用', '欢迎来到'))).toBe(false)
  })

  it('当前版本不算旧版（避免每次加载都重写）', () => {
    expect(isUneditedOldGuide(getWelcomeNotes('zh-CN'))).toBe(false)
    expect(isUneditedOldGuide(getWelcomeNotes('en-US'))).toBe(false)
  })
})
