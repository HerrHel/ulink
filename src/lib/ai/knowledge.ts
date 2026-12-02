/**
 * knowledge.ts — AI 模块域名/关键词知识的单一事实源（纯数据模块，零业务逻辑）
 * 只存放知识数据定义，匹配/解析等业务逻辑留在各自逻辑文件中；新增或修订知识请只改本文件。
 *
 * 各表语义区分（结构互异，勿揉合成一张表）：
 * - 分类映射（供 ai-classify）：DOMAIN_KEYWORDS 域名→分类关键词、TITLE_KEYWORDS 标题关键词→分类、ATTR_KEYWORDS 属性标签触发词
 * - 站点元数据（供 smartPrefill）：CURATED_SITES 精选站点双语知识库、GENERIC_SUBDOMAINS / SECOND_LEVEL_DOMAINS 域名解析辅助集合、CATEGORY_SYNONYMS 分类概念同义词
 * - 概念本体（供 semanticSearch）：CONCEPT_ONTOLOGY 语义概念网络拓扑
 * - 竞品图谱（供 similarWebsites）：DOMAIN_SIMILAR_MAP 域名→外部同类站点、CATEGORY_FALLBACK_SIMILAR 分类兜底推荐池
 *
 * 2026-12-01 拆分：数据按消费方分到 ./knowledge/ 下的独立模块，本文件只做统一导出。
 * 新代码请直接从具体模块导入（如 knowledge/conceptOntology.js）：检索 Worker 只需要概念本体，
 * 经 barrel 导入会把 ~600 行精选站点表等无关数据一并打进 Worker 包。
 */
export type { CuratedSiteInfo, ConceptCluster, ExternalSimilarItem } from './knowledge/types.js'
export { DOMAIN_KEYWORDS, TITLE_KEYWORDS, ATTR_KEYWORDS } from './knowledge/classifyKeywords.js'
export { GENERIC_SUBDOMAINS, SECOND_LEVEL_DOMAINS, SHARED_HOSTING_SUFFIXES } from './knowledge/domainSets.js'
export { CURATED_SITES } from './knowledge/curatedSites.js'
export { CATEGORY_SYNONYMS } from './knowledge/categorySynonyms.js'
export { CONCEPT_ONTOLOGY } from './knowledge/conceptOntology.js'
export { DOMAIN_SIMILAR_MAP, CATEGORY_FALLBACK_SIMILAR } from './knowledge/similarSites.js'
