/**
 * knowledge/classifyKeywords.ts — 分类映射（供 ai-classify）：域名 / 标题 / 属性标签触发词 → 分类
 * 纯数据模块，零业务逻辑（自 knowledge.ts 拆出，按消费方分文件：各入口只打包自己用到的表）。
 */

export const DOMAIN_KEYWORDS: Record<string, string[]> = {
  '开发': ['github.com', 'gitlab.com', 'bitbucket.org', 'stackoverflow.com', 'dev.to', 'npmjs.com', 'pypi.org', 'crates.io', 'hub.docker.com', 'vercel.com', 'netlify.com', 'heroku.com', 'railway.app', 'digitalocean.com', 'aws.amazon.com', 'cloud.google.com', 'azure.microsoft.com', 'developer.mozilla.org', 'w3schools.com', 'freecodecamp.org', 'codepen.io', 'jsfiddle.net', 'replit.com', 'codesandbox.io'],
  '设计': ['figma.com', 'dribbble.com', 'behance.net', 'canva.com', 'adobe.com', 'sketch.com', 'invisionapp.com', 'zeplin.io', 'coolors.co', 'colorhunt.co'],
  '娱乐': ['twitter.com', 'x.com', 'facebook.com', 'instagram.com', 'linkedin.com', 'reddit.com', 'discord.com', 'telegram.org', 'web.telegram.org', 'mastodon.social', 'threads.net', 'xiaohongshu.com', 'weibo.com', 'douban.com', 'zhihu.com'],
  '视频': ['youtube.com', 'youtu.be', 'bilibili.com', 'vimeo.com', 'twitch.tv', 'netflix.com', 'disneyplus.com', 'iqiyi.com', 'youku.com'],
  '音乐': ['spotify.com', 'music.apple.com', 'soundcloud.com', 'music.163.com', 'y.qq.com', 'bandcamp.com'],
  '新闻': ['news.ycombinator.com', 'medium.com', 'bbc.com', 'cnn.com', 'reuters.com', 'theverge.com', 'techcrunch.com', 'arstechnica.com', 'wired.com', '36kr.com', 'sspai.com'],
  '购物': ['amazon.com', 'amazon.cn', 'taobao.com', 'jd.com', 'pinduoduo.com', 'ebay.com', 'walmart.com', 'target.com', 'suning.com'],
  '工具': ['notion.so', 'trello.com', 'asana.com', 'slack.com', 'zoom.us', 'docs.google.com', 'airtable.com', 'miro.com', 'excalidraw.com', 'whimsical.com', 'grammarly.com', 'deepl.com', 'translate.google.com', 'ilovepdf.com'],
  '文档': ['docs.', 'wiki.', 'readthedocs.io', 'gitbook.io', 'confluence.', 'atlassian.com'],
  'AI': ['openai.com', 'chat.openai.com', 'chatgpt.com', 'claude.ai', 'anthropic.com', 'doubao.com', 'workbuddy.ai', 'huggingface.co', 'midjourney.com', 'stability.ai', 'bard.google.com', 'gemini.google.com', 'poe.com', 'perplexity.ai', 'deepseek.com'],
  '邮箱': ['mail.qq.com', 'mail.163.com', 'mail.google.com', 'gmail.com', 'outlook.com', 'mail.126.com'],
  '金融': ['xueqiu.com', 'eastmoney.com', '10jqka.com.cn', 'futu5.com', 'tradingview.com', 'tiantianfund.com'],
  '医疗': ['dxy.com', 'dxy.cn', 'haodf.com', 'guahao.com', '1yao.com'],
  '法律': ['court.gov.cn', 'pkulaw.com', 'itslaw.com', 'flk.npc.gov.cn'],
  '学术': ['cnki.net', 'arxiv.org', 'scholar.google.com', 'sciencedirect.com', 'wanfangdata.com.cn'],
  '美食': ['xiachufang.com', 'douguo.com', 'meishij.net'],
  '出行': ['ctrip.com', 'qunar.com', 'fliggy.com', 'mafengwo.cn', 'booking.com'],
  '游戏': ['4399.com', '7k7k.com', 'steampowered.com', 'epicgames.com', 'playstation.com', 'xbox.com', 'nintendo.com', 'taptap.cn', 'taptap.io', 'gamersky.com'],
}

