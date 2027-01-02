import { extractBrandFromHostname } from './hostnameBrand.js'
import { CURATED_SITES } from './knowledge/curatedSites.js'

/**
 * 域名本身能否看出是技术站点。
 * /guide、/docs 这类路径谁都会用（博物馆参观指南、办事指南），只有技术站点才能据此说它是开发文档。
 */
export function isTechHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^www\./, '')
  const { brand, rootDomain } = extractBrandFromHostname(host)
  const category = (CURATED_SITES[host] || CURATED_SITES[rootDomain])?.categoryKeyword
  return category === '开发' || category === 'AI' ||
    /^(docs?|developers?|dev|api)\./.test(host) ||
    /\.(dev|io|sh|rs|js\.org)$/.test(host) ||
    /(js|dev|api|sdk|cli|sql)$/.test(brand)
}
