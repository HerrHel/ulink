-- 数据库总账审计修复（2026-12-01，docs/DB_AUDIT_20261201.md F-10）：AI 月度用量展示口径与执行口径不一致
--
-- 执行：mimo-chat 用 reserve_quota / settle_quota 在 usage_ledger 记 metric = 'ai.tokens.monthly'
--       （预扣 + 结算冲正，sum 即实际消耗；period 由 mimo-chat 按北京时间 YYYY-MM 生成）。
-- 展示：my_ai_access（购买弹窗 / AI 工作台额度条）与 ai_quota_check（设置面板「本月 AI 用量」）读的却是
--       影子计量 metric = 'ai.chars' ÷ 2 —— 与真正卡住用户的不是同一个数。
-- 修复：两处都改读 'ai.tokens.monthly' 的 sum（与 reserve_quota 判额完全同口径），账期仍按北京时间自然月。
-- 已知仍不一致（未改）：ai.requests.monthly 按账号时区自然月重置，token 月度按北京时间——要统一需改
-- mimo-chat 的 period 生成，另行处理。其余逐字保留 20261127000004 / 20261109000006 的定义。

BEGIN;

CREATE OR REPLACE FUNCTION public.ai_quota_check(p_uid text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_caller    text;
  v_ent       jsonb;
  v_status    text;
  v_free_lim  numeric;
  v_limit     numeric;
  v_used      numeric;
  v_plan_id   text;
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 THEN
    RETURN jsonb_build_object('plan_id', 'free', 'status', 'invalid',
      'limit_tokens', 0, 'used_tokens', 0, 'remaining', 0, 'exceeded', true);
  END IF;

  v_caller := auth.uid();
  IF v_caller IS NOT NULL AND p_uid IS DISTINCT FROM v_caller THEN
    RETURN jsonb_build_object('plan_id', 'free', 'status', 'forbidden',
      'limit_tokens', 0, 'used_tokens', 0, 'remaining', 0, 'exceeded', true);
  END IF;

  v_ent := public.resolve_entitlement(p_uid);
  v_status := coalesce(v_ent ->> 'status', 'active');

  IF v_status IN ('expired', 'refunded') THEN
    SELECT coalesce((features ->> 'ai.tokens.monthly')::numeric, 50000)
      INTO v_free_lim
      FROM public.plans WHERE id = 'free';
    v_limit := coalesce(v_free_lim, 50000);
    v_plan_id := 'free';
  ELSE
    v_limit := coalesce((v_ent -> 'features') ->> 'ai.tokens.monthly', '50000')::numeric;
    v_plan_id := v_ent ->> 'plan_id';
  END IF;

  -- 与 reserve_quota 同口径：预扣 + 结算冲正行之和（20261201000010，审计 F-10）
  SELECT coalesce(sum(amount), 0) INTO v_used
    FROM public.usage_ledger
   WHERE user_id = p_uid
     AND metric = 'ai.tokens.monthly'
     AND period = to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM');

  RETURN jsonb_build_object(
    'plan_id',      v_plan_id,
    'status',       v_status,
    'limit_tokens', v_limit,
    'used_tokens',  v_used,
    'remaining',    v_limit - v_used,
    'exceeded',     v_used >= v_limit
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.my_ai_access()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'private'
AS $function$
DECLARE
  v_uid text; v_ent jsonb; v_limit integer; v_used integer;
  v_daily_limit integer; v_daily_used integer;
  v_month_limit numeric; v_month_used numeric;
  v_req_month_limit integer; v_req_month_used integer;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR length(trim(v_uid)) = 0 THEN
    RETURN jsonb_build_object('tier', 'anonymous', 'used', 0, 'limit', 0, 'remaining', 0);
  END IF;
  v_ent := public.resolve_entitlement(v_uid);

  IF public._is_paid_entitlement(v_ent) THEN
    v_daily_limit := coalesce(((v_ent -> 'features') ->> 'ai.requests.daily')::int, 0);
    SELECT r.count INTO v_daily_used
      FROM private.rate_limit_counters r
     WHERE r.key = 'feature:ai.requests.daily:' || v_uid || ':' || public._quota_today(v_uid);
    v_daily_used := coalesce(v_daily_used, 0);
    -- consume_rate_limit 超额时也会 +1：展示不超过上限
    IF v_daily_limit > 0 THEN v_daily_used := least(v_daily_used, v_daily_limit); END IF;

    v_req_month_limit := coalesce(((v_ent -> 'features') ->> 'ai.requests.monthly')::int, 0);
    SELECT r.count INTO v_req_month_used
      FROM private.rate_limit_counters r
     WHERE r.key = 'feature:ai.requests.monthly:' || v_uid || ':' || public._quota_month(v_uid);
    v_req_month_used := coalesce(v_req_month_used, 0);
    IF v_req_month_limit > 0 THEN v_req_month_used := least(v_req_month_used, v_req_month_limit); END IF;

    v_month_limit := coalesce(((v_ent -> 'features') ->> 'ai.tokens.monthly')::numeric, 0);
    -- 与 reserve_quota 同口径：预扣 + 结算冲正行之和（20261201000010，审计 F-10）
    SELECT coalesce(sum(amount), 0) INTO v_month_used
      FROM public.usage_ledger
     WHERE user_id = v_uid
       AND metric = 'ai.tokens.monthly'
       AND period = to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM');

    RETURN jsonb_build_object(
      'tier', 'pro',
      'daily_used', v_daily_used,
      'daily_limit', v_daily_limit,
      -- 每月请求次数：对外主限额，按账号时区自然月
      'requests_month_used', v_req_month_used,
      'requests_month_limit', v_req_month_limit,
      'requests_month_resets_at', public._next_local_month_start(public._effective_quota_tz(v_uid)),
      'monthly_used_tokens', round(coalesce(v_month_used, 0)),
      'monthly_limit_tokens', v_month_limit,
      -- 月度 token 仍按北京时间自然月（usage_ledger.period 由 mimo-chat 按北京年月写入）
      'monthly_resets_at',
        (date_trunc('month', now() AT TIME ZONE 'Asia/Shanghai') + interval '1 month') AT TIME ZONE 'Asia/Shanghai'
    ) || public._quota_tz_state(v_uid);
  END IF;

  SELECT coalesce((features ->> 'ai.trial.total')::int, 0) INTO v_limit FROM public.plans WHERE id = 'free';
  SELECT used INTO v_used FROM public.ai_trial_usage WHERE user_id = v_uid;
  v_limit := coalesce(v_limit, 0);
  v_used := coalesce(v_used, 0);
  RETURN jsonb_build_object('tier', 'trial', 'used', v_used, 'limit', v_limit,
                            'remaining', greatest(v_limit - v_used, 0))
         || public._quota_tz_state(v_uid);
END;
$function$;

COMMIT;
