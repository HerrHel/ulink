/**
 * knowledge/categorySynonyms.ts — 分类概念同义词（供 smartPrefill / smartIntake / ai-classify / universalUrlInference）
 * 纯数据模块，零业务逻辑（自 knowledge.ts 拆出，按消费方分文件：各入口只打包自己用到的表）。
 */

/**
 * 分类概念映射（将站点意图连接到用户已有的多样化分类名称）
 */
export const CATEGORY_SYNONYMS: Record<string, string[]> = {
  'AI': ['ai', '人工智能', '大模型', '智能', '模型', '算法', 'gpt', 'chatgpt'],
  '开发': ['开发', '技术', '代码', '编程', '工程', '前端', '后端', 'dev', 'code', 'develop'],
  '设计': ['设计', '美工', 'ui', 'ux', '原型', '灵感', '视觉', 'design'],
  '工具': ['工具', '效率', '实用', '白板', '生产力', 'tool', 'tools', 'utility'],
  '社区': ['社区', '讨论', '社交', '极客', '论坛', '问答', 'community', 'forum'],
  '资讯': ['资讯', '阅读', '文章', '博客', '新闻', '信息', 'news', 'read'],
  '娱乐': ['娱乐', '影音', '视频', '音乐', '生活', '休闲', 'media', 'video', 'music'],
  '生活': ['生活', '日常', '备忘', '购物', 'life'],
  '金融': ['金融', '理财', '股票', '证券', '基金', '投资', 'finance', 'stock', 'invest'],
  '医疗': ['医疗', '健康', '药品', '就医', '医药', '养生', 'health', 'medical'],
  '法律': ['法律', '法条', '法务', '政务', '法规', '合规', 'law', 'legal'],
  '学术': ['学术', '科研', '论文', '文献', '期刊', 'academic', 'paper', 'research'],
  '美食': ['美食', '菜谱', '烹饪', '做饭', '烘焙', 'food', 'cooking', 'recipe'],
  '出行': ['出行', '旅游', '交通', '机票', '酒店', '攻略', 'travel', 'trip'],
  '教育': ['教育', '学习', '备考', '考试', '考公', '考研', 'study', 'education', 'exam'],
  '游戏': ['游戏', '游戏平台', '小游戏', '单机游戏', '网络游戏', '手游', 'steam', 'game', 'games', 'gaming'],
}
