/**
 * knowledge/similarSites.ts — 竞品图谱（供 similarWebsites）：域名 → 外部同类站点、分类兜底推荐池
 * 纯数据模块，零业务逻辑（自 knowledge.ts 拆出，按消费方分文件：各入口只打包自己用到的表）。
 */
import type { ExternalSimilarItem } from './types.js'

/** 精选高质量外部同类站点知识图谱 */
export const DOMAIN_SIMILAR_MAP: Record<string, ExternalSimilarItem[]> = {
  // ── AI 交互与工具 ──
  'chatgpt.com': [
    { title: 'Claude', domain: 'claude.ai', url: 'https://claude.ai', descriptionZh: 'Anthropic 出品，逻辑推理与长文代码极佳的 AI 对话助手', descriptionEn: 'AI assistant from Anthropic, excellent at logic reasoning, long-form writing and code', tags: ['AI', '对话'] },
    { title: 'DeepSeek', domain: 'deepseek.com', url: 'https://chat.deepseek.com', descriptionZh: '高性价比开源推理模型，代码与数学能力顶尖', descriptionEn: 'Cost-effective open-source reasoning model, top-tier at code and math', tags: ['AI', '推理'] },
    { title: 'Perplexity', domain: 'perplexity.ai', url: 'https://www.perplexity.ai', descriptionZh: '融合实时全网检索与引文验证的 AI 搜索引擎', descriptionEn: 'AI search engine combining real-time web retrieval with citation verification', tags: ['AI', '搜索'] },
    { title: 'Google Gemini', domain: 'gemini.google.com', url: 'https://gemini.google.com', descriptionZh: 'Google 原生多模态大模型，长上下文理解优秀', descriptionEn: 'Google\u2019s native multimodal LLM with excellent long-context understanding', tags: ['AI', '多模态'] },
  ],
  'claude.ai': [
    { title: 'ChatGPT', domain: 'chatgpt.com', url: 'https://chatgpt.com', descriptionZh: 'OpenAI 旗舰 AI 模型，生态与通用能力标杆', descriptionEn: 'OpenAI\u2019s flagship AI model, the benchmark for ecosystem and general capability', tags: ['AI', '对话'] },
    { title: 'DeepSeek', domain: 'deepseek.com', url: 'https://chat.deepseek.com', descriptionZh: '高性价比开源推理模型，逻辑推理极为扎实', descriptionEn: 'Cost-effective open-source reasoning model with rock-solid logic', tags: ['AI', '代码'] },
    { title: 'Kimi', domain: 'kimi.moonshot.cn', url: 'https://kimi.moonshot.cn', descriptionZh: '月之暗面长文本 AI 助手，超长文档精读分析', descriptionEn: 'Moonshot\u2019s long-text AI assistant for close reading of very long documents', tags: ['AI', '长文档'] },
  ],
  'deepseek.com': [
    { title: 'Claude', domain: 'claude.ai', url: 'https://claude.ai', descriptionZh: 'Anthropic 出品的高智商代码与推理 AI', descriptionEn: 'High-IQ coding and reasoning AI from Anthropic', tags: ['AI', '逻辑'] },
    { title: 'ChatGPT', domain: 'chatgpt.com', url: 'https://chatgpt.com', descriptionZh: 'OpenAI 广泛使用的通用智能对话平台', descriptionEn: 'Widely used general-purpose conversational AI platform by OpenAI', tags: ['AI', '通用'] },
    { title: '豆包', domain: 'doubao.com', url: 'https://www.doubao.com', descriptionZh: '字节跳动推出的轻量敏捷中文 AI 伴侣', descriptionEn: 'Lightweight agile Chinese AI companion by ByteDance', tags: ['AI', '实用'] },
  ],
  'midjourney.com': [
    { title: 'Stable Diffusion Web', domain: 'stability.ai', url: 'https://stability.ai', descriptionZh: '开源图像生成与扩散模型领域的基石', descriptionEn: 'Cornerstone of open-source image generation and diffusion models', tags: ['AI绘图', '开源'] },
    { title: 'Leonardo.Ai', domain: 'leonardo.ai', url: 'https://leonardo.ai', descriptionZh: '面向游戏与创意设计的专业级 AI 图像生成工具', descriptionEn: 'Professional AI image generation for games and creative design', tags: ['AI绘图', '设计'] },
    { title: 'Civitai', domain: 'civitai.com', url: 'https://civitai.com', descriptionZh: '开源 AI 绘画模型与 LoRA 社区平台', descriptionEn: 'Open-source AI art models and LoRA community platform', tags: ['模型社区', '开源'] },
  ],

  // ── 代码与开发 ──
  'github.com': [
    { title: 'GitLab', domain: 'gitlab.com', url: 'https://gitlab.com', descriptionZh: '集成完整 CI/CD 与 DevSecOps 的代码协作平台', descriptionEn: 'Code collaboration platform with full CI/CD and DevSecOps built in', tags: ['代码托管', 'CI/CD'] },
    { title: 'Gitee', domain: 'gitee.com', url: 'https://gitee.com', descriptionZh: '国内访问流畅的代码托管与研发协作平台', descriptionEn: 'Code hosting and dev collaboration platform with smooth access in China', tags: ['开源社区', '协作'] },
    { title: 'Codeberg', domain: 'codeberg.org', url: 'https://codeberg.org', descriptionZh: '非营利、注重隐私与开源伦理的 Git 代码托管平台', descriptionEn: 'Non-profit Git hosting focused on privacy and open-source ethics', tags: ['独立开源', '隐私'] },
  ],
  'stackoverflow.com': [
    { title: 'Dev.to', domain: 'dev.to', url: 'https://dev.to', descriptionZh: '活跃的全球开发者交流与经验分享社区', descriptionEn: 'Active global community for developer discussion and experience sharing', tags: ['开发者社区', '博客'] },
    { title: 'Hashnode', domain: 'hashnode.com', url: 'https://hashnode.com', descriptionZh: '现代开发者博客与技术创作发布网络', descriptionEn: 'Modern developer blogging and tech-writing publishing network', tags: ['技术写作', '社区'] },
    { title: '掘金', domain: 'juejin.cn', url: 'https://juejin.cn', descriptionZh: '国内高品质前端与技术开发者内容分享平台', descriptionEn: 'High-quality Chinese content-sharing platform for frontend and tech developers', tags: ['前端', '开发者'] },
  ],
  'codepen.io': [
    { title: 'CodeSandbox', domain: 'codesandbox.io', url: 'https://codesandbox.io', descriptionZh: '云端快速全栈前端应用沙箱与原型开发环境', descriptionEn: 'Cloud sandbox for rapid full-stack frontend apps and prototyping', tags: ['在线IDE', '前端'] },
    { title: 'StackBlitz', domain: 'stackblitz.com', url: 'https://stackblitz.com', descriptionZh: '在浏览器 WebContainer 中秒级运行 Node.js 的云端 IDE', descriptionEn: 'Cloud IDE running Node.js in seconds via in-browser WebContainer', tags: ['WebContainer', 'IDE'] },
    { title: 'JSFiddle', domain: 'jsfiddle.net', url: 'https://jsfiddle.net', descriptionZh: '经典的轻量 HTML/CSS/JS 代码片段在线调试工具', descriptionEn: 'Classic lightweight online playground for HTML/CSS/JS snippets', tags: ['代码调试', '片段'] },
  ],
  'vercel.com': [
    { title: 'Cloudflare Pages', domain: 'pages.cloudflare.com', url: 'https://pages.cloudflare.com', descriptionZh: '依托全球边缘网络的极速静态网页与函数托管', descriptionEn: 'Blazing-fast static pages and functions hosting on a global edge network', tags: ['边缘计算', '免备案'] },
    { title: 'Netlify', domain: 'netlify.com', url: 'https://www.netlify.com', descriptionZh: '成熟的 Jamstack 现代前端部署与工作流平台', descriptionEn: 'Mature Jamstack platform for modern frontend deployment and workflows', tags: ['自动化构建', '部署'] },
    { title: 'Railway', domain: 'railway.app', url: 'https://railway.app', descriptionZh: '开箱即用的全栈容器与数据库部署平台', descriptionEn: 'Out-of-the-box full-stack container and database deployment platform', tags: ['容器', '后端托管'] },
  ],

  // ── 设计与视觉 ──
  'figma.com': [
    { title: 'Penpot', domain: 'penpot.app', url: 'https://penpot.app', descriptionZh: '基于 Web 与 SVG 标准的开源协作 UI/UX 设计工具', descriptionEn: 'Open-source collaborative UI/UX design tool built on web and SVG standards', tags: ['开源设计', '协作'] },
    { title: 'Framer', domain: 'framer.com', url: 'https://www.framer.com', descriptionZh: '将设计直通高保真交互与自适应网站构建的工具', descriptionEn: 'Takes designs straight to high-fidelity interactions and responsive sites', tags: ['交互设计', '建站'] },
    { title: 'MasterGo', domain: 'mastergo.com', url: 'https://mastergo.com', descriptionZh: '国产协同 UI 设计与团队设计系统交付平台', descriptionEn: 'Chinese collaborative UI design and team design-system delivery platform', tags: ['协作设计', '国内优化'] },
  ],
  'dribbble.com': [
    { title: 'Behance', domain: 'behance.net', url: 'https://www.behance.net', descriptionZh: 'Adobe 旗下全球顶尖创作者展示与作品集社区', descriptionEn: 'Adobe\u2019s global showcase and portfolio community for top creators', tags: ['设计社区', '作品集'] },
    { title: 'Mobbin', domain: 'mobbin.com', url: 'https://mobbin.com', descriptionZh: '收录全球顶尖移动端与网页 UI/UX 截图灵感库', descriptionEn: 'Inspiration library of top mobile and web UI/UX screenshots worldwide', tags: ['UI参考', '灵感'] },
    { title: 'Awwwards', domain: 'awwwards.com', url: 'https://www.awwwards.com', descriptionZh: '表彰全球最具创意、前沿 Web 设计与交互作品', descriptionEn: 'Celebrating the world\u2019s most creative, cutting-edge web design and interaction', tags: ['网页设计', '创意'] },
  ],
  'coolors.co': [
    { title: 'Color Hunt', domain: 'colorhunt.co', url: 'https://colorhunt.co', descriptionZh: '精选千款高质量设计师配色方案灵感库', descriptionEn: 'Curated library of thousands of high-quality designer color palettes', tags: ['配色', '灵感'] },
    { title: 'Realtime Colors', domain: 'realtimecolors.com', url: 'https://realtimecolors.com', descriptionZh: '在真实网页组件中实时预览配色与对比度', descriptionEn: 'Preview color palettes and contrast on real web components in real time', tags: ['实时配色', '无障碍'] },
    { title: 'Adobe Color', domain: 'color.adobe.com', url: 'https://color.adobe.com', descriptionZh: '专业色轮与基于色彩理论的调色板提取工具', descriptionEn: 'Professional color wheel and palette extraction based on color theory', tags: ['色轮', '调色板'] },
  ],

  // ── 笔记、知识与白板 ──
  'notion.so': [
    { title: 'Obsidian', domain: 'obsidian.md', url: 'https://obsidian.md', descriptionZh: '基于本地 Markdown 与双向链接的个人知识库', descriptionEn: 'Personal knowledge base on local Markdown with bi-directional links', tags: ['卡片笔记', '本地优先'] },
    { title: 'Craft', domain: 'craft.do', url: 'https://www.craft.do', descriptionZh: '排版精美、原生体验极佳的文档与结构化笔记', descriptionEn: 'Beautifully typeset documents and structured notes with native feel', tags: ['原生质感', '文档'] },
    { title: 'Anytype', domain: 'anytype.io', url: 'https://anytype.io', descriptionZh: '本地优先、端到端加密的下一代去中心化知识库', descriptionEn: 'Local-first, end-to-end encrypted next-gen decentralized knowledge base', tags: ['去中心化', '加密'] },
  ],
  'excalidraw.com': [
    { title: 'tldraw', domain: 'tldraw.com', url: 'https://www.tldraw.com', descriptionZh: '极简流畅、可自由嵌入扩展的在线虚拟白板', descriptionEn: 'Minimal, smooth online whiteboard you can embed and extend freely', tags: ['开源白板', '草图'] },
    { title: 'Eraser.io', domain: 'eraser.io', url: 'https://www.eraser.io', descriptionZh: '专为工程团队打造的文档与架构图绘制工作台', descriptionEn: 'Documentation and architecture-diagram workspace built for engineering teams', tags: ['架构图', '开发者'] },
    { title: 'Diagrams.net', domain: 'app.diagrams.net', url: 'https://app.diagrams.net', descriptionZh: '功能全面且完全免费的开源流程图与 UML 绘制工具', descriptionEn: 'Full-featured, completely free open-source flowchart and UML tool', tags: ['流程图', '开源'] },
  ],

  // ── 图标与字体 ──
  'iconify.design': [
    { title: 'Lucide Icons', domain: 'lucide.dev', url: 'https://lucide.dev', descriptionZh: '优雅、轻量且活跃维护的现代化通用图标库', descriptionEn: 'Elegant, lightweight, actively maintained modern universal icon set', tags: ['图标库', '开源'] },
    { title: 'Tabler Icons', domain: 'tabler.io', url: 'https://tabler.io/icons', descriptionZh: '超过 5000+ 高度一致像素级完美的矢量图标', descriptionEn: '5000+ highly consistent, pixel-perfect vector icons', tags: ['矢量图标', '自由定制'] },
    { title: 'Simple Icons', domain: 'simpleicons.org', url: 'https://simpleicons.org', descriptionZh: '各大流行品牌与流行开源项目的矢量 Logo 库', descriptionEn: 'Vector logo library for popular brands and open-source projects', tags: ['品牌Logo', 'SVG'] },
  ],
}

