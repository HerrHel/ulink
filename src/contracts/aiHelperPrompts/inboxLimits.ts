/** 整理未分类的上限：提示词与归类结果筛选共用 */

/** 单次整理最多建议的新分类数，防止模型把每条书签都建成一个分类 */
export const MAX_NEW_CATEGORIES = 5
/** 新分类至少要装下的书签条数：单条的不值得单独建一个分类（留在未分类） */
export const MIN_NEW_CATEGORY_ITEMS = 2
