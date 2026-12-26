-- 自动对账与异常收款提醒（2026-12-26）
--
-- 原先只有「渠道通知」和「用户停在收银台时的查单」两条到账途径，两条都断时钱收了会员没开。
-- maintenance 每 10 分钟触发一次：pay 逐笔向渠道核对未结清的订单，已付款的走 settle_paid_order 发货；
-- 收了钱却没法发货、或一直查不到结果的订单，由 admin-console 发邮件提醒管理员。
-- 每笔订单核对到「过期满 24 小时」为止：支付宝的付款时限从打开收银台才起算，会晚于本地过期时间。

BEGIN;

-- 不建外键：备份恢复会整表重写 orders
CREATE TABLE IF NOT EXISTS private.order_checks (
  order_id   text PRIMARY KEY,
  state      text NOT NULL,
  errors     integer NOT NULL DEFAULT 0,   -- 连续查询失败次数
  done       boolean NOT NULL DEFAULT false,
  checked_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS private.billing_alerts_sent (
  key     text PRIMARY KEY,
  sent_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS private.billing_job (
  id     boolean PRIMARY KEY DEFAULT true CHECK (id),
  ran_at timestamptz NOT NULL
);
REVOKE ALL ON private.order_checks, private.billing_alerts_sent, private.billing_job FROM PUBLIC, anon, authenticated;

-- 这笔异常收款是否还没处理。永久会员多付的，登记足额退款后即算处理完
CREATE OR REPLACE FUNCTION private.unfulfilled_open(p_raw jsonb, p_refunded_cents integer)
RETURNS boolean LANGUAGE sql IMMUTABLE
AS $$
  SELECT coalesce(p_raw ? 'unfulfilled', false)
     AND p_raw #>> '{unfulfilled,resolved_at}' IS NULL
     AND NOT (p_raw #>> '{unfulfilled,reason}' = 'already_permanent'
              AND coalesce(p_refunded_cents, 0) >= coalesce((p_raw #>> '{unfulfilled,paid_cents}')::integer, 0));
$$;

-- 连续 6 次查不到结果：已不是偶发抖动，需要人工到商户后台核对
CREATE OR REPLACE FUNCTION private.stuck_orders()
RETURNS SETOF public.orders LANGUAGE sql STABLE SET search_path = public
AS $$
  SELECT o.* FROM orders o JOIN private.order_checks c ON c.order_id = o.id
   WHERE NOT c.done AND c.errors >= 6 AND o.status IN ('pending', 'failed')
     AND o.created_at > now() - interval '30 days';
$$;

-- 本轮该核对的订单：下单 2 小时内每轮都查，之后每小时一次
CREATE OR REPLACE FUNCTION public.list_reconcile_orders(p_limit integer DEFAULT 20)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT coalesce(jsonb_agg(t), '[]'::jsonb) FROM (
    SELECT o.id AS order_id, o.channel, o.status,
           coalesce(o.expires_at < now(), false) AS expired,
           coalesce(o.expires_at, o.created_at) < now() - interval '1 day' AS closing
      FROM orders o LEFT JOIN private.order_checks c ON c.order_id = o.id
     WHERE o.channel IN ('wechat', 'alipay') AND o.status IN ('pending', 'failed')
       AND o.created_at < now() - interval '5 minutes' AND o.created_at > now() - interval '30 days'
       AND NOT coalesce(c.done, false)
       AND (c.checked_at IS NULL OR c.checked_at < now() -
            CASE WHEN o.created_at > now() - interval '2 hours' THEN interval '8 minutes' ELSE interval '55 minutes' END)
     ORDER BY c.checked_at NULLS FIRST, o.created_at
     LIMIT greatest(1, least(coalesce(p_limit, 20), 100))) t;
$$;

CREATE OR REPLACE FUNCTION public.record_order_check(p_order_id text, p_state text, p_done boolean)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  INSERT INTO private.order_checks AS c (order_id, state, errors, done)
  VALUES (p_order_id, left(p_state, 40), (p_state = 'error')::integer, p_done)
  ON CONFLICT (order_id) DO UPDATE SET state = EXCLUDED.state, done = EXCLUDED.done, checked_at = now(),
    errors = CASE WHEN EXCLUDED.state = 'error' THEN c.errors + 1 ELSE 0 END;
$$;

-- 还没提醒过的异常。不含用户邮箱：邮件里只写订单号
CREATE OR REPLACE FUNCTION public.list_billing_alerts()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT coalesce(jsonb_agg(t ORDER BY t.at), '[]'::jsonb) FROM (
    SELECT concat_ws(':', o.id, u->>'reason', u->>'channel_order_id') AS key, o.id AS order_id, o.channel,
           u->>'reason' AS reason, u->>'channel_order_id' AS channel_order_id,
           (u->>'paid_cents')::integer AS cents, (u->>'at')::timestamptz AS at
      FROM orders o, LATERAL (SELECT o.raw_callback->'unfulfilled' AS u) x
     WHERE private.unfulfilled_open(o.raw_callback, o.refunded_cents)
    UNION ALL
    SELECT o.id || ':uncertain', o.id, o.channel, 'uncertain', NULL, o.amount_cents, o.created_at
      FROM private.stuck_orders() o) t
   WHERE NOT EXISTS (SELECT 1 FROM private.billing_alerts_sent s WHERE s.key = t.key);
$$;

CREATE OR REPLACE FUNCTION public.mark_billing_alerts(p_keys jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  INSERT INTO private.billing_alerts_sent (key) SELECT jsonb_array_elements_text(p_keys) ON CONFLICT DO NOTHING;
$$;

-- 定时任务先问有没有活：没有就不必唤起另外两个函数。p_finished 记下跑完的时间，后台据此判断对账有没有停
CREATE OR REPLACE FUNCTION public.billing_job(p_finished boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF p_finished THEN
    INSERT INTO private.billing_job (ran_at) VALUES (now()) ON CONFLICT (id) DO UPDATE SET ran_at = now();
    DELETE FROM private.order_checks WHERE checked_at < now() - interval '60 days';
  END IF;
  RETURN jsonb_build_object('orders', jsonb_array_length(list_reconcile_orders(100)),
                            'alerts', jsonb_array_length(list_billing_alerts()));
END;
$$;

-- 新函数默认 PUBLIC 可执行，必须同批收回
REVOKE ALL ON FUNCTION private.unfulfilled_open(jsonb, integer), private.stuck_orders(),
  public.list_reconcile_orders(integer), public.record_order_check(text, text, boolean),
  public.list_billing_alerts(), public.mark_billing_alerts(jsonb), public.billing_job(boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_reconcile_orders(integer), public.record_order_check(text, text, boolean),
  public.list_billing_alerts(), public.mark_billing_alerts(jsonb), public.billing_job(boolean) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