/** 针对分类通用的备选推荐池（当具体域名未直接命中时兜底） */
export const CATEGORY_FALLBACK_SIMILAR: Record<string, ExternalSimilarItem[]> = {
  '开发': [
    { title: 'GitHub', domain: 'github.com', url: 'https://github.com', descriptionZh: '全球最大的开源软件开发与协作托管平台', descriptionEn: 'The world\u2019s largest open-source development and collaboration hosting platform', tags: ['代码', '开发'] },
    { title: 'Stack Overflow', domain: 'stackoverflow.com', url: 'https://stackoverflow.com', descriptionZh: '开发者疑难问答与技术经验互助社区', descriptionEn: 'Q&A and mutual-help community for developer problems and tech experience', tags: ['技术问答', '调试'] },
    { title: 'Can I Use', domain: 'caniuse.com', url: 'https://caniuse.com', descriptionZh: 'Web 前端特性与浏览器兼容性权威查询表', descriptionEn: 'Authoritative reference for web frontend features and browser compatibility', tags: ['浏览器兼容', '标准'] },
  ],
  'AI': [
    { title: 'Claude', domain: 'claude.ai', url: 'https://claude.ai', descriptionZh: '擅长复杂推理、代码生成与长文逻辑的 AI 助手', descriptionEn: 'AI assistant excelling at complex reasoning, code generation and long-form logic', tags: ['AI', '推理'] },
    { title: 'DeepSeek', domain: 'deepseek.com', url: 'https://chat.deepseek.com', descriptionZh: '开源高智力密度推理大模型', descriptionEn: 'Open-source reasoning LLM with high intelligence density', tags: ['AI', '开源'] },
    { title: 'Hugging Face', domain: 'huggingface.co', url: 'https://huggingface.co', descriptionZh: '开源 AI 模型、数据集与演示空间汇聚社区', descriptionEn: 'Hub community for open-source AI models, datasets and demo spaces', tags: ['模型社区', 'AI'] },
  ],
  '设计': [
    { title: 'Figma', domain: 'figma.com', url: 'https://figma.com', descriptionZh: '业界标杆级的在线协同界面设计与原型工具', descriptionEn: 'Industry-benchmark online collaborative UI design and prototyping tool', tags: ['UI/UX', '设计'] },
    { title: 'Dribbble', domain: 'dribbble.com', url: 'https://dribbble.com', descriptionZh: '全球知名设计师展示创意与灵感的视觉平台', descriptionEn: 'World-renowned visual platform for designers to showcase ideas and inspiration', tags: ['灵感', '设计'] },
    { title: 'Mobbin', domain: 'mobbin.com', url: 'https://mobbin.com', descriptionZh: '前沿 App 与 Web 页面交互设计截图参考', descriptionEn: 'Screenshot references for cutting-edge app and web interaction design', tags: ['UI设计', '参考'] },
  ],
  '工具': [
    { title: 'Notion', domain: 'notion.so', url: 'https://notion.so', descriptionZh: '一体化工作空间：笔记、知识库、任务管理', descriptionEn: 'All-in-one workspace: notes, knowledge base and task management', tags: ['生产力', '笔记'] },
    { title: 'tldraw', domain: 'tldraw.com', url: 'https://www.tldraw.com', descriptionZh: '轻快直观的无限画布白板工具', descriptionEn: 'Light, intuitive infinite-canvas whiteboard tool', tags: ['白板', '草图'] },
    { title: 'CyberChef', domain: 'gchq.github.io', url: 'https://gchq.github.io/CyberChef', descriptionZh: '网络瑞士军刀：编解码、加密与数据提取工具箱', descriptionEn: 'Cyber Swiss army knife: encoding, encryption and data extraction toolbox', tags: ['实用工具', '安全'] },
  ],
}
