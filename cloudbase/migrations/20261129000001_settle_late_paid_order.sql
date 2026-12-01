-- ─────────────────────────────────────────────────────────────────────
-- 20261129000001_settle_late_paid_order.sql
--
-- 红队审计（2026-11-29）：「渠道已扣款、本地拒绝发货」竞态。
--
-- 旧版 settle_paid_order 在两种情况下拒绝发货，而此时渠道（已验签回调 / 服务端查单）
-- 已经确认用户付了钱：
--   1) 订单 expires_at 已过（reason=order_expired）——支付宝 timeout_express 比本地
--      TTL 多 5 分钟、微信 time_expire 在渠道下单时才计算，渠道可支付窗口天然晚于本地过期；
--   2) 订单已被置 failed（reason=not_pending）——前端轮询 status 时发现过期即
--      fail_payment_order，或每日 cleanup_expired_data 批量置 failed，随后迟到的
--      付款回调再也发不了货。
-- 结果：钱扣了、权益没到，只能靠 CRITICAL 日志人工退款。
--
-- 新规则：渠道确认的足额付款即发货。pending（不论是否过期）与 failed 均可结算；
-- refunded 仍拒绝（not_pending），paid 仍幂等。金额 / 渠道校验不变。
-- 函数体从 20261114000003 复制，仅改状态与过期判定、UPDATE 条件与 raw_callback 标注。
-- CREATE OR REPLACE 幂等；签名不变，GRANT 沿用原迁移。
-- ─────────────────────────────────────────────────────────────────────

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
    RETURN jsonb_build_object(
      'ok',      false,
      'reason',  'not_pending',
      'status',  v_order.status,
      'order_id', v_order.id
    );
  END IF;

  -- 账号已注销（20261124000002 匿名化为 'deleted:<hash>'）：无人可发货，交由调用方告警人工退款
  IF v_order.user_id IS NULL OR v_order.user_id LIKE 'deleted:%' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'user_gone', 'order_id', v_order.id);
  END IF;

  -- 不再按 expires_at 拒绝：expires_at 只约束「还能不能拿码去付」，
  -- 渠道侧确认的付款一律履约（见文件头说明）。

  -- 金额校验：以服务端订单为准，回调金额必须相等（分，整数）
  IF p_paid_cents IS NULL OR p_paid_cents <> v_order.amount_cents THEN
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
