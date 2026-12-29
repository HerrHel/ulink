/** claimCheck：模型宣称「已保存」但本轮没有写操作落地时才判定，正常叙述不误伤 */
import { describe, it, expect } from 'vitest'
import { checkWriteClaim, claimsWriteDone } from '../../lib/ai/claimCheck.js'

const SAVE = '把这些网站存进我的书签'
const TABLE = '5 个网站都已存入「工具」分类：\n\n| 网站 | 网址 |\n|---|---|\n| Squoosh | https://squoosh.app |'

describe('claimsWriteDone', () => {
  it.each([
    TABLE,
    '已将这 5 个网站全部添加到「工具」分类。',
    '搞定，5 个网站都存进去了！',
    '已按你刚才的要求保存到书签。',
    '没有重复，已全部添加。',
    '5 个网站已全部整理好，存入「工具」分类。',
    '✅ **保存成功**',
    '| Squoosh | ✅ 已存入 |',
    '我帮你新建了「设计」分类。',
    '已删除 3 个书签，可以在回收站找回。',
    '都已存入你之前创建的「工具」分类。',
    "I've saved all 5 sites to your Tools category.",
    'All 5 websites have been added to your bookmarks.',
    'Successfully deleted 3 bookmarks.',
  ])('算完成句：%s', (s) => expect(claimsWriteDone(s)).toBe(true))

  it.each([
    '已找到 5 个网站，可以保存到「工具」分类。',
    '已识别出 5 个可供收藏的网站。',
    '还没有保存，需要我现在存入吗？',
    '如果都已保存，就可以继续分类。',
    '这些网站刚才已经存入「工具」分类。',
    '这个网站之前已保存过了。',
    '你已收藏了 5 个设计网站。',
    '书签库里已收藏 3 个同类工具。',
    '下面是你已保存的书签。',
    '点击卡片上的按钮后，书签就会删除完成。',
    '已生成待确认卡片，确认后删除完成。',
    '```ulink-card\n{"title":"A","notes":"图片已保存到本地"}\n```\n要存哪几个？',
    'I have not saved them yet.',
    'Once saved, you can move them.',
    'I found 5 sites. Want me to save them?',
  ])('不算完成句：%s', (s) => expect(claimsWriteDone(s)).toBe(false))
})

describe('checkWriteClaim', () => {
  it('一个工具都没调就宣称已保存 → 补调用', () => {
    expect(checkWriteClaim({ userText: SAVE, reply: TABLE })).toBe('retry')
    // 只读了网页或换了主题，不算写书签库
    expect(checkWriteClaim({ userText: SAVE, reply: TABLE, results: [
      { name: 'read_webpage', status: 'executed' }, { name: 'toggle_theme', status: 'executed' },
    ] })).toBe('retry')
  })

  it('写操作已落地 → 不处理', () => {
    expect(checkWriteClaim({ userText: SAVE, reply: TABLE, results: [{ name: 'manage_bookmarks', status: 'executed' }] })).toBeNull()
  })

  it('调过但都失败 → 只提示；库里已有或已请用户确认 → 不提示', () => {
    const failed = { name: 'manage_bookmarks', status: 'not_executed' as const }
    expect(checkWriteClaim({ userText: SAVE, reply: TABLE, results: [{ ...failed, resultText: '未执行：添加书签失败' }] })).toBe('notice')
    expect(checkWriteClaim({ userText: SAVE, reply: TABLE, results: [{ ...failed, resultText: '未执行：书签库里已有这个网页' }] })).toBeNull()
    expect(checkWriteClaim({ userText: '补齐备注', reply: '备注已补齐，请点卡片确认。', results: [{ name: 'enrich_bookmarks', status: 'proposed' }] })).toBeNull()
  })

  it.each(['刚才存进去了吗？', '保存了没', '我收藏了哪些设计网站', '介绍一下 Squoosh', 'did you save them?'])(
    '用户没在要求改动：%s', (userText) => expect(checkWriteClaim({ userText, reply: TABLE })).toBeNull())

  it('「好的」接在没动手的方案后面才算要求执行，上一轮已做完或只是道谢都不算', () => {
    expect(checkWriteClaim({ userText: '好的，按方案A执行', reply: TABLE })).toBe('retry')
    expect(checkWriteClaim({ userText: '好的', reply: TABLE, previousTurnWrote: true })).toBeNull()
    expect(checkWriteClaim({ userText: '好的，谢谢', reply: TABLE })).toBeNull()
  })
})
