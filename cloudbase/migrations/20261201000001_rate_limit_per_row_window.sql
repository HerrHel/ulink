-- 20261201000001_rate_limit_per_row_window.sql
--
-- 修复：consume_rate_limit 的过期清理按「调用方的窗口」删除全表，导致所有按天 / 按月的额度
-- 计数约每 10 分钟被清零一次。
--
-- 来源：20261022000037_performance_overhaul.sql 把清理改成 5% 概率执行，条件是
--   DELETE FROM private.rate_limit_counters WHERE window_start < now() - p_window_secs * 10
-- 其中 p_window_secs 是**本次调用者**的窗口，而 DELETE 作用于**全表所有键**。最常见的调用是
-- 60 秒窗口的分钟限流，于是每次命中清理都会删掉所有 window_start 超过 10 分钟的行，包括：
--   · consume_daily_feature_quota 的日额度（linkcheck.daily、video.extract.daily、PRO AI 日次数，窗口 86400 / 90000）
--   · 月度 token 额度（窗口 2764800）
--   · 匿名日额度、下单频率限制、匿名通行证额度 / 防重放记录等
-- 2026-12-01 线上只读核实：北京时间 10:49 时整表只有 17 行，最老的一行 8 分钟，
-- 当天更早的日额度计数全部不在。AI 终身试用次数存于 public.ai_trial_usage，不受影响。
--
-- 修复：每行记录自己的窗口长度 window_secs，清理只删「超过自身窗口两倍」的行。
-- 超过一个窗口的行在下次调用时本来就会被重置为 1，所以保留到两倍窗口再删是安全的。
-- 既有行（最多十几分钟）回填默认 90000 秒，最迟两天多后被清理，不影响语义。

BEGIN;

ALTER TABLE private.rate_limit_counters
  ADD COLUMN IF NOT EXISTS window_secs INTEGER NOT NULL DEFAULT 90000;

CREATE OR REPLACE FUNCTION public.consume_rate_limit(p_key TEXT, p_limit INTEGER, p_window_secs INTEGER)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = private, public
AS $$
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

  -- 5% 概率清理（缓解高并发行锁与 IO 尖峰）。只删「超过自身窗口两倍」的行：
  -- 按调用方窗口删全表会把日 / 月额度计数一起清掉（见文件头）。
  IF random() < 0.05 THEN
    DELETE FROM private.rate_limit_counters
     WHERE window_start < now() - make_interval(secs => window_secs * 2);
  END IF;

  RETURN v_count <= p_limit;
END;
$$;

-- 权限与 20261110000002 保持一致：只有服务端（service_role）可调用
REVOKE EXECUTE ON FUNCTION public.consume_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_rate_limit(text, integer, integer) TO service_role;

COMMIT;
