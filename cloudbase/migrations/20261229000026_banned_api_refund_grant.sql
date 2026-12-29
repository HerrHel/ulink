-- 封禁 / 已注销的账号不能再用开放 API；退款扣天数时把后台延长也算进连续会员期（2026-12-29）
--
-- 1. create_my_api_token / consume_api_access 先过 private.is_banned，其余与 20261209000004 / 000005 逐字相同。
-- 2. mark_order_refunded：原来只按订单重放，「买单 1 → 后台延长 → 买单 2」中间由延长接上的那段会被
--    当成中断，全退单 1 一天也不扣。现在把操作记录里的 admin_grant 一并重放，其余与 20261223000001 逐字相同。

BEGIN;

CREATE OR REPLACE FUNCTION public.create_my_api_token(p_label text DEFAULT '', p_days integer DEFAULT 90)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE
  v_uid text := auth.uid();
  v_f jsonb; v_max integer; v_active integer;
  v_token text; v_id uuid; v_exp timestamptz;
BEGIN
  IF v_uid IS NULL OR length(v_uid) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'login_required');
  END IF;
  IF private.is_banned(v_uid) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'banned');
  END IF;
  v_f := private._api_features(v_uid);
  IF coalesce((v_f->>'api.access')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_entitled');
  END IF;
  IF p_days NOT IN (30, 90, 365) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_days');
  END IF;
  v_max := coalesce((v_f->>'api.tokens.max')::int, 0);
  -- 串行化同一账号的并发创建，避免同时创建越过上限
  PERFORM pg_advisory_xact_lock(hashtext('api_tokens:' || v_uid));
  SELECT count(*) INTO v_active FROM private.api_tokens
   WHERE user_id = v_uid AND revoked_at IS NULL AND expires_at > now();
  IF v_active >= v_max THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'too_many_tokens', 'max', v_max);
  END IF;

  -- ulk_ + 64 位十六进制（两个 v4 UUID 拼接，约 244 位随机）
  v_token := 'ulk_' || replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_exp := now() + make_interval(days => p_days);
  INSERT INTO private.api_tokens (user_id, token_hash, token_prefix, label, expires_at)
  VALUES (v_uid, encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), left(v_token, 12),
          left(coalesce(trim(p_label), ''), 40), v_exp)
  RETURNING id INTO v_id;

  -- 明文令牌只在这里出现这一次
  RETURN jsonb_build_object('ok', true, 'id', v_id, 'token', v_token, 'prefix', left(v_token, 12), 'expires_at', v_exp);
END;
$$;

CREATE OR REPLACE FUNCTION public.consume_api_access(p_uid text, p_token_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE v_f jsonb; v_limit integer; v_day text;
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 OR p_token_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
  END IF;
  IF private.is_banned(p_uid) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'banned');
  END IF;
  v_f := private._api_features(p_uid);
  IF coalesce((v_f->>'api.access')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_entitled');
  END IF;
  -- 单令牌分钟级限流（60 次 / 分钟）
  IF public.consume_rate_limit('api:tok:' || p_token_id::text, 60, 60) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'rate_limited', 'scope', 'minute');
  END IF;
  v_limit := coalesce((v_f->>'api.requests.daily')::int, 0);
  IF v_limit <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_entitled');
  END IF;
  v_day := public._quota_today(p_uid);
  IF public.consume_rate_limit('feature:api.requests.daily:' || p_uid || ':' || v_day, v_limit, 90000) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'quota_exceeded', 'scope', 'daily', 'limit', v_limit, 'day', v_day);
  END IF;
  RETURN jsonb_build_object('ok', true, 'limit', v_limit, 'day', v_day);
END;
$$;

