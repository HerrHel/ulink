/**
 * sharedLink.ts — 从 App「复制链接 / 分享」得到的整段文字里取出网址和标题
 *
 * 例：`【与链小技巧-哔哩哔哩】 https://b23.tv/xxx`、`…看看【某某的作品】标题 # 话题 https://v.douyin.com/xxx/ 复制此链接…`
 * 只认有把握的标题写法，认不出就只取网址，不拿「快来看看」这类套话当标题。
 */
export interface SharedLink {
  url: string
  title: string
}

/** 网址到空白、中文或全角标点为止（分享文案常把说明直接接在链接后面） */
const URL_RE = /https?:\/\/[^\s\u3000-\u303f\u4e00-\u9fff\uff00-\uffef<>"'`|]+/i
/** 只是电商 / 平台名，不是内容标题 */
const PLATFORM_ONLY_RE = /^(淘宝|天猫|京东|拼多多|闲鱼|抖音|快手|小红书|微博|知乎|哔哩哔哩|bilibili)$/i
/** 抖音：【某某的作品】后面跟着的才是标题 */
const AUTHOR_WORK_RE = /的(图文)?作品$/
/** 标题末尾的平台尾巴 */
const PLATFORM_TAIL_RE = /\s*[-_|｜—]\s*(哔哩哔哩|bilibili|知乎|小红书|抖音|微博|你的生活(指南|兴趣社区))\s*$/i

function cleanTitle(raw: string): string {
  let s = raw.replace(/\s+/g, ' ').trim()
  // 「标题 | 小红书 - 你的生活指南」有两层尾巴
  for (let i = 0; i < 3 && PLATFORM_TAIL_RE.test(s); i++) s = s.replace(PLATFORM_TAIL_RE, '')
  return s.slice(0, 200).trim()
}

function findTitle(text: string, urlStart: number): string {
  for (const m of text.matchAll(/[【「《]([^【】「」《》]{2,300})[】」》]/g)) {
    const inner = m[1].trim()
    if (AUTHOR_WORK_RE.test(inner)) {
      const after = m.index + m[0].length
      if (after < urlStart) {
        const title = cleanTitle(text.slice(after, urlStart).replace(/#\s*[^\s#]+/g, ' '))
        if (title) return title
      }
      continue
    }
    if (PLATFORM_ONLY_RE.test(inner)) continue
    const title = cleanTitle(inner)
    if (title) return title
  }
  // 知乎：`问题标题 - 某某的回答 - 知乎 https://…`，没有括号但结尾固定
  const zhihu = /^\s*(.{2,200}?)(?:\s*-\s*[^-\n]{1,40}的(?:回答|文章))?\s*-\s*知乎\s*$/.exec(text.slice(0, urlStart))
  return zhihu ? cleanTitle(zhihu[1]) : ''
}

/** 纯网址或没有网址时返回 null（调用方按原样处理） */
export function parseSharedLink(input: string): SharedLink | null {
  const text = input.trim()
  if (/^https?:\/\/[^\s，。！？；、【】「」《》]+$/i.test(text)) return null
  const m = URL_RE.exec(text)
  if (!m) return null
  const url = m[0].replace(/[.,;:!?)\]}]+$/, '')
  // 用户还在输入（只打到 https://）时先不动
  if (!/^https?:\/\/[^/]+\.[^/]/i.test(url)) return null
  return { url, title: findTitle(text, m.index) }
}
