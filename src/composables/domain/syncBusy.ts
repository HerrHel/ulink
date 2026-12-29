export function isBusy(error: unknown): boolean {
  if (!error) return false
  const e = error as { code?: string; message?: string; status?: number }
  return /\b(?:429|503)\b|too many requests|rate[_ -]?limit(?:ed| exceeded)?\b|service unavailable|限流|请求过于频繁/i
    .test(`${e.status ?? ''} ${e.code ?? ''} ${e.message ?? error}`)
}
