/**
 * knowledge/conceptOntology.ts — 语义概念网络拓扑（供 semanticSearch 与检索 Worker 的 ragIndex）
 * 纯数据模块，零业务逻辑（自 knowledge.ts 拆出，按消费方分文件：各入口只打包自己用到的表）。
 */
import type { ConceptCluster } from './types.js'

/**
 * 语义概念网络拓扑
 */
export const CONCEPT_ONTOLOGY: ConceptCluster[] = [
  {
    name: '流程图与架构白板',
    keywords: ['流程图', '架构图', '白板', '思维导图', '拓扑图', '关系图', 'uml', '时序图', '画图', '制图', '草图'],
    relatedTerms: ['flowchart', 'diagram', 'whiteboard', 'mindmap', 'draw', 'sketch', 'graph'],
    domains: ['excalidraw.com', 'tldraw.com', 'processon.com', 'draw.io', 'diagrams.net', 'eraser.io', 'gitmind.cn', 'xmind.app'],
  },
  {
    name: 'AI 图像与创意生成',
    keywords: ['ai生图', 'ai绘图', '文生图', '图生图', '绘画模型', '图像生成', '画画', '插画生成', 'lora'],
    relatedTerms: ['midjourney', 'stable diffusion', 'diffusion', 'civitai', 'dalle', 'flux', 'comfyu', 'leonardo', 'liblib', 'image generation'],
    domains: ['midjourney.com', 'civitai.com', 'stability.ai', 'leonardo.ai', 'liblib.art'],
  },
  {
    name: 'AI 语言模型与对话',
    keywords: ['ai对话', '大模型', '语言模型', '智能助手', '问答机器人', '提示词', 'ai搜索', '长文本分析'],
    relatedTerms: ['chatgpt', 'claude', 'deepseek', 'gemini', 'kimi', 'perplexity', 'doubao', 'openai', 'anthropic', 'ollama', 'llm'],
    domains: ['chatgpt.com', 'claude.ai', 'deepseek.com', 'perplexity.ai', 'gemini.google.com', 'kimi.moonshot.cn', 'doubao.com'],
  },
  {
    name: 'AI 辅助编程',
    keywords: ['ai编程', '编程ai', '代码生成', 'ai补全', 'ai写代码', '写代码', '自动代码', '代码编辑器', '编程助手'],
    relatedTerms: ['cursor', 'copilot', 'v0', 'bolt', 'windsurf', 'cline', 'code generation'],
    domains: ['cursor.com', 'v0.dev', 'github.com/features/copilot', 'bolt.new'],
  },
  {
    name: '前端开发与状态管理',
    keywords: ['前端', '组件库', '状态管理', '界面开发', '打包构建', '单页应用'],
    relatedTerms: ['vue', 'react', 'pinia', 'redux', 'zustand', 'vite', 'tailwind', 'nextjs', 'nuxt', 'svelte', 'typescript', 'css'],
    domains: ['vuejs.org', 'react.dev', 'pinia.vuejs.org', 'tailwindcss.com', 'vite.dev', 'nextjs.org'],
  },
  {
    name: '后端、接口与数据库',
    keywords: ['后端', '接口', '数据库', '微服务', '服务端', 'orm', '缓存', 'api调试'],
    relatedTerms: ['api', 'postman', 'hoppscotch', 'apifox', 'supabase', 'prisma', 'docker', 'postgresql', 'mysql', 'redis', 'node', 'python', 'golang'],
    domains: ['supabase.com', 'postman.com', 'hoppscotch.io', 'apifox.com', 'docker.com'],
  },
  {
    name: 'UI/UX 界面原型设计',
    keywords: ['ui设计', '交互原型', '切图', '设计系统', '设计规范', '高保真原型', '配色', '图标库', '矢量图'],
    relatedTerms: ['figma', 'sketch', 'framer', 'mastergo', 'jsdesign', 'penpot', 'iconify', 'coolors', 'dribbble', 'behance', 'mobbin', 'design'],
    domains: ['figma.com', 'framer.com', 'mastergo.com', 'iconify.design', 'coolors.co', 'dribbble.com', 'behance.net', 'mobbin.com'],
  },
  {
    name: '笔记、文档与知识管理',
    keywords: ['笔记', '知识库', '双链笔记', '个人维基', '写作', '文档', '备忘', '闪念', '卡片盒'],
    relatedTerms: ['notion', 'obsidian', 'logseq', 'wolai', '语雀', '飞书', 'flomo', 'craft', 'flowus', 'markdown', 'wiki', 'notes'],
    domains: ['notion.so', 'obsidian.md', 'feishu.cn', 'yuque.com', 'flomoapp.com', 'craft.do'],
  },
  {
    name: '流媒体与视频娱乐',
    keywords: ['看视频', '看剧', '影视', '视频教程', '弹幕', '录屏', '剪辑', '追剧'],
    relatedTerms: ['bilibili', 'youtube', 'netflix', 'b站', '油管', 'capcut', '剪映', 'video'],
    domains: ['bilibili.com', 'youtube.com', 'netflix.com'],
  },
  {
    name: '音乐、音频与播客',
    keywords: ['听歌', '音乐', '播客', '音效', '背景音', '白噪音', '电台'],
    relatedTerms: ['music', 'podcast', 'audio', 'spotify', '网易云', 'qq音乐', '喜马拉雅', 'sound'],
    domains: ['spotify.com', 'music.163.com', 'y.qq.com', 'xiaoyuzhoufm.com'],
  },
  {
    name: '开发者社区与技术论坛',
    keywords: ['技术论坛', '开发者社区', '极客讨论', '问答', '博客', '技术分享'],
    relatedTerms: ['v2ex', 'zhihu', 'juejin', 'stackoverflow', 'reddit', 'github', '掘金', '知乎', 'community'],
    domains: ['v2ex.com', 'zhihu.com', 'juejin.cn', 'stackoverflow.com', 'reddit.com'],
  },
  {
    name: '部署、运维与云服务',
    keywords: ['部署', '云服务器', '域名解析', '反向代理', '边缘计算', '免备案建站', '自动化流水线'],
    relatedTerms: ['vercel', 'cloudflare', 'netlify', 'railway', 'aliyun', 'aws', 'docker', 'devops', 'hosting'],
    domains: ['vercel.com', 'cloudflare.com', 'netlify.com', 'railway.app'],
  },
  {
    name: '实用工具箱与在线转换',
    keywords: ['工具箱', '格式转换', '计算器', '压缩', '正则', 'base64', 'json格式化', 'pdf工具', '时间戳'],
    relatedTerms: ['tool', 'utility', 'converter', 'regex', 'json', 'pdf', 'calculator'],
    domains: ['tool.lu', 'caniuse.com', 'json.cn', 'transform.tools'],
  },
  {
    name: '动漫与番剧',
    keywords: ['看番', '追番', '番剧', '新番', '动漫', '动画', '漫画', '二次元', '字幕组', '国漫', '日本动漫', '在线看番'],
    relatedTerms: ['anime', 'omofun', 'dongman', '樱花动漫', '风车动漫', 'agefans', 'mikanani', 'nyaa', '番組'],
    domains: ['omofun.com', 'omofun.tv', 'omofun.org', 'mikanani.me', 'nyaa.si'],
  },
  {
    name: '影视追剧与观影',
    keywords: ['看电影', '看剧', '追剧', '电视剧', '美剧', '韩剧', '日剧', '纪录片', '影院', '在线观影', '高清电影', '免费看电影'],
    relatedTerms: ['movie', 'tvshow', 'drama', '人人影视', '低端影视', 'libvio', '在线影院', '影视'],
    domains: ['netflix.com', 'iqiyi.com', 'youku.com', 'v.qq.com', 'douban.com'],
  },
  {
    name: '资源下载与网盘搜索',
    keywords: ['找资源', '资源搜索', '下载资源', '磁力', '磁力链接', 'ed2k', '网盘', '网盘搜索', '软件下载', '免费资源', '破解', '绿色软件'],
    relatedTerms: ['download', 'torrent', 'magnet', '百度网盘', '夸克网盘', '阿里云盘', '资源站', 'downloadly'],
    domains: ['alipan.com', 'pan.baidu.com', 'pan.quark.cn', '115.com'],
  },
  {
    name: '格式转换与文件处理',
    keywords: ['转格式', '格式转换', '压缩文件', '文件压缩', 'pdf转换', '图片压缩', '视频转换', '音频转换', '去水印', '在线转换', '转pdf'],
    relatedTerms: ['convert', 'converter', 'compress', 'zip', '格式工厂', 'ilovepdf', 'tinypng', 'cloudconvert', 'convertio', 'smallpdf'],
    domains: ['ilovepdf.com', 'cloudconvert.com', 'convertio.co', 'tinypng.com', 'smallpdf.com'],
  },
  {
    name: '设计素材与灵感库',
    keywords: ['素材', '设计素材', '免费素材', '图片素材', '视频素材', '音效素材', '灵感', '配色灵感', '免版权'],
    relatedTerms: ['unsplash', 'pexels', 'pixabay', 'iconfont', '花瓣', '站酷', 'zcool', 'freepik', 'storyset', 'stock'],
    domains: ['unsplash.com', 'pexels.com', 'pixabay.com', 'iconfont.cn', 'zcool.com.cn', 'huaban.com', 'freepik.com'],
  },
  {
    name: '微前端与大前端架构',
    keywords: ['微前端', '应用架构', '单体拆分', '模块联邦', '子应用', '沙箱隔离', 'monorepo', '代码仓库管理'],
    relatedTerms: ['qiankun', 'wujie', 'single-spa', 'micro-app', 'module federation', 'turborepo', 'pnpm', 'nx', 'lerna'],
    domains: ['qiankun.umijs.org', 'wujie-micro.github.io', 'turbo.build', 'pnpm.io'],
  },
  {
    name: '安全渗透与逆向调试',
    keywords: ['安全', '抓包', '接口抓包', '网络调试', '渗透测试', '漏洞排查', '逆向分析', '加密解密'],
    relatedTerms: ['wireshark', 'fiddler', 'charles', 'burpsuite', 'mitmproxy', 'whistle', 'security', 'crypto'],
    domains: ['wireshark.org', 'portswigger.net', 'mitmproxy.org', 'wproxy.org'],
  },
  {
    name: '桌面效率与启动利器',
    keywords: ['效率工具', '启动器', '全局搜索', '剪贴板增强', '快捷键', '自动化脚本', '桌面利器'],
    relatedTerms: ['raycast', 'alfred', 'utools', 'wox', 'keyboard maestro', 'shortcuts', 'productivity'],
    domains: ['raycast.com', 'alfredapp.com', 'u.tools'],
  },
  {
    name: '金融理财与股票证券',
    keywords: ['股票', '炒股', '理财', '基金', '证券', '行情', '大盘', 'k线', '财报', '投资', '量化', '外汇', '期货', '美股', '港股', 'a股', '买基金', '看行情'],
    relatedTerms: ['finance', 'stock', 'invest', 'fund', 'trading', '雪球', '东方财富', '同花顺', '富途', '老虎证券', '天天基金', '富途牛牛'],
    domains: ['xueqiu.com', 'eastmoney.com', '10jqka.com.cn', 'futu5.com', 'tradingview.com', 'tiantianfund.com'],
  },
  {
    name: '医疗健康与医药问诊',
    keywords: ['就医', '看病', '医疗', '问诊', '挂号', '药品', '药物说明书', '体检', '健康', '医院', '病历', '养生', '用药', '疾控', '营养', '健康管理'],
    relatedTerms: ['health', 'medical', 'medicine', 'doctor', '丁香园', '丁香医生', '微医', '好大夫', '1药网', 'pubmed'],
    domains: ['dxy.com', 'dxy.cn', 'haodf.com', 'guahao.com', '1yao.com', 'nih.gov'],
  },
  {
    name: '法律法规与政务法条',
    keywords: ['法律', '法条', '裁判文书', '判决书', '起诉', '合同模板', '政务', '公证', '民法典', '刑法', '劳动法', '维权', '律师', '法规检索', '案例检索'],
    relatedTerms: ['law', 'legal', 'justice', 'court', '中国裁判文书网', '北大法宝', '无讼', '威科先行', '国家法律法规数据库'],
    domains: ['court.gov.cn', 'pkulaw.com', 'itslaw.com', 'flk.npc.gov.cn'],
  },
  {
    name: '学术科研与文献论文',
    keywords: ['学术', '论文', '文献', '期刊', '研究', '知网', '开题报告', '科研', '论文检索', '引文', '学位论文', '查重', '学术搜索'],
    relatedTerms: ['academic', 'paper', 'research', 'arxiv', 'cnki', 'google scholar', 'sciencedirect', 'springer', 'researchgate', 'scihub', '万方'],
    domains: ['cnki.net', 'arxiv.org', 'scholar.google.com', 'sciencedirect.com', 'wanfangdata.com.cn', 'researchgate.net'],
  },
  {
    name: '美食烹饪与家常菜谱',
    keywords: ['菜谱', '做饭', '美食', '烘焙', '下厨', '炒菜', '家常菜', '烹饪', '食材', '做菜', '食谱', '下馆子', '怎么做菜'],
    relatedTerms: ['recipe', 'cooking', 'food', '下厨房', '豆果美食', '美食杰', '日食记'],
    domains: ['xiachufang.com', 'douguo.com', 'meishij.net'],
  },
  {
    name: '旅游出行与交通住宿',
    keywords: ['旅游', '出行', '攻略', '订酒店', '订机票', '火车票', '门票', '景点', '出游', '民宿', '签证', '行程规划', '旅行'],
    relatedTerms: ['travel', 'trip', 'hotel', 'flight', '携程', '去哪儿', '飞猪', '马蜂窝', 'booking', 'airbnb', '高德地图', '百度地图'],
    domains: ['ctrip.com', 'qunar.com', 'fliggy.com', 'mafengwo.cn', 'booking.com', 'amap.com'],
  },
  {
    name: '求职招聘与职场发展',
    keywords: ['找工作', '求职', '招聘', '简历', '面试', '面经', '离职', '跳槽', '内推', '猎头', '薪资', '社招', '校招', '职场'],
    relatedTerms: ['job', 'career', 'resume', 'interview', 'boss直聘', '智联招聘', '前程无忧', '拉勾', '猎聘', '脉脉', 'linkedin'],
    domains: ['zhipin.com', 'zhaopin.com', '51job.com', 'lagou.com', 'liepin.com', 'maimai.cn'],
  },
  {
    name: '学习备考与升学考试',
    keywords: ['备考', '考公', '考研', '刷题', '真题', '英语四六级', '雅思', '托福', '教师资格证', '网课', '升学', '公开课', '网考'],
    relatedTerms: ['study', 'exam', 'test', '粉笔', '华图', '中公', '网易公开课', '中国大学mooc', 'coursera'],
    domains: ['fenbi.com', 'huatu.com', 'icourse163.org', 'xuetangx.com'],
  },
  {
    name: '房产租房与家居装修',
    keywords: ['买房', '租房', '二手房', '新房', '装修', '家居', '房产', '户型', '房东', '找室友', '公积金贷款'],
    relatedTerms: ['house', 'rent', 'real estate', '贝壳', '链家', '安居客', '自如', '好好住', '一兜糖'],
    domains: ['ke.com', 'lianjia.com', 'anjuke.com', 'ziroom.com', 'haohaozhu.com'],
  },
  {
    name: '汽车出行与用车养车',
    keywords: ['买车', '汽车', '新能源车', '二手车', '车评', '油价', '违章查询', '保养', '试驾', '懂车', '电车'],
    relatedTerms: ['car', 'auto', 'vehicle', '懂车帝', '汽车之家', '易车', '瓜子二手车'],
    domains: ['dongchedi.com', 'autohome.com.cn', 'yiche.com', 'guazi.com'],
  },
]
