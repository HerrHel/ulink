-- 注销后保留 AI 试用已用次数（2026-12-26）
--
-- 注销会删除 ai_trial_usage，但登录账号要人工核验后才移除，期间再登录试用次数就从头开始。
-- 现在注销时（20261226000014）只留「账号标识的不可逆哈希 + 已用次数」，满 1 年由定时清理删除
-- （20261226000015）。先建表与读取方，再改注销，执行顺序不能颠倒。
-- 三个既有函数除新增读取外与 20261224000002 逐字相同。

BEGIN;

CREATE TABLE IF NOT EXISTS private.ai_trial_kept (
  uid_hash    text PRIMARY KEY,
  used        integer NOT NULL CHECK (used >= 0),
  limit_floor integer NOT NULL DEFAULT 0 CHECK (limit_floor >= 0),
  kept_at     timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON private.ai_trial_kept FROM PUBLIC, anon, authenticated;
COMMENT ON TABLE private.ai_trial_kept IS '已注销账号的 AI 试用已用次数，只存账号标识哈希；满 1 年删除';

-- 与注销订单去标识化同一算法（20261124000002）
CREATE OR REPLACE FUNCTION private.uid_hash(p_uid text)
RETURNS text LANGUAGE sql IMMUTABLE
AS $$ SELECT encode(sha256(convert_to(p_uid, 'UTF8')), 'hex') $$;
REVOKE ALL ON FUNCTION private.uid_hash(text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public._ai_trial_limit(p_uid text)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT greatest(
    coalesce((SELECT (features ->> 'ai.trial.total')::int FROM public.plans WHERE id = 'free'), 0),
    coalesce((SELECT limit_floor FROM public.ai_trial_usage WHERE user_id = p_uid),
             (SELECT limit_floor FROM private.ai_trial_kept WHERE uid_hash = private.uid_hash(p_uid)), 0));
$$;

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
  -- 注销后又登录的账号：先接上原来的已用次数
  INSERT INTO public.ai_trial_usage (user_id, used, limit_floor)
  SELECT p_uid, k.used, k.limit_floor FROM private.ai_trial_kept k WHERE k.uid_hash = private.uid_hash(p_uid)
  ON CONFLICT (user_id) DO NOTHING;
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
  v_used := coalesce(v_used, (SELECT used FROM private.ai_trial_kept WHERE uid_hash = private.uid_hash(v_uid)), 0);
  RETURN jsonb_build_object('tier', 'trial', 'used', v_used, 'limit', v_limit,
                            'remaining', greatest(v_limit - v_used, 0))
         || public._quota_tz_state(v_uid);
END;
$function$;

REVOKE ALL ON FUNCTION public._ai_trial_limit(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._ai_trial_limit(text) TO service_role;
REVOKE ALL ON FUNCTION public.consume_ai_access(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_ai_access(text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
