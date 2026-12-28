import { isCompleteUrlCandidate } from '../../utils.js'
import { fetchPageContent } from './pageReader.js'
import { CURATED_SITES } from './knowledge/curatedSites.js'
import { DOMAIN_SIMILAR_MAP } from './knowledge/similarSites.js'
import { UNTRUSTED_DATA_CLOSE, UNTRUSTED_DATA_OPEN, wrapUntrustedData } from './llmPrompt.js'

/** 仅接受独立网址，保留 URL 路径、参数和端口。 */
export function getSingleWebsiteUrl(input: string): URL | null {
  if (!input || /[\s\\<>"`]/.test(input)) return null
  const hasProtocol = /^https?:\/\/[^/]/i.test(input)
  if (!hasProtocol) {
    const host = input.split(/[/?#]/, 1)[0]
    if (!/^[a-z0-9.-]+(?::\d+)?$/i.test(host) || !isCompleteUrlCandidate(host)) return null
  }
  try {
    return new URL(hasProtocol ? input : 'https://' + input)
  } catch {
    return null
  }
}

export async function loadWebsiteOverview(publicUrl: string, isZh: boolean, signal: AbortSignal): Promise<string | null> {
  const page = await fetchPageContent(publicUrl, { signal, timeoutMs: 9000, maxChars: 1900 })
  if (signal.aborted) return null

  const host = new URL(publicUrl).hostname.replace(/^www\.|\.$/g, '')
  const curated = Object.prototype.hasOwnProperty.call(CURATED_SITES, host) ? CURATED_SITES[host] : undefined
  const pageText = page.success ? page.markdown?.trim() : undefined
  if (!pageText && !curated) return null

  const related = Object.prototype.hasOwnProperty.call(DOMAIN_SIMILAR_MAP, host) ? DOMAIN_SIMILAR_MAP[host].slice(0, 3) : []
  const references = [
    curated && (isZh ? curated.notesZh : curated.notesEn),
    ...related.map((item) => item.title + ' (' + item.url + ') — ' + (isZh ? item.descriptionZh : item.descriptionEn)),
  ].filter(Boolean).join('\n')

  const task = isZh
    ? '网页读取已由系统完成，结果在下面；本轮没有任何工具可用，不要尝试再读网页，直接写出回答。先用一句话说明这个网站的用途，再介绍核心功能、特色、适用人群、收费情况和使用限制。以公开网页为依据，说明哪些信息无法确认，特别是价格、免费额度、注册或地区限制。若网页未能读取，明确说明，站点资料仅可用于一般用途介绍。最后自然推荐少量有依据的相关网站，逐一说明推荐理由和与原站的差异，并用推荐卡片。只使用有依据的官网地址，勿猜测功能、价格、限制或网址。'
    : 'Reading the page has already been done for you; the result is below. No tools are available this turn: do not try to read it again, answer directly. Start with what this site is for, then cover core features, distinguishing traits, who it is for, pricing, and usage limits. Use the public page as evidence. Say what you could not verify, especially prices, free-tier quotas, sign-up or regional limits. If the page could not be read, say so and use the catalog only for the site’s general purpose. End with a few supported related sites if available, adding a card, reason and difference for each. Use supported official URLs and never guess details or links.'

  const source = (text: string) => text.split(UNTRUSTED_DATA_OPEN).join('').split(UNTRUSTED_DATA_CLOSE).join('')
  return [
    task,
    wrapUntrustedData('target_url', source(publicUrl), 500),
    pageText
      ? wrapUntrustedData('public_webpage_excerpt', source(pageText), 1900)
      : (isZh ? '未能读取公开页面。' : 'The public page could not be read.'),
    references && wrapUntrustedData('site_catalog', source(references), 650),
  ].filter(Boolean).join('\n\n')
}
