/**
 * urlProvenance.ts — 判断 AI 要访问的网址是不是「已知」的
 *
 * 已知 = 用户在对话里给过，或已在书签里。模型自己拼出来的网址可能把书签内容夹带在子域名、
 * 路径、参数、# 片段或用户名里，读取即外传，因此除「已知网站的首页」外一律要求完整一致。
 */
import { sanitizeUrlForExternalService } from './urlGuard.js'

const STOP = '\\s<>"\'`，。；、！？（）【】「」『』《》'
/** 带协议的网址，或 example.com/path 这种省略写法 */
const URL_RE = new RegExp(`https?://[^${STOP}]+|(?:[a-z0-9-]+\\.)+[a-z]{2,}(?::\\d+)?(?:[/?#][^${STOP}]*)?`, 'gi')

function parse(raw: string): URL | null {
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
    return u.username || u.password ? null : u
  } catch {
    return null
  }
}

/** 协议、www. 与末尾斜杠不影响判断 */
const hostOf = (u: URL) => u.host.replace(/^www\./, '')
const pathOf = (u: URL) => u.pathname.replace(/\/+$/, '')

function extractUrls(text: string): string[] {
  // 紧跟在 @ 后面的是邮箱后缀，不算给过这个网站
  const found = [...text.matchAll(URL_RE)].filter((m) => text[m.index - 1] !== '@').map((m) => m[0])
  return found.flatMap((m) => {
    const url = m.replace(/[.,;:!?)\]}]+$/, '')
    // 「https://a.com/x怎么样」这类中文紧跟网址的写法，再取中文之前的部分
    return [m, url, url.replace(/[\u3000-\u9fff\uff00-\uffef].*$/, '')]
  })
}

/**
 * 用户亲自给过的文字：自己输入的内容与附带卡片的网址。不含 promptContent，那里混有附件全文，
 * 别人写的文件里放一个网址就能绕过确认。
 */
export function userGivenTexts(turns: ReadonlyArray<{ role: string; content: string; attachedCards?: ReadonlyArray<{ url?: string }> }>): string[] {
  return turns.filter((c) => c.role === 'user').flatMap((c) => [c.content, ...(c.attachedCards ?? []).map((a) => a.url ?? '')])
}

export function isKnownUrl(target: string, texts: readonly string[], urls: readonly (string | null | undefined)[]): boolean {
  const goal = parse(target)
  if (!goal) return false
  const host = hostOf(goal)
  const key = pathOf(goal) + goal.search + goal.hash
  const matches = (raw: string): boolean => {
    const u = parse(raw)
    if (!u || hostOf(u) !== host) return false
    // 去掉片段 / 参数只会少带信息；首页同理
    return key === '' || [u.search + u.hash, u.search, ''].some((rest) => key === pathOf(u) + rest)
  }
  // 发给模型的网址会先过滤敏感参数，模型照抄的是过滤后的写法
  const hit = (raw: string) => matches(raw) || matches(sanitizeUrlForExternalService(raw))
  return texts.some((s) => extractUrls(s).some(hit)) || urls.some((u) => !!u && hit(u))
}
