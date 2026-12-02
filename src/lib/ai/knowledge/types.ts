/**
 * knowledge/types.ts — 知识数据表的结构类型
 */

export interface CuratedSiteInfo {
  titleZh: string
  titleEn: string
  notesZh: string
  notesEn: string
  categoryKeyword?: string
  tags?: string[]
}

export interface ConceptCluster {
  name: string
  keywords: string[]
  relatedTerms: string[]
  domains: string[]
}

export interface ExternalSimilarItem {
  title: string
  domain: string
  url: string
  descriptionZh: string
  descriptionEn: string
  /** 内部分类标记（不直接展示，供 cloudAiClient 映射展示 tag 键） */
  tags: string[]
}
