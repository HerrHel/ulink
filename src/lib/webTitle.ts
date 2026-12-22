/**
 * 网页标题清洗（纯函数）。从 ai/smartIntake 拆出：扩展侧边栏桥接（useExtPanel）在首屏就要用，
 * 不该把整套智能采集带进来。
 */

/**
 * 严格剔除一切 Emoji 表情符号（遵循克制温润排版规范，杜绝浮夸视觉噪音）
 */
export function stripEmojis(str: string): string {
  if (!str) return ''
  return str
    .replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{1F900}-\u{1F9FF}\u{1FA70}-\u{1FAFF}]/gu, '')
    .trim()
}

/**
 * 清洗网页标题中的站长 SEO 后缀与堆砌关键词噪音
 */
export function cleanWebTitle(rawTitle: string, targetUrl?: string): string {
  if (!rawTitle) return ''
  let title = stripEmojis(rawTitle.trim())

  // 常见中文/英文站长追加的品牌尾巴与通用域名后缀
  const suffixes = [
    /\s*[-_—|·]\s*(知乎专栏|知乎|稀土掘金|掘金|少数派|哔哩哔哩|bilibili|简书|博客园|腾讯新闻|新浪科技|36氪|网易新闻|微信公众平台|微信公众|百度百科|百度经验|CSDN博客|CSDN|雪球|下厨房|丁香园).*/i,
    /\s*[-_—|·]\s*(GitHub|GitLab|YouTube|Reddit|Medium|Stack Overflow|Twitter|X|V2EX|Notion).*/i,
    /\s*[-_—|·]\s*(www\.[a-z0-9-]+\.[a-z]+|[a-z0-9-]+\.(?:com|cn|net|org|io|cc|co)).*$/i,
    /\s*[-_—|·]\s*(官方网站|官网|首页|Home|Official\s*Site).*$/i,
    /\s*\(.*?哔哩哔哩.*?\)/i,
    /\s*\(.*?知乎.*?\)/i,
  ]

  for (const suf of suffixes) {
    if (suf.test(title)) {
      const stripped = title.replace(suf, '').trim()
      if (stripped.length >= 2) {
        title = stripped
      }
    }
  }

  // 清洗逗号/下划线SEO堆砌关键词（如：“小游戏,4399小游戏,小游戏大全,双人小游戏大全”）
  if (/[,，、_]/.test(title)) {
    const parts = title.split(/[,，、_]/).map(s => s.trim()).filter(Boolean)
    if (parts.length > 1) {
      let brand = ''
      if (targetUrl) {
        try {
          const u = new URL(targetUrl.startsWith('http') ? targetUrl : 'https://' + targetUrl)
          brand = u.hostname.replace(/^www\./, '').split('.')[0]
        } catch {
          // 忽略非法 URL 格式
        }
      }
      if (brand && brand.length >= 2) {
        const brandMatch = parts.find(p => p.toLowerCase().includes(brand.toLowerCase()))
        if (brandMatch && brandMatch.length <= 20) {
          title = brandMatch
        }
      }
    }
  }

  // 清洗首尾引号与多余空白
  title = title.replace(/^["'“‘]+|["'”’]+$/g, '').trim()
  return title
}
