-- 免费 AI 终身试用 30 → 10 次；已有账号保留 30 次（2026-12-24）
--
-- 线上 20 个账号里 5 个用过 AI、中位数 3 次、没有人用完 30 次：上限太高，起不到引导升级的作用。
-- 新账号按 plans.features['ai.trial.total'] = 10；本次调整前注册的账号在 ai_trial_usage.limit_floor 记 30，
-- 实际上限 = greatest(套餐值, limit_floor)。以后再调整套餐值，老账号的保底不受影响。
-- 上限只由 _ai_trial_limit 计算，扣次（consume_ai_access）与展示（my_ai_access）共用，避免两边口径不一。
-- 保底用固定的注册时间截止点，重复执行不会把之后注册的新账号也算进来。

BEGIN;

ALTER TABLE public.ai_trial_usage
  ADD COLUMN IF NOT EXISTS limit_floor integer NOT NULL DEFAULT 0 CHECK (limit_floor >= 0);
COMMENT ON COLUMN public.ai_trial_usage.limit_floor IS
  '该账号的试用次数保底（老账号 30）；实际上限 = greatest(plans.features[ai.trial.total], limit_floor)';

INSERT INTO public.ai_trial_usage AS t (user_id, used, limit_floor)
SELECT u.sub, 0, 30 FROM auth.users u
 WHERE u.sub IS NOT NULL AND u.created_at < timestamptz '2026-12-25 00:00:00+08'
ON CONFLICT (user_id) DO UPDATE SET limit_floor = greatest(t.limit_floor, 30);

CREATE OR REPLACE FUNCTION public._ai_trial_limit(p_uid text)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT greatest(
    coalesce((SELECT (features ->> 'ai.trial.total')::int FROM public.plans WHERE id = 'free'), 0),
    coalesce((SELECT limit_floor FROM public.ai_trial_usage WHERE user_id = p_uid), 0));
$$;
REVOKE ALL ON FUNCTION public._ai_trial_limit(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._ai_trial_limit(text) TO service_role;

-- 以下两个函数除「上限改由 _ai_trial_limit 计算」外逐字保留原定义
CREATE OR REPLACE FUNCTION public.consume_ai_access(p_uid text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_ent jsonb; v_limit integer; v_used integer;
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
  END IF;
  v_ent := public.resolve_entitlement(p_uid);
  IF public._is_paid_entitlement(v_ent) THEN
    RETURN jsonb_build_object('ok', true, 'tier', 'pro');
  END IF;
  v_limit := public._ai_trial_limit(p_uid);
  IF v_limit <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'tier', 'trial', 'used', 0, 'limit', 0, 'reason', 'trial_exhausted');
  END IF;
  INSERT INTO public.ai_trial_usage AS t (user_id, used, updated_at)
  VALUES (p_uid, 1, now())
  ON CONFLICT (user_id) DO UPDATE
     SET used = t.used + 1, updated_at = now()
   WHERE t.used < v_limit
  RETURNING t.used INTO v_used;
  IF v_used IS NULL THEN
    -- 已达上限：ON CONFLICT 的 WHERE 不成立，无行返回
    RETURN jsonb_build_object('ok', false, 'tier', 'trial', 'used', v_limit, 'limit', v_limit, 'reason', 'trial_exhausted');
  END IF;
  RETURN jsonb_build_object('ok', true, 'tier', 'trial', 'used', v_used, 'limit', v_limit);
END;
$$;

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

  v_limit := public._ai_trial_limit(v_uid);
  SELECT used INTO v_used FROM public.ai_trial_usage WHERE user_id = v_uid;
  v_used := coalesce(v_used, 0);
  RETURN jsonb_build_object('tier', 'trial', 'used', v_used, 'limit', v_limit,
                            'remaining', greatest(v_limit - v_used, 0))
         || public._quota_tz_state(v_uid);
END;
$function$;

UPDATE public.plans
   SET features = features || '{"ai.trial.total": 10}'::jsonb, updated_at = now()
 WHERE id = 'free' AND features ->> 'ai.trial.total' IS DISTINCT FROM '10';

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
