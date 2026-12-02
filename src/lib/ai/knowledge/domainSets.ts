/**
 * knowledge/domainSets.ts — 域名解析辅助集合（供 smartPrefill / registrableDomain）
 * 纯数据模块，零业务逻辑（自 knowledge.ts 拆出，按消费方分文件：各入口只打包自己用到的表）。
 */

/**
 * 常见无业务含义的子域名前缀
 */
export const GENERIC_SUBDOMAINS = new Set([
  'www', 'docs', 'doc', 'api', 'apis', 'blog', 'blogs', 'developer', 'developers', 'dev',
  'help', 'support', 'app', 'web', 'm', 'wap', 'portal', 'admin', 'dashboard', 'status',
  'mail', 'news', 'community', 'forum', 'bbs', 'wiki', 'learn', 'static', 'assets', 'cdn'
])

/**
 * 常见两段式国别后缀
 */
export const SECOND_LEVEL_DOMAINS = new Set([
  'com.cn', 'org.cn', 'net.cn', 'gov.cn', 'edu.cn',
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk',
  'co.jp', 'ne.jp', 'ac.jp', 'go.jp',
  'co.kr', 'ne.kr', 're.kr',
  'com.tw', 'org.tw', 'idv.tw',
  'com.hk', 'org.hk', 'edu.hk',
  'com.au', 'net.au', 'org.au'
])

/**
 * 共享托管后缀：其下每个子域名属于不同用户/项目（a.github.io 与 b.github.io 互不相干）。
 * 计算根域名时当作后缀处理（见 lib/registrableDomain.ts），杜绝自动归拢把不同人的站点收到一起。
 */
export const SHARED_HOSTING_SUFFIXES = new Set([
  'github.io', 'gitee.io', 'gitlab.io', 'githubusercontent.com', 'readthedocs.io',
  'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'web.app', 'firebaseapp.com',
  'herokuapp.com', 'onrender.com', 'fly.dev', 'deno.dev', 'surge.sh', 'glitch.me', 'replit.app', 'repl.co',
  'azurewebsites.net', 'cloudfront.net', 's3.amazonaws.com', 'appspot.com', 'tcloudbaseapp.com',
  'blogspot.com', 'wordpress.com', 'tumblr.com', 'substack.com', 'medium.com', 'notion.site',
  'myshopify.com', 'wixsite.com', 'weebly.com', 'gitbook.io', 'hf.space', 'streamlit.app', 'lofter.com'
])
