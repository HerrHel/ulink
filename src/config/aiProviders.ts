/**
 * AI 服务商清单 —— 支撑《隐私政策》§3.3 的接收方告知义务
 *
 * 为什么法律文档里写「境内第三方大模型服务商」而这里写真实名称：
 * 《个人信息保护法》第二十三条要求告知**接收方的名称和联系方式**。
 * 法律文档用概括表述以保留更换模型的弹性，但**产品内必须显示当前实际使用的服务商**，
 * 否则该条告知没有对应入口，等于没有履行。
 *
 * 两者不矛盾：法律文档说明「名单见产品内」，本文件就是那个名单的来源。
 * 更换模型服务商时，**只需改这里**（并同步更新隐私政策 §3.3 与本文件的时间戳）。
 */

export interface AiProviderInfo {
  /** 稳定标识，供埋点与多服务商切换时使用 */
  id: string
  /** 服务商法定名称（对外披露用） */
  name: string
  /** 具体模型/产品名称 */
  product: string
  /** 官方站点 */
  website: string
  /** 服务商联系方式（PIPL 23 条要求的接收方联系方式） */
  contact: string
  /** 备案与数据处理说明 */
  filing: string
}

/**
 * 当前实际使用的 AI 服务商。
 * ⚠️ 本列表会展示给用户，构成《隐私政策》§3.3 的告知内容，请勿填入未实际使用的服务商。
 */
export const AI_PROVIDERS: readonly AiProviderInfo[] = [
  {
    id: 'mimo',
    name: '小米 MiMo',
    product: 'MiMo 大模型（mimo-v2.6-flash）',
    website: 'https://xiaomimimo.com',
    contact: 'herr@ulink.ren（与链接口人，可转达服务商）',
    filing: '境内服务商，已依法完成生成式人工智能服务备案',
  },
  {
    id: 'jina-reader',
    name: 'Jina Reader（r.jina.ai）',
    product: '网页正文读取服务',
    website: 'https://jina.ai',
    contact: 'herr@ulink.ren（与链接口人，可转达服务商）',
    filing: '境外公开网页读取服务；当网页标题/描述抓取失败或平台接口降级时，将待读取网页公开 URL 提交该服务以读取正文（解析视频链接时经与链部署在 Cloudflare 境外节点的中转转发）',
  },
  {
    id: 'favicon-xinac',
    name: 'api.xinac.net（站点图标服务）',
    product: '网站图标（favicon）获取服务',
    website: 'https://api.xinac.net',
    contact: 'herr@ulink.ren（与链接口人，可转达服务商）',
    filing: '第三方公开图标服务；按待添加书签的域名请求站点图标，仅处理书签公开域名',
  },
]

/** 清单最后更新时间——展示在设置页，便于用户判断信息是否新鲜 */
export const AI_PROVIDERS_UPDATED_AT = '2026-12-27'

/**
 * 隐私政策与用户协议中引用的《隐私政策》地址（产品内可直接访问）
 *
 * 指向**渲染后的 HTML 页面**（`legalDocsPlugin` 在构建期由 docs/legal/*.md 生成）。
 * 显式带 `.html` 后缀：不依赖静态托管的 pretty URL 规则，任何环境都能打开。
 */
export const LEGAL_DOC_LINKS = [
  { key: 'terms', path: '/legal/terms-of-service.html', labelKey: 'settings.legalTerms' },
  { key: 'privacy', path: '/legal/privacy-policy.html', labelKey: 'settings.legalPrivacy' },
  { key: 'sharing', path: '/legal/third-party-sharing.html', labelKey: 'settings.legalSharing' },
  { key: 'refund', path: '/legal/refund-policy.html', labelKey: 'settings.legalRefund' },
] as const
