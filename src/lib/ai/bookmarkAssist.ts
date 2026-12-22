/**
 * 新增 / 编辑书签时用到的智能预填能力合集：规则分类、站点知识表、习惯学习、网页元数据提取。
 * 由 useBookmark 在弹窗打开时整体动态加载，不进首屏（连同知识表约 25KB gzip）。
 */
export { suggestCategory, suggestAttributes } from '../ai-classify.js'
export { getSmartPrefill } from './smartPrefill.js'
export { buildIntakeHabits, recordAiOutcome, correctedCategoryFor } from './habitProfile.js'
export { fetchUrlMetadataAsync } from './smartIntake.js'
