-- HTTP 入口层总账审计（2026-12-08）第 1 批 / 共 4 批：额度时钟 + AI token 账期按账号时区（DB_AUDIT F-10 残余）
--
-- 背景：ai.requests.monthly 已按账号时区自然月重置（20261127000003），ai.tokens.monthly 的账期却由 mimo-chat
-- 按北京时间生成并原样传给 reserve_quota / settle_quota —— 海外用户看到两个不同的「每月重置」时刻。
--
-- 本批：
--   1. public._quota_now()：额度日历（今天 / 本月 / 下一个本地零点 / 下月 1 日）唯一的「当前时刻」来源。
--      生产里恒等于 now()；契约测试在快照里把它换成固定时刻，才能真正验证零点 / 月末前后一秒的行为
--      （PGlite 无法伪造 now()）。不读任何会话 GUC —— 生产没有可被调用方拨动的时间旋钮。
--   2. _effective_quota_tz / _quota_today / _quota_month / _next_local_midnight / _next_local_month_start
--      改用 _quota_now()，语义逐字不变。
--   3. reserve_quota：p_period 传 NULL 时由库按账号时区自然月（_quota_month）定账期，并在返回值里带回
--      period，调用方用它做结算与影子计量。仍兼容显式传 period（旧版 mimo-chat / 运维脚本）。
--   4. settle_quota：冲正行一律记到**预扣行的账期**，忽略调用方传入的 p_period。旧实现按调用方 period
--      记账，一旦预扣与结算跨月（23:59:59 预扣、00:00:01 结算）或调用方算错账期，预扣永远挂在上月、
--      冲正记到下月 → 两个月的用量都失真。
-- 部署顺序：先应用本批迁移，再部署 mimo-chat（新版传 p_period = NULL；旧库对 NULL 账期会 23502 → 503）。
-- 幂等：CREATE OR REPLACE；返回类型未变。

BEGIN;

CREATE OR REPLACE FUNCTION public._quota_now()
RETURNS timestamptz LANGUAGE sql STABLE
AS $$ SELECT now() $$;
COMMENT ON FUNCTION public._quota_now() IS
  '额度日历的当前时刻（生产恒等于 now()）。契约测试替换它来模拟零点 / 月末边界；不得改成读 GUC。';

CREATE OR REPLACE FUNCTION public._effective_quota_tz(p_uid text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT coalesce(
    (SELECT CASE WHEN q.pending_tz IS NOT NULL AND q.pending_effective_at <= public._quota_now()
                 THEN q.pending_tz ELSE q.tz END
       FROM public.user_quota_tz q WHERE q.user_id = p_uid),
    'Asia/Shanghai');
$$;

CREATE OR REPLACE FUNCTION public._quota_today(p_uid text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT to_char(public._quota_now() AT TIME ZONE public._effective_quota_tz(p_uid), 'YYYY-MM-DD');
$$;

CREATE OR REPLACE FUNCTION public._quota_month(p_uid text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT to_char(public._quota_now() AT TIME ZONE public._effective_quota_tz(p_uid), 'YYYY-MM');
$$;

CREATE OR REPLACE FUNCTION public._next_local_month_start(p_tz text)
RETURNS timestamptz LANGUAGE sql STABLE
AS $$
  SELECT (date_trunc('month', public._quota_now() AT TIME ZONE p_tz) + interval '1 month') AT TIME ZONE p_tz;
$$;

CREATE OR REPLACE FUNCTION public._next_local_midnight(p_tz text)
RETURNS timestamptz LANGUAGE sql STABLE
AS $$
  SELECT (date_trunc('day', public._quota_now() AT TIME ZONE p_tz) + interval '1 day') AT TIME ZONE p_tz;
$$;

-- ── reserve_quota：p_period 为 NULL 时按账号时区自然月；返回 period ──
-- 其余语义逐字保留 20261114000001（过期回落免费档、(uid,metric,period) 咨询锁、返回结构）
CREATE OR REPLACE FUNCTION public.reserve_quota(
  p_uid    text,
  p_metric text,
  p_amount numeric,
  p_period text,
  p_ref    text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ent    jsonb;
  v_feat   jsonb;
  v_limit  numeric;
  v_used   numeric;
  v_period text;
BEGIN
  IF p_uid IS NULL OR p_metric IS NULL OR p_amount IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_args');
  END IF;
  v_period := coalesce(nullif(p_period, ''), public._quota_month(p_uid));

  -- 并发防双花：同一 (uid,metric,period) 串行化
  PERFORM pg_advisory_xact_lock(hashtext(p_uid || ':' || p_metric || ':' || v_period));

  v_ent  := public.resolve_entitlement(p_uid);
  v_feat := v_ent -> 'features';
  IF coalesce(v_ent ->> 'status', 'active') IN ('expired', 'refunded') THEN
    SELECT features INTO v_feat FROM public.plans WHERE id = 'free';
  END IF;

  v_limit := coalesce((v_feat ->> p_metric)::numeric, 0);
  IF v_limit <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_in_plan', 'metric', p_metric, 'period', v_period);
  END IF;

  SELECT coalesce(sum(amount), 0) INTO v_used
    FROM public.usage_ledger
   WHERE user_id = p_uid AND metric = p_metric AND period = v_period;

  IF v_used + p_amount > v_limit THEN
    RETURN jsonb_build_object(
      'ok', false, 'reason', 'quota_exceeded',
      'used', v_used, 'limit', v_limit, 'metric', p_metric, 'period', v_period
    );
  END IF;

  INSERT INTO public.usage_ledger (user_id, metric, amount, ref, period, kind)
  VALUES (p_uid, p_metric, p_amount, p_ref, v_period, 'reserve');

  RETURN jsonb_build_object('ok', true, 'used', v_used + p_amount, 'limit', v_limit, 'period', v_period);
END;
$$;

-- ── settle_quota：冲正行记到预扣行的账期（p_period 仅为兼容旧签名保留，不再参与记账）──
CREATE OR REPLACE FUNCTION public.settle_quota(p_ref text, p_actual numeric, p_period text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_row public.usage_ledger%ROWTYPE;
BEGIN
  IF p_ref IS NULL OR p_actual IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('settle:' || p_ref)::bigint);
  IF EXISTS (SELECT 1 FROM public.usage_ledger WHERE ref = p_ref AND kind = 'settle') THEN RETURN; END IF;
  SELECT * INTO v_row FROM public.usage_ledger
   WHERE ref = p_ref AND kind = 'reserve' ORDER BY id DESC LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO public.usage_ledger (user_id, metric, amount, ref, period, kind)
  VALUES (v_row.user_id, v_row.metric, greatest(p_actual, 0) - v_row.amount, p_ref, v_row.period, 'settle')
  ON CONFLICT (ref) WHERE kind = 'settle' DO NOTHING;
END;
$$;

REVOKE ALL ON FUNCTION public._quota_now() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._quota_now() TO service_role;
REVOKE ALL ON FUNCTION public.reserve_quota(text, text, numeric, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_quota(text, text, numeric, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.settle_quota(text, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_quota(text, numeric, text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
