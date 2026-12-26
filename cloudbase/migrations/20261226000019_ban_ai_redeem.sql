-- 封禁账号不能使用 AI、不能兑换会员（2026-12-26）
-- consume_ai_access 是 mimo-chat（经 charge_ai_turn）与 ai-api 共用的入口，会员与免费用户都经过它。
-- redeem_code / consume_ai_access 除新增的封禁检查外与 20261226000012 / 20261226000013 逐字相同。

BEGIN;

CREATE OR REPLACE FUNCTION private.is_banned(p_uid text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$ SELECT EXISTS (SELECT 1 FROM user_security WHERE user_id = p_uid AND banned_until > now()); $$;
REVOKE ALL ON FUNCTION private.is_banned(text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.redeem_code(p_code text, p_uid text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order   public.orders%ROWTYPE;
  v_plan    public.plans%ROWTYPE;
  v_updated integer;
  v_expires timestamptz;
BEGIN
  IF p_code IS NULL OR length(trim(p_code)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_code');
  END IF;
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_user');
  END IF;

  -- 封禁账号不能兑换，码不消耗（20261103000002 加过，后来重写函数时漏掉）
  IF private.is_banned(p_uid) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'banned');
  END IF;

  -- FOR UPDATE 锁行：并发核销同一码时串行化
  SELECT * INTO v_order
    FROM public.orders
   WHERE idempotency_key = upper(trim(p_code))
     AND channel = 'redeem'
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;
  IF v_order.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_used');
  END IF;
  -- 过期码不再核销（NULL = 永久码，保持兼容）
  IF v_order.expires_at IS NOT NULL AND v_order.expires_at < now() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'expired', 'expires_at', v_order.expires_at);
  END IF;

  SELECT * INTO v_plan FROM public.plans WHERE id = v_order.plan_id AND active = true;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'plan_inactive');
  END IF;

  -- 永久会员不核销：码留着还能给别人用，也不会把永久改成有限期
  IF private.is_permanent_member(p_uid) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_permanent');
  END IF;

  -- 条件更新：仅当仍为 pending 时才占用（原子防双兑）
  UPDATE public.orders
     SET user_id = p_uid, status = 'paid', paid_at = now()
   WHERE id = v_order.id AND status = 'pending';
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_used');
  END IF;

  -- 发放权益（首次兑换走 INSERT；重复兑换同一用户走叠加）
  INSERT INTO public.entitlements
    (user_id, plan_id, status, source, started_at, expires_at, updated_at)
  VALUES
    (p_uid, v_plan.id, 'active', 'redeem', now(),
     now() + make_interval(days => v_plan.period_days), now())
  ON CONFLICT (user_id) DO UPDATE SET
    plan_id    = EXCLUDED.plan_id,
    status     = 'active',
    source     = 'redeem',
    expires_at = CASE
      WHEN public.entitlements.expires_at IS NOT NULL
       AND public.entitlements.expires_at > now()
      THEN public.entitlements.expires_at + make_interval(days => v_plan.period_days)
      ELSE EXCLUDED.expires_at
    END,
    updated_at = now();

  SELECT expires_at INTO v_expires FROM public.entitlements WHERE user_id = p_uid;

  RETURN jsonb_build_object(
    'ok',         true,
    'plan_id',    v_plan.id,
    'plan_name',  v_plan.name,
    'expires_at', to_char(v_expires, 'YYYY-MM-DD HH24:MI:SS TZ')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.consume_ai_access(p_uid text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_ent jsonb; v_limit integer; v_used integer;
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
  END IF;
  IF private.is_banned(p_uid) THEN
    RETURN jsonb_build_object('ok', false, 'tier', 'banned', 'reason', 'banned');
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

REVOKE ALL ON FUNCTION public.redeem_code(text, text), public.consume_ai_access(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.redeem_code(text, text), public.consume_ai_access(text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