// M9：短英文词（ai/ui/git/api/code 等）用词边界匹配，避免 email/digital/capital 误命中
export const TITLE_KEYWORDS: Record<string, string[]> = {
  '开发': ['github', 'gitlab', 'stackoverflow', '代码', '编程', '开发', 'api', 'sdk', '文档', 'developer', 'code', 'programming', 'frontend', 'backend', 'react', 'vue', 'angular', 'node', 'python', 'java', 'rust', 'golang', 'typescript', 'javascript', 'css', 'html', 'webpack', 'vite', 'docker', 'kubernetes', 'linux', 'git', 'npm', 'yarn', 'pnpm'],
  '设计': ['设计', 'design', 'figma', 'sketch', 'ui', 'ux', '图标', 'icon', 'illustration', '插画', '配色', '字体', 'font'],
  '娱乐': ['微博', '推特', 'twitter', 'facebook', 'instagram', 'linkedin', 'reddit', '社交', '社区', '论坛', 'forum'],
  '视频': ['视频', 'video', 'youtube', 'bilibili', '哔哩哔哩', '电影', 'movie', '剧集', '直播', 'live'],
  '音乐': ['音乐', 'music', '歌单', 'playlist', '播客', 'podcast'],
  '新闻': ['新闻', 'news', '资讯', '头条', '日报', 'daily', '周报', 'weekly'],
  '购物': ['购物', 'shopping', '商城', '商店', 'store', '优惠', '折扣', 'coupon'],
  '工具': ['工具', 'tool', '效率', 'productivity', '笔记', 'note', 'todo', '待办', '日程', 'calendar', '协作', 'collaborate', 'pdf'],
  'AI': ['ai', '人工智能', '机器学习', 'machine learning', '深度学习', 'deep learning', '大模型', 'llm', 'chatgpt', 'gpt', 'claude', 'gemini', '豆包', 'workbuddy', 'deepseek', 'transformer', 'diffusion', 'stable diffusion', 'midjourney'],
  '邮箱': ['邮箱', 'mail', 'email', 'gmail', '163邮', '网易邮', 'qq邮', '收件箱'],
  '学习': ['教程', 'tutorial', '课程', 'course', '学习', 'learn', '入门', '指南', 'guide', 'book', '书', '电子书'],
  '游戏': ['游戏', 'game', 'steam', 'epic', 'playstation', 'xbox', 'nintendo', 'switch'],
  '金融': ['股票', '理财', '基金', '证券', '行情', '大盘', 'k线', '财报', '投资', '金融', '美股', 'a股', '港股'],
  '医疗': ['就医', '医疗', '问诊', '挂号', '药品', '体检', '健康', '医院', '病历', '养生', '用药'],
  '法律': ['法律', '法条', '裁判', '判决', '合同', '政务', '法规', '民法典', '刑法', '劳动法', '律师'],
  '学术': ['学术', '论文', '文献', '期刊', '研究', '知网', '科研', '学位论文', '查重'],
  '美食': ['菜谱', '做饭', '美食', '烘焙', '下厨', '炒菜', '家常菜', '烹饪', '食材', '做菜'],
  '出行': ['旅游', '出行', '攻略', '酒店', '机票', '火车票', '门票', '景点', '出游', '民宿'],
}

