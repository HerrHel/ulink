/**
 * ban-check.ts — 封禁 / 已注销账号的入口拦截（真源；2026-12-29）
 *
 * 封禁和注销都不会立刻作废登录令牌：令牌过期前验签照样通过，所以每个代用户外呼的函数都要在
 * 验签、限流之后、扣额度和外呼之前过这一关。判定在库里（fn_assert_not_banned），出错按不放行处理。
 * 由 scripts/build-fn-assets.mjs 派生到各函数目录，**不要手改派生件**。
 */
export interface BanCheckDb {
  rpc: (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>
}

export type BanCheckResult = { ok: true } | { ok: false; status: 403 | 503; error: 'account_banned' | 'quota_unavailable' }

export async function checkNotBanned(db: BanCheckDb, uid: string): Promise<BanCheckResult> {
  let error: unknown
  try {
    error = (await db.rpc('fn_assert_not_banned', { p_uid: uid })).error
  } catch (e) {
    error = e
  }
  if (!error) return { ok: true }
  const message = String((error as { message?: unknown }).message || error)
  if (message.includes('account_banned')) return { ok: false, status: 403, error: 'account_banned' }
  console.error('[ban-check] failed (fail-closed):', message)
  return { ok: false, status: 503, error: 'quota_unavailable' }
}
