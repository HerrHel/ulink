-- 退款遗留提醒（2026-12-29，依赖 20261229000023、20261229000030）
--
-- 1. 线上原路退款超过半小时没确认结果：原来只在用户详情里有一行小字，没人看就一直挂着。
-- 2. 微信多数时候先「受理」，之后才可能变成退款异常 / 关闭：受理时已扣会员，失败必须提醒。
-- 沿用异常收款提醒的通道：maintenance 每 10 分钟问 billing_job，有要提醒的才唤起 admin-console 发信。
BEGIN;

-- 微信通知退款没退成：记在订单上，供提醒读取。不是本库的订单直接忽略（返回后微信不再重推）
CREATE OR REPLACE FUNCTION public.record_refund_failure(p_order_id text, p_refund_no text, p_status text, p_cents integer)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  UPDATE orders SET raw_callback = coalesce(raw_callback, '{}'::jsonb) || jsonb_build_object('refund_failed',
           jsonb_build_object('refund_no', p_refund_no, 'status', p_status, 'cents', p_cents, 'at', now()))
   WHERE id = p_order_id AND channel = 'wechat'
     -- 微信会重复推送同一结果，保留第一次的时间
     AND (raw_callback->'refund_failed'->>'refund_no', raw_callback->'refund_failed'->>'status') IS DISTINCT FROM (p_refund_no, p_status);
$$;

CREATE OR REPLACE FUNCTION public.list_refund_alerts()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT coalesce(jsonb_agg(t ORDER BY t.at), '[]'::jsonb) FROM (
    SELECT 'refund:' || r.refund_no AS key, 'pending' AS kind, o.id AS order_id, r.refund_no, o.channel, r.cents, r.requested_at AS at, false AS registered
      FROM private.channel_refunds r JOIN orders o ON o.id = r.order_id
     WHERE r.state = 'pending' AND r.requested_at < now() - interval '30 minutes'
       AND o.status = 'paid' AND coalesce(o.refunded_cents, 0) = r.refunded_before
    UNION ALL
    SELECT 'refund_failed:' || (f->>'refund_no') || ':' || (f->>'status'), 'failed', o.id, f->>'refund_no', o.channel,
           (f->>'cents')::integer, (f->>'at')::timestamptz, coalesce(o.refunded_cents, 0) > 0
      FROM orders o, LATERAL (SELECT o.raw_callback->'refund_failed' AS f) x
     WHERE o.raw_callback ? 'refund_failed') t
   -- 提醒之后又重新发起、还是没结果的，再提醒一次
   WHERE NOT EXISTS (SELECT 1 FROM private.billing_alerts_sent s WHERE s.key = t.key AND s.sent_at > t.at);
$$;

-- 只多数一种提醒，其余与 20261229000023 相同
CREATE OR REPLACE FUNCTION public.billing_job(p_finished boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF p_finished THEN
    INSERT INTO private.billing_job (ran_at) VALUES (now()) ON CONFLICT (id) DO UPDATE SET ran_at = now();
    DELETE FROM private.order_checks WHERE checked_at < now() - interval '60 days';
    -- 登录记录删掉后提醒登记就没用了，不留账号哈希
    DELETE FROM private.billing_alerts_sent WHERE key LIKE 'closed:%' AND sent_at < now() - interval '7 days';
  END IF;
  RETURN jsonb_build_object('orders', jsonb_array_length(list_reconcile_orders(100)),
                            'alerts', jsonb_array_length(list_billing_alerts()) + jsonb_array_length(list_closed_alerts())
                              + jsonb_array_length(list_refund_alerts()));
END;
$$;

REVOKE ALL ON FUNCTION public.record_refund_failure(text, text, text, integer), public.list_refund_alerts(), public.billing_job(boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_refund_failure(text, text, text, integer), public.list_refund_alerts(), public.billing_job(boolean) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
