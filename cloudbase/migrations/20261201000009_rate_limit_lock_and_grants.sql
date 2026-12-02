-- 数据库总账审计修复（2026-12-01，docs/DB_AUDIT_20261201.md F-08 / F-09）
--
-- F-08 consume_rate_limit 先 upsert 本键（持有行锁），再以 5% 概率对全表 DELETE 过期行。两个事务各自持有
--      一个旧键的新版本时，DELETE 会扫到对方未提交的旧版本并等待对方 → 互等死锁（PG 检出后杀一个，调用方 500）。
--      → 清理改为「挑出过期且当前没被锁住的行」再删：FOR UPDATE SKIP LOCKED + 每次至多 500 行。
--        清理口径不变：仍按行自身 window_secs 的两倍判过期（20261201000001；
--        src/__tests__/infra/rate-limit-cleanup.test.ts 守卫的就是这条）。
-- F-09 plans / usage_ledger 对 authenticated 残留 INSERT / UPDATE / DELETE（平台默认授权 + 031 只收了 anon），
--      目前仅靠「没有写策略」挡住；哪天补一条宽松策略就是直接改价 / 刷额度。→ 收回。
--      写入一律走 service_role / 定义者 RPC，SELECT 授权与「只读自己 / 公开读 plans」的策略不变。

BEGIN;

CREATE OR REPLACE FUNCTION public.consume_rate_limit(p_key text, p_limit integer, p_window_secs integer)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'private', 'public'
AS $function$
DECLARE
  v_count INTEGER;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 THEN p_limit := 1; END IF;
  IF p_window_secs IS NULL OR p_window_secs < 1 THEN p_window_secs := 60; END IF;

  INSERT INTO private.rate_limit_counters AS r (key, window_start, count, window_secs)
  VALUES (p_key, now(), 1, p_window_secs)
  ON CONFLICT (key) DO UPDATE SET
    window_start = CASE
      WHEN r.window_start < now() - make_interval(secs => p_window_secs) THEN now()
      ELSE r.window_start END,
    count = CASE
      WHEN r.window_start < now() - make_interval(secs => p_window_secs) THEN 1
      ELSE r.count + 1 END,
    window_secs = p_window_secs
  RETURNING count INTO v_count;

  -- 5% 概率清理。只删「超过自身窗口两倍」的行（按调用方窗口删全表会清掉日 / 月额度计数，见 20261201000001）；
  -- SKIP LOCKED：跳过其他事务正持有的行，绝不在持有本行锁时等待别人（20261201000009，审计 F-08）。
  IF random() < 0.05 THEN
    DELETE FROM private.rate_limit_counters
     WHERE key IN (
       SELECT c.key FROM private.rate_limit_counters c
        WHERE c.window_start < now() - make_interval(secs => c.window_secs * 2)
        LIMIT 500
        FOR UPDATE SKIP LOCKED
     );
  END IF;

  RETURN v_count <= p_limit;
END;
$function$;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.plans, public.usage_ledger FROM authenticated;

COMMIT;