export const ATTR_KEYWORDS: Record<string, { domains: string[]; titles: string[] }> = {
  '常用': {
    domains: ['github.com', 'google.com', 'stackoverflow.com', 'youtube.com', 'chat.openai.com', 'chatgpt.com', 'claude.ai', 'baidu.com', 'bing.com'],
    titles: ['常用', '每日', 'daily', '必读', '搜索'],
  },
  '工作': {
    domains: ['slack.com', 'zoom.us', 'notion.so', 'trello.com', 'asana.com', 'jira.', 'confluence.', 'docs.google.com', 'airtable.com', 'feishu.cn', 'dingtalk.com', 'wps.cn'],
    titles: ['工作', 'work', '项目', 'project', '会议', 'meeting', '日报', '周报', '协同', '办公'],
  },
  '学习': {
    domains: ['coursera.org', 'udemy.com', 'edx.org', 'khanacademy.org', 'freecodecamp.org', 'codecademy.com', 'leetcode.com', 'duolingo.com', 'chaoxing.com', 'zhihuishu.com', 'icourse163.org', 'cnki.net', 'xuetangx.com', 'yuketang.cn', 'ketangpai.com', 'tronclass.com.cn'],
    titles: ['学习', 'learn', '教程', 'tutorial', '课程', 'course', '入门', '指南', '大学', '题库', '教学', '文献', '知网', '超星', '课堂派'],
  },
  '临时': {
    domains: ['pastebin.com', 'gist.github.com', 'hastebin.com', 'rentry.co'],
    titles: ['临时', 'temp', '草稿', 'draft', '测试', 'test'],
  },
  'ai': {
    domains: ['openai.com', 'chatgpt.com', 'claude.ai', 'deepseek.com', 'kimi.ai', 'doubao.com', 'yiyan.baidu.com', 'tongyi.aliyun.com', 'midjourney.com', 'fastgpt.in', 'coze.cn', 'coze.com', 'huggingface.co', 'cursor.com', 'v0.dev'],
    titles: ['ai', 'gpt', 'llm', '大模型', '智能体', '人工智能', '语言模型', '对话助手', '深度学习', '智能助手'],
  },
  'Ai': {
    domains: ['openai.com', 'chatgpt.com', 'claude.ai', 'deepseek.com', 'kimi.ai', 'doubao.com', 'yiyan.baidu.com', 'tongyi.aliyun.com', 'midjourney.com', 'fastgpt.in', 'coze.cn', 'coze.com', 'huggingface.co', 'cursor.com', 'v0.dev'],
    titles: ['ai', 'gpt', 'llm', '大模型', '智能体', '人工智能', '语言模型', '对话助手', '深度学习', '智能助手'],
  },
  '需要登录': {
    domains: ['mail.', 'email.', 'login.', 'auth.', 'passport.', 'admin.', 'dashboard.', 'console.'],
    titles: ['登录', '通行证', '控制台', '管理后台', '工作台', '个人中心', '邮箱', 'signin', 'login', 'dashboard'],
  },
  '开发': {
    domains: ['github.com', 'gitlab.com', 'gitee.com', 'stackoverflow.com', 'npmjs.com', 'pypi.org', 'docker.com', 'v2ex.com', 'segmentfault.com', 'developer.mozilla.org', 'w3schools.com', 'juejin.cn', 'csdn.net'],
    titles: ['开发', '开源', '代码', '编程', '前端', '后端', 'api', 'sdk', '框架', '架构', '算法', 'dev', 'git', '技术'],
  },
  '开源': {
    domains: ['github.com', 'gitlab.com', 'gitee.com', 'apache.org', 'gnu.org'],
    titles: ['开源', 'open source', 'repository', '仓库'],
  },
  '文档': {
    domains: ['docs.', 'doc.', 'wiki.', 'developer.'],
    titles: ['文档', '手册', '指南', '规范', 'wiki', 'documentation', 'guide', 'manual', 'handbook'],
  },
  '工具': {
    domains: ['excalidraw.com', 'draw.io', 'caniuse.com', 'tinypng.com', 'json.cn', 'speedtest.net'],
    titles: ['工具', '在线工具', '转换器', '生成器', '计算器', 'tool', 'utility'],
  },
  '设计': {
    domains: ['figma.com', 'dribbble.com', 'behance.net', 'sketch.com', 'canva.com', 'unsplash.com', 'iconfont.cn'],
    titles: ['设计', '素材', '图标', '插画', '灵感', '字体', '配色', 'ui', 'ux', 'design'],
  },
  '视频': {
    domains: ['bilibili.com', 'youtube.com', 'douyin.com', 'kuaishou.com', 'tiktok.com', 'netflix.com'],
    titles: ['视频', '动漫', '电影', '追剧', '影视', '直播', 'video'],
  },
  '阅读': {
    domains: ['sspai.com', 'zhihu.com', 'medium.com', 'v2ex.com', 'juejin.cn'],
    titles: ['阅读', '资讯', '博客', '专栏', '周刊', '文章', '新闻', 'blog', 'news'],
  },
  '游戏': {
    domains: ['4399.com', '7k7k.com', 'steampowered.com', 'epicgames.com', 'taptap.cn', 'taptap.io', 'gamersky.com'],
    titles: ['游戏', 'game', 'steam', '小游戏', '双人游戏', '单机', '手游', '电竞'],
  },
  '娱乐': {
    domains: ['4399.com', '7k7k.com', 'bilibili.com', 'youtube.com', 'douyin.com', 'weibo.com', 'douban.com'],
    titles: ['娱乐', '休闲', '小游戏', '追剧', '搞笑', '摸鱼'],
  },
}
