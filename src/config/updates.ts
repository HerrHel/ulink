/**
 * 版本更新内容（「消息与反馈」窗口里显示，随站点一起发布）。新的写在最前面。
 *
 * 写法：只写用户能感觉到的变化，内部修复不写；每条不超过 3 点；说清楚现在能做什么，不写「优化体验」。
 * 攒到值得说再加，大约两周到一个月一条。有大功能时把 id 填进 stores/messages.ts 的 HIGHLIGHT_UPDATE，会亮圆点。
 */
export interface UpdateNote {
  id: string
  /** YYYY-MM-DD */
  date: string
  title: { zh: string; en: string }
  items: { zh: string; en: string }[]
}

export const UPDATES: readonly UpdateNote[] = [
  {
    id: '2027-01-02',
    date: '2027-01-02',
    title: { zh: '找书签更快，反馈有回信', en: 'Faster search, and replies to your feedback' },
    items: [
      { zh: '搜索默认搜全部书签，不用先切回「全部」', en: 'Search now covers all bookmarks by default' },
      { zh: '点开空的搜索框，会列出最近收藏的网站', en: 'An empty search box lists what you saved recently' },
      { zh: '登录后提交反馈可以附截图，回信会出现在这里', en: 'Signed in, you can attach screenshots to feedback and see our reply here' },
    ],
  },
  {
    id: '2026-12-29',
    date: '2026-12-29',
    title: { zh: '导入和整理书签', en: 'Importing and tidying up' },
    items: [
      { zh: '导入前先看清会加入哪些书签，导入后 7 天内可以整批撤销', en: 'Preview an import first, and undo the whole batch within 7 days' },
      { zh: '可以找出重复的书签，逐条确认后合并', en: 'Find duplicate bookmarks and merge them one by one' },
      { zh: '手动检查失效链接对所有人开放', en: 'Manual broken-link checks are open to everyone' },
    ],
  },
]
