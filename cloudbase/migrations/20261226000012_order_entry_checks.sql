-- 下单 / 复用未付订单 / 兑换前的检查（2026-12-26，依赖 20261226000011）
--
-- 1. 永久会员下单、兑换直接返回 already_permanent，兑换码不消耗。
-- 2. 复用未付订单改由 find_reusable_order 判断：与新建订单同样检查封禁、是否在售、当前价格；
--    支付宝电脑端与手机端的付款链接不通用，设备类型不同也不复用。
-- redeem_code / create_payment_order 除新增检查外分别与 20261110000006 / 20261103000002 逐字相同。

BEGIN;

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

REVOKE ALL ON FUNCTION public.redeem_code(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.redeem_code(text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.create_payment_order(p_uid text, p_plan_id text, p_channel text, p_ttl_minutes integer DEFAULT 30)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_plan   public.plans%ROWTYPE;
  v_order  public.orders%ROWTYPE;
  -- 微信 out_trade_no 限 6-32 位字母数字（连字符也超长），
  -- 订单 id 直接用 32 位无连字符 UUID，保证「微信侧订单号 = 库内 id」回调对账一致
  v_id     text := replace(gen_random_uuid()::text, '-', '');
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_user');
  END IF;
  -- 封禁校验：被封禁账号不得下单
  PERFORM public.fn_assert_not_banned(p_uid);
  IF p_channel NOT IN ('wechat', 'alipay') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'unsupported_channel');
  END IF;
  IF coalesce(p_ttl_minutes, 30) < 5 OR coalesce(p_ttl_minutes, 30) > 120 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_ttl');
  END IF;

  -- 价格唯一起源：服务端 plans 表。客户端传任何金额都不采信。
  SELECT * INTO v_plan
    FROM public.plans
   WHERE id = p_plan_id AND active = true;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'plan_not_found');
  END IF;
  IF v_plan.price_cents IS NULL OR v_plan.price_cents <= 0 THEN
    -- 免费套餐不该走支付（免费档由 resolve_entitlement 默认返回）
    RETURN jsonb_build_object('ok', false, 'reason', 'plan_not_payable');
  END IF;

  IF private.is_permanent_member(p_uid) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_permanent');
  END IF;

  INSERT INTO public.orders
    (id, user_id, plan_id, amount_cents, currency, channel, status,
     idempotency_key, expires_at)
  VALUES
    (v_id, p_uid, v_plan.id, v_plan.price_cents, coalesce(v_plan.currency, 'CNY'),
     p_channel, 'pending',
     -- 幂等键用订单 id：同一订单在渠道侧天然唯一；渠道重发回调靠 status 兜幂等
     v_id,
     now() + make_interval(mins => coalesce(p_ttl_minutes, 30)))
  RETURNING * INTO v_order;

  RETURN jsonb_build_object(
    'ok',            true,
    'order_id',      v_order.id,
    'plan_id',       v_plan.id,
    'plan_name',     v_plan.name,
    'amount_cents',  v_order.amount_cents,
    'currency',      v_order.currency,
    'channel',       v_order.channel,
    'expires_at',    to_char(v_order.expires_at, 'YYYY-MM-DD"T"HH24:MI:SSOF')
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.create_payment_order(text, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_payment_order(text, text, text, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.find_reusable_order(
  p_uid text, p_plan_id text, p_channel text, p_mobile boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_plan public.plans%ROWTYPE; v_order public.orders%ROWTYPE;
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 THEN
    RETURN jsonb_build_object('ok', false);
  END IF;
  PERFORM public.fn_assert_not_banned(p_uid);
  SELECT * INTO v_plan FROM public.plans WHERE id = p_plan_id AND active = true;
  IF NOT FOUND OR private.is_permanent_member(p_uid) THEN
    RETURN jsonb_build_object('ok', false);
  END IF;
  -- 至少还剩 3 分钟，且金额仍等于现价
  SELECT * INTO v_order FROM public.orders
   WHERE user_id = p_uid AND plan_id = p_plan_id AND channel = p_channel AND status = 'pending'
     AND expires_at > now() + interval '3 minutes'
     AND amount_cents = v_plan.price_cents AND currency = coalesce(v_plan.currency, 'CNY')
     AND coalesce(pay_payload ->> 'qrCode', pay_payload ->> 'payUrl') IS NOT NULL
     AND (p_channel <> 'alipay' OR (pay_payload ->> 'mobile')::boolean IS NOT DISTINCT FROM coalesce(p_mobile, false))
   ORDER BY created_at DESC LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false); END IF;
  RETURN jsonb_build_object(
    'ok', true, 'order_id', v_order.id, 'plan_id', v_plan.id, 'plan_name', v_plan.name,
    'amount_cents', v_order.amount_cents, 'currency', v_order.currency, 'channel', v_order.channel,
    'qr_code', v_order.pay_payload ->> 'qrCode', 'pay_url', v_order.pay_payload ->> 'payUrl',
    'expires_at', v_order.expires_at);
END;
$$;
REVOKE ALL ON FUNCTION public.find_reusable_order(text, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.find_reusable_order(text, text, text, boolean) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
