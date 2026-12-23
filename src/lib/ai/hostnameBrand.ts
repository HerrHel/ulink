import { GENERIC_SUBDOMAINS, SECOND_LEVEL_DOMAINS } from './knowledge/domainSets.js'

/**
 * 从 hostname 提取核心品牌主名（如 docs.docker.com -> brand='docker', rootDomain='docker.com'）
 */
export function extractBrandFromHostname(rawHost: string): { brand: string; sub: string; rootDomain: string } {
  const host = rawHost.toLowerCase().trim().replace(/^www\./i, '')
  const parts = host.split('.')
  if (parts.length <= 1) {
    return { brand: host, sub: '', rootDomain: host }
  }

  // IPv4 地址保护（如 192.168.1.1 或 0.0.17.47）：整体作为 host/brand，防止将倒数第二段数字切片为品牌
  const isIpv4 = parts.length === 4 && parts.every(p => /^\d+$/.test(p) && Number(p) <= 255)
  if (isIpv4) {
    return { brand: host, sub: '', rootDomain: host }
  }

  // 检查两段式后缀（如 example.com.cn）
  const lastTwo = parts.slice(-2).join('.')
  let sld = ''
  let subParts: string[] = []
  let rootDomain = ''

  if (SECOND_LEVEL_DOMAINS.has(lastTwo) && parts.length >= 3) {
    sld = parts[parts.length - 3]
    subParts = parts.slice(0, parts.length - 3)
    rootDomain = `${sld}.${lastTwo}`
  } else {
    sld = parts[parts.length - 2]
    subParts = parts.slice(0, parts.length - 2)
    rootDomain = `${sld}.${parts[parts.length - 1]}`
  }

  // 过滤通用子域名
  const meaningfulSub = subParts.find(s => !GENERIC_SUBDOMAINS.has(s) && !/^v\d+$/i.test(s)) || ''
  return { brand: sld, sub: meaningfulSub, rootDomain }
}