CREATE OR REPLACE FUNCTION public.mark_order_refunded(p_order_id text, p_cents integer, p_raw jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_order      public.orders%ROWTYPE;
  v_updated    integer;
  v_new_total  integer;
  v_full       boolean;
  v_downgraded boolean := false;
  v_ent        public.entitlements%ROWTYPE;
  v_row        record;
  v_chain_end  timestamptz;
  v_mine       boolean := false;
  v_days       integer := 0;
  v_order_days integer;
  v_left_plan  text;
  v_expires    timestamptz;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'order_not_found');
  END IF;
  IF v_order.status <> 'paid' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_paid', 'status', v_order.status);
  END IF;
  IF p_cents IS NULL OR p_cents <= 0 OR p_cents > v_order.amount_cents THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_refund_amount');
  END IF;

  v_new_total := coalesce(v_order.refunded_cents, 0) + p_cents;
  IF v_new_total > v_order.amount_cents THEN
    -- 累计退款不能超过订单金额
    RETURN jsonb_build_object(
      'ok', false,
      'reason', 'refund_exceeds_order',
      'amount_cents', v_order.amount_cents,
      'refunded_cents', coalesce(v_order.refunded_cents, 0)
    );
  END IF;
  v_full := v_new_total >= v_order.amount_cents;

  UPDATE public.orders
     SET status          = CASE WHEN v_full THEN 'refunded' ELSE status END,
         refunded_cents  = v_new_total,
         refunded_at     = now(),
         raw_callback    = coalesce(raw_callback, '{}'::jsonb)
                             || jsonb_build_object('refund', p_raw)
   WHERE id = p_order_id;
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  IF v_full AND v_updated > 0 THEN
    SELECT * INTO v_ent FROM public.entitlements WHERE user_id = v_order.user_id FOR UPDATE;
    v_expires := v_ent.expires_at;
    -- 永久会员（expires_at 为空）只能由人工开通，与任何订单无关，保留
    IF FOUND AND v_ent.plan_id <> 'free' AND v_ent.status IN ('active', 'grace')
       AND v_ent.expires_at IS NOT NULL THEN
      -- 按先后重放该用户的订单（含本单与兑换码）和后台延长（取自操作记录），判断本单是否还在当前这段连续会员期内。
      -- 中断过再买的，旧订单早已过期，不能从新订单里扣。
      FOR v_row IN
        SELECT o.id, coalesce(o.paid_at, o.created_at) AS paid_at, p.period_days
          FROM public.orders o JOIN public.plans p ON p.id = o.plan_id
         WHERE o.user_id = v_order.user_id AND (o.status = 'paid' OR o.id = p_order_id)
        UNION ALL
        SELECT NULL, a.created_at, (a.detail->>'days')::integer
          FROM public.audit_log a
         WHERE a.uid = v_order.user_id AND a.action = 'admin_grant' AND a.detail->>'days' ~ '^[0-9]{1,4}$'
         ORDER BY 2, 1
      LOOP
        IF v_chain_end IS NULL OR v_row.paid_at > v_chain_end THEN
          v_mine := false;
          v_chain_end := v_row.paid_at;
        END IF;
        v_chain_end := v_chain_end + make_interval(days => v_row.period_days);
        IF v_row.id = p_order_id THEN
          v_mine := true;
          v_order_days := v_row.period_days;
        END IF;
      END LOOP;

      IF v_mine THEN
        v_days := v_order_days;
        v_expires := v_ent.expires_at - make_interval(days => v_days);
        v_downgraded := v_expires <= now();
        -- 剩余时长归最近一笔未退的订单；只剩人工延长时沿用原套餐
        SELECT o.plan_id INTO v_left_plan
          FROM public.orders o
         WHERE o.user_id = v_order.user_id AND o.status = 'paid'
         ORDER BY coalesce(o.paid_at, o.created_at) DESC, o.id DESC
         LIMIT 1;
        v_expires := CASE WHEN v_downgraded THEN least(v_ent.expires_at, now()) ELSE v_expires END;
        UPDATE public.entitlements
           SET status     = CASE WHEN v_downgraded THEN 'refunded' ELSE status END,
               plan_id    = CASE WHEN v_downgraded THEN plan_id ELSE coalesce(v_left_plan, plan_id) END,
               expires_at = v_expires,
               updated_at = now()
         WHERE user_id = v_order.user_id;
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', v_updated > 0,
    'full_refund', v_full,
    'refunded_cents', v_new_total,
    'downgraded', v_downgraded,
    'deducted_days', v_days,
    'expires_at', v_expires
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.create_my_api_token(text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_my_api_token(text, integer) TO authenticated;
REVOKE ALL ON FUNCTION public.consume_api_access(text, uuid), public.mark_order_refunded(text, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_api_access(text, uuid), public.mark_order_refunded(text, integer, jsonb) TO service_role;

COMMIT;

SELECT pg_notify('pgrst', 'reload schema');
