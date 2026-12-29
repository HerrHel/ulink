-- 线上后台原路退款（2026-12-29）：先留记录、再请 pay 退钱、渠道确认后才登记扣会员。
--
-- 退款单号由订单号 + 已退金额拼出，与本机管理页 scripts/admin/channel-refund.mjs 的 refundNo 相同，
-- 渠道按它去重：重试、两边各点一次都不会重复退钱。上限写在 admin_refund_begin 里，云函数绕不过。
BEGIN;

CREATE TABLE IF NOT EXISTS private.channel_refunds (
  refund_no       text PRIMARY KEY,
  order_id        text NOT NULL,
  cents           integer NOT NULL CHECK (cents > 0),
  refunded_before integer NOT NULL,
  note            text NOT NULL,
  -- 最近一次确认的操作编号：登记时写进审计，页面按它查结果
  op_id           text NOT NULL,
  -- pending＝还没得到确认（可能已退），done＝已退并登记
  state           text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done')),
  requested_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS channel_refunds_requested_idx ON private.channel_refunds (requested_at);
ALTER TABLE private.channel_refunds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.channel_refunds FROM PUBLIC, anon, authenticated;

-- ── 1. 管理员确认后留下记录；拒绝时返回 {ok:false, reason}，没有任何改动 ──
-- p_cents 是管理员在页面上看到并确认的金额，只用来核对；实际退多少由订单算
CREATE OR REPLACE FUNCTION public.admin_refund_begin(p_op_id text, p_order_id text, p_cents integer, p_note text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_o      orders%ROWTYPE;
  v_before integer;
  v_left   integer;
  v_no     text;
  v_note   text := btrim(coalesce(p_note, ''));
  v_count  integer;
  v_sum    bigint;
BEGIN
  IF length(coalesce(p_op_id, '')) < 16 OR v_note = '' OR length(v_note) > 200 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
  END IF;

  -- 与 admin_write 同一把锁：上限不会被并发绕过
  PERFORM pg_advisory_xact_lock(hashtext('admin-write'));

  SELECT * INTO v_o FROM orders WHERE id = p_order_id AND channel IN ('wechat', 'alipay') FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'order_not_found'); END IF;
  IF v_o.status = 'refunded' THEN RETURN jsonb_build_object('ok', false, 'reason', 'already_refunded'); END IF;
  IF v_o.status <> 'paid' THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_paid'); END IF;
  v_before := coalesce(v_o.refunded_cents, 0);
  v_left := v_o.amount_cents - v_before;
  IF v_left <= 0 OR p_cents IS DISTINCT FROM v_left THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'refund_amount_changed');
  END IF;
  v_no := 'RF_' || v_o.id || CASE WHEN v_before > 0 THEN '_' || v_before ELSE '' END;

  IF (SELECT count(*) FROM audit_log WHERE created_at > now() - interval '1 day'
        AND action LIKE 'admin\_%' AND detail->>'via' = 'online') >= 30 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'daily_limit');
  END IF;
  -- 没确认结果的也占名额；重试同一笔不重复占
  SELECT count(*), coalesce(sum(cents), 0) INTO v_count, v_sum FROM private.channel_refunds
   WHERE requested_at > now() - interval '1 day' AND refund_no <> v_no;
  IF v_count >= 5 THEN RETURN jsonb_build_object('ok', false, 'reason', 'refund_daily_count'); END IF;
  IF v_sum + v_left > 30000 THEN RETURN jsonb_build_object('ok', false, 'reason', 'refund_daily_amount'); END IF;

  INSERT INTO private.channel_refunds (refund_no, order_id, cents, refunded_before, note, op_id)
  VALUES (v_no, v_o.id, v_left, v_before, v_note, p_op_id)
  ON CONFLICT (refund_no) DO UPDATE SET op_id = EXCLUDED.op_id, note = EXCLUDED.note, requested_at = now();
  RETURN jsonb_build_object('ok', true, 'refund_no', v_no);
END;
$$;

-- ── 2. pay 取要退的那一笔：必须有刚确认过（15 分钟内）且还没办完的记录 ──
CREATE OR REPLACE FUNCTION public.admin_refund_target(p_refund_no text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object('refund_no', r.refund_no, 'order_id', o.id, 'channel', o.channel,
           'channel_order_id', o.channel_order_id, 'cents', r.cents, 'total_cents', o.amount_cents, 'note', r.note)
    FROM private.channel_refunds r JOIN orders o ON o.id = r.order_id
   WHERE r.refund_no = p_refund_no AND r.state = 'pending' AND r.requested_at > now() - interval '15 minutes'
     AND o.status = 'paid' AND o.channel IN ('wechat', 'alipay') AND coalesce(o.refunded_cents, 0) = r.refunded_before;
$$;

-- ── 3. 渠道确认退成后登记：扣会员与审计同一事务，重复调用只生效一次 ──
CREATE OR REPLACE FUNCTION public.admin_refund_finish(p_refund_no text, p_refund_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rec private.channel_refunds%ROWTYPE;
  v_uid text;
  v_ref jsonb;
  v_r   jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('admin-write'));
  SELECT * INTO v_rec FROM private.channel_refunds WHERE refund_no = p_refund_no FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'order_not_found'); END IF;
  IF v_rec.state = 'done' THEN
    RETURN coalesce(admin_op_result(v_rec.op_id), jsonb_build_object('ok', false, 'reason', 'already_refunded'));
  END IF;

  v_ref := jsonb_build_object('note', v_rec.note, 'out_refund_no', v_rec.refund_no, 'refund_id', coalesce(p_refund_id, ''));
  v_r := mark_order_refunded(v_rec.order_id, v_rec.cents, jsonb_build_object('operator', 'admin') || v_ref);
  IF (v_r->>'ok')::boolean IS NOT TRUE THEN RETURN v_r; END IF;
  UPDATE private.channel_refunds SET state = 'done' WHERE refund_no = p_refund_no;

  SELECT user_id INTO v_uid FROM orders WHERE id = v_rec.order_id;
  PERFORM fn_audit_write('admin_refund', v_uid, 'order', v_rec.order_id, NULL,
    v_r || v_ref || jsonb_build_object('cents', v_rec.cents, 'op_id', v_rec.op_id, 'via', 'online'));
  RETURN admin_op_result(v_rec.op_id);
END;
$$;

-- ── 4. 某个用户还没确认结果的退款，用户详情里提醒 ──
CREATE OR REPLACE FUNCTION public.admin_refund_pending(p_uid text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('order_id', o.id, 'cents', r.cents, 'at', r.requested_at) ORDER BY r.requested_at DESC), '[]'::jsonb)
    FROM private.channel_refunds r JOIN orders o ON o.id = r.order_id
   WHERE o.user_id = p_uid AND r.state = 'pending' AND o.status = 'paid' AND coalesce(o.refunded_cents, 0) = r.refunded_before;
$$;

-- 新函数默认 PUBLIC 可执行，必须同批收回
REVOKE ALL ON FUNCTION public.admin_refund_begin(text, text, integer, text), public.admin_refund_target(text),
  public.admin_refund_finish(text, text), public.admin_refund_pending(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_refund_begin(text, text, integer, text), public.admin_refund_target(text),
  public.admin_refund_finish(text, text), public.admin_refund_pending(text) TO service_role;

COMMIT;

SELECT pg_notify('pgrst', 'reload schema');
