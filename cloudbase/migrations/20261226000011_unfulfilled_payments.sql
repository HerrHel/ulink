-- 永久会员不被付款改短 + 收了钱却没法发货的订单留痕（2026-12-26）
--
-- 1. 永久会员（expires_at 为空）再付款时，原先按「当前时间 + 套餐天数」写成有限期。
--    现在会员保持永久；下单与兑换入口在 20261226000012 里直接拒绝。
-- 2. 渠道已收款但无法发货（账号已注销 / 订单已退款又到账 / 金额不符 / 永久会员多付）时，
--    原先只有云函数日志（保留 7 天）。现在写进该订单的 raw_callback.unfulfilled，供人工退款时查。
-- settle_paid_order 除上述几处外与 20261129000001 逐字相同。

BEGIN;

CREATE OR REPLACE FUNCTION private.is_permanent_member(p_uid text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v public.entitlements%ROWTYPE;
BEGIN
  -- 锁住权益行：与同时到达的付款 / 兑换 / 人工调整串行
  SELECT * INTO v FROM public.entitlements WHERE user_id = p_uid FOR UPDATE;
  RETURN FOUND AND v.plan_id <> 'free' AND v.status IN ('active', 'grace') AND v.expires_at IS NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.is_permanent_member(text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.note_unfulfilled(
  p_order_id text, p_reason text, p_channel_order_id text, p_paid_cents integer)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  -- 渠道会重发通知：同一笔只记第一次，保留最早时间
  UPDATE public.orders
     SET raw_callback = coalesce(raw_callback, '{}'::jsonb) || jsonb_build_object('unfulfilled',
           jsonb_build_object('reason', p_reason, 'channel_order_id', p_channel_order_id,
                              'paid_cents', p_paid_cents, 'at', now()))
   WHERE id = p_order_id
     AND (raw_callback #>> '{unfulfilled,reason}' IS DISTINCT FROM p_reason
       OR raw_callback #>> '{unfulfilled,channel_order_id}' IS DISTINCT FROM p_channel_order_id);
$$;
REVOKE ALL ON FUNCTION private.note_unfulfilled(text, text, text, integer) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.settle_paid_order(
  p_order_id         text,
  p_channel          text,
  p_channel_order_id text,
  p_paid_cents       integer,   -- 渠道回调里的实付金额（仅用于校验）
  p_raw              jsonb DEFAULT '{}'::jsonb
)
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
  v_permanent boolean;
BEGIN
  -- FOR UPDATE：同一订单的并发回调串行化
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'order_not_found');
  END IF;

  -- 订单与渠道必须匹配（防止用 A 渠道的回调结算 B 渠道的订单）
  IF v_order.channel <> p_channel THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'channel_mismatch');
  END IF;

  -- 幂等：已发货 / 已退款直接返回，不再延长权益。
  -- failed（本地超时关单、清理任务置失败）仍可结算：走到这里说明渠道已确认付款。
  IF v_order.status NOT IN ('pending', 'failed') THEN
    -- 同一笔交易的重复通知不算；已退款的订单又收到另一笔付款才需要人工处理
    IF v_order.status = 'refunded' AND p_channel_order_id IS DISTINCT FROM v_order.channel_order_id THEN
      PERFORM private.note_unfulfilled(p_order_id, 'refunded', p_channel_order_id, p_paid_cents);
    END IF;
    RETURN jsonb_build_object(
      'ok',      false,
      'reason',  'not_pending',
      'status',  v_order.status,
      'order_id', v_order.id
    );
  END IF;

  -- 账号已注销（20261124000002 匿名化为 'deleted:<hash>'）：无人可发货，交由调用方告警人工退款
  IF v_order.user_id IS NULL OR v_order.user_id LIKE 'deleted:%' THEN
    PERFORM private.note_unfulfilled(p_order_id, 'user_gone', p_channel_order_id, p_paid_cents);
    RETURN jsonb_build_object('ok', false, 'reason', 'user_gone', 'order_id', v_order.id);
  END IF;

  -- 不再按 expires_at 拒绝：expires_at 只约束「还能不能拿码去付」，
  -- 渠道侧确认的付款一律履约（见文件头说明）。

  -- 金额校验：以服务端订单为准，回调金额必须相等（分，整数）
  IF p_paid_cents IS NULL OR p_paid_cents <> v_order.amount_cents THEN
    PERFORM private.note_unfulfilled(p_order_id, 'amount_mismatch', p_channel_order_id, p_paid_cents);
    RETURN jsonb_build_object(
      'ok',      false,
      'reason',  'amount_mismatch',
      'expected', v_order.amount_cents,
      'actual',   p_paid_cents
    );
  END IF;

  SELECT * INTO v_plan FROM public.plans WHERE id = v_order.plan_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'plan_not_found');
  END IF;

  -- 条件更新：仅当仍为 pending / failed 时占用（原子防双发，与 redeem_code 同款）
  UPDATE public.orders
     SET status           = 'paid',
         paid_at          = now(),
         notified_at      = now(),
         channel_order_id = coalesce(p_channel_order_id, channel_order_id),
         raw_callback     = CASE
           WHEN v_order.status = 'failed'
             OR (v_order.expires_at IS NOT NULL AND v_order.expires_at < now())
           THEN coalesce(p_raw, '{}'::jsonb)
                || jsonb_build_object('late_settle', true, 'prev_status', v_order.status,
                                      'prev_fail_reason', v_order.raw_callback -> 'fail_reason')
           ELSE p_raw
         END
   WHERE id = p_order_id AND status IN ('pending', 'failed');
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    -- 竞态：另一并发回调已发货
    RETURN jsonb_build_object('ok', false, 'reason', 'already_settled', 'order_id', p_order_id);
  END IF;

  -- 永久会员：保持不变（按天叠加会把永久改成有限期），这笔钱记为待人工退款
  v_permanent := private.is_permanent_member(v_order.user_id);
  IF v_permanent THEN
    PERFORM private.note_unfulfilled(p_order_id, 'already_permanent', p_channel_order_id, p_paid_cents);
    RETURN jsonb_build_object('ok', true, 'order_id', v_order.id, 'user_id', v_order.user_id,
      'plan_id', v_plan.id, 'plan_name', v_plan.name, 'expires_at', NULL, 'already_permanent', true);
  END IF;

  -- 发放权益：首购 INSERT；续费在当前有效期上叠加（与 redeem_code 一致）
  INSERT INTO public.entitlements
    (user_id, plan_id, status, source, started_at, expires_at, updated_at)
  VALUES
    -- source 固定 'order'（entitlements_source_check 的枚举；渠道明细在 orders.channel）
    (v_order.user_id, v_plan.id, 'active', 'order', now(),
     now() + make_interval(days => v_plan.period_days), now())
  ON CONFLICT (user_id) DO UPDATE SET
    plan_id    = EXCLUDED.plan_id,
    status     = 'active',
    source     = EXCLUDED.source,
    expires_at = CASE
      WHEN public.entitlements.expires_at IS NOT NULL
       AND public.entitlements.expires_at > now()
      THEN public.entitlements.expires_at + make_interval(days => v_plan.period_days)
      ELSE EXCLUDED.expires_at
    END,
    updated_at = now();

  SELECT expires_at INTO v_expires FROM public.entitlements WHERE user_id = v_order.user_id;

  RETURN jsonb_build_object(
    'ok',         true,
    'order_id',   v_order.id,
    'user_id',    v_order.user_id,
    'plan_id',    v_plan.id,
    'plan_name',  v_plan.name,
    'expires_at', to_char(v_expires, 'YYYY-MM-DD HH24:MI:SS TZ')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.settle_paid_order(text, text, text, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_paid_order(text, text, text, integer, jsonb) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
