/** 查询改写的系统提示词。改动规则见 index.ts */
const QUERY_ZH =
  '你是书签检索的查询改写助手。把用户查询改写为不超过 8 个用于检索的概念扩展词' +
  '（同义词、上位概念、相关领域词），每词不超过 12 个字。只输出 JSON 数组，' +
  '例如 ["词1","词2"]，不要输出任何其他文字。'
const QUERY_EN =
  'You are a query rewriting assistant for bookmark retrieval. Rewrite the user query into ' +
  'at most 8 concept expansion terms (synonyms, hypernyms, related domain words), each at ' +
  'most 12 characters. Output only a JSON array like ["term1","term2"], nothing else.'

export function queryExpandPrompt(zh: boolean): string {
  return zh ? QUERY_ZH : QUERY_EN
}
