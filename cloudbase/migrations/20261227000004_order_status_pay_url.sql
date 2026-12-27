-- 查单补上 payUrl（2026-12-27）
--
-- 收银台每隔几秒查一次订单并用返回值整体替换，原先不含 payUrl，「跳转支付宝网页支付」约 2 秒后就消失；
-- 刷新后继续支付也拿不到。其余与 20261109000004 逐字相同。

BEGIN;

CREATE OR REPLACE FUNCTION public.get_payment_order(p_order_id text, p_uid text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_order public.orders%ROWTYPE;
BEGIN
  -- 旧逻辑 NOT FOUND OR user_id <> p_uid：NULL 时三值逻辑为 NULL，IF 视为假直接放行
  IF p_order_id IS NULL OR p_uid IS NULL OR length(trim(p_uid)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'order_not_found');
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  IF NOT FOUND OR v_order.user_id IS DISTINCT FROM p_uid THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'order_not_found');
  END IF;
  RETURN jsonb_build_object('ok', true, 'order', jsonb_build_object(
    'orderId', v_order.id, 'planId', v_order.plan_id,
    'amountCents', v_order.amount_cents, 'currency', v_order.currency,
    'channel', v_order.channel, 'status', v_order.status,
    'qrCode', v_order.pay_payload ->> 'qrCode', 'payUrl', v_order.pay_payload ->> 'payUrl',
    'paidAt', v_order.paid_at, 'expiresAt', v_order.expires_at,
    'createdAt', v_order.created_at));
END;
$$;

REVOKE ALL ON FUNCTION public.get_payment_order(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_payment_order(text, text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
