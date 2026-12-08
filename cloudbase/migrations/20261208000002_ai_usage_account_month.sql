-- HTTP 入口层总账审计（2026-12-08）第 2 批 / 共 4 批：AI token 月度展示按账号时区自然月（DB_AUDIT F-10 残余）
--
-- 依赖第 1 批（reserve_quota 账期改由库按 _quota_month 生成）。my_ai_access / ai_quota_check 的
-- token 用量读同一账期（_quota_month），重置时刻改为账号时区的下月 1 日 0 点 ——
-- 与 ai.requests.monthly 完全一致，「每月重置」只剩一个时刻。其余逐字保留 20261201000010。
--
-- 过渡说明：切换当月，北京时间与账号时区的 'YYYY-MM' 只在月末前后若干小时内不同；
-- 这几个小时内已记在北京账期的 token 不会出现在新账期里（对用户只会多给、不会多扣）。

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

  -- 与 reserve_quota 同账期：账号时区自然月（20261208000001）
  SELECT coalesce(sum(amount), 0) INTO v_used
    FROM public.usage_ledger
   WHERE user_id = p_uid
     AND metric = 'ai.tokens.monthly'
     AND period = public._quota_month(p_uid);

  RETURN jsonb_build_object(
    'plan_id',      v_plan_id,
    'status',       v_status,
    'limit_tokens', v_limit,
    'used_tokens',  v_used,
    'remaining',    v_limit - v_used,
    'exceeded',     v_used >= v_limit,
    'resets_at',    public._next_local_month_start(public._effective_quota_tz(p_uid))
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
  v_month text; v_month_reset timestamptz;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR length(trim(v_uid)) = 0 THEN
    RETURN jsonb_build_object('tier', 'anonymous', 'used', 0, 'limit', 0, 'remaining', 0);
  END IF;
  v_ent := public.resolve_entitlement(v_uid);

  IF public._is_paid_entitlement(v_ent) THEN
    v_month := public._quota_month(v_uid);
    v_month_reset := public._next_local_month_start(public._effective_quota_tz(v_uid));

    v_daily_limit := coalesce(((v_ent -> 'features') ->> 'ai.requests.daily')::int, 0);
    SELECT r.count INTO v_daily_used
      FROM private.rate_limit_counters r
     WHERE r.key = 'feature:ai.requests.daily:' || v_uid || ':' || public._quota_today(v_uid);
    v_daily_used := coalesce(v_daily_used, 0);
    IF v_daily_limit > 0 THEN v_daily_used := least(v_daily_used, v_daily_limit); END IF;

    v_req_month_limit := coalesce(((v_ent -> 'features') ->> 'ai.requests.monthly')::int, 0);
    SELECT r.count INTO v_req_month_used
      FROM private.rate_limit_counters r
     WHERE r.key = 'feature:ai.requests.monthly:' || v_uid || ':' || v_month;
    v_req_month_used := coalesce(v_req_month_used, 0);
    IF v_req_month_limit > 0 THEN v_req_month_used := least(v_req_month_used, v_req_month_limit); END IF;

    v_month_limit := coalesce(((v_ent -> 'features') ->> 'ai.tokens.monthly')::numeric, 0);
    SELECT coalesce(sum(amount), 0) INTO v_month_used
      FROM public.usage_ledger
     WHERE user_id = v_uid
       AND metric = 'ai.tokens.monthly'
       AND period = v_month;

    RETURN jsonb_build_object(
      'tier', 'pro',
      'daily_used', v_daily_used,
      'daily_limit', v_daily_limit,
      'requests_month_used', v_req_month_used,
      'requests_month_limit', v_req_month_limit,
      'requests_month_resets_at', v_month_reset,
      'monthly_used_tokens', round(coalesce(v_month_used, 0)),
      'monthly_limit_tokens', v_month_limit,
      -- 2026-12-08 起 token 与次数同一账期（账号时区自然月），两个重置时刻恒等
      'monthly_resets_at', v_month_reset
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

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
