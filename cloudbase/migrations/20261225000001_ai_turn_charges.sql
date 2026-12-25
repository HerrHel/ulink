-- AI 按「一次提问」计次改为库内登记（2026-12-25）
--
-- 问题：同一次提问的多个请求只应扣一次，但「已扣过」原先只记在 mimo-chat 单个实例的内存里。
-- 并发请求被分到不同实例时各扣一次（线上实测：批量补齐 300 条、6 个请求，扣了 3 次）。
--
-- 改为 charge_ai_turn 一次完成「查是否已扣 → 扣次 → 登记」，同一提问用事务级咨询锁串行。
--   * 一次扣费最多覆盖 6 个请求、10 分钟内有效，超出重新扣（规则与原实现一致）。
--   * 扣费被拒不登记，同时到达的其它请求也各自被拒，不能搭便车。
--   * release_ai_turn：请求因服务端原因失败时调用。只有这次扣费覆盖的请求全部失败才退还，
--     避免「故意让扣费请求失败、其余请求照常成功」变成免费用。
-- 原 consume_ai_access / refund_ai_trial 等保留：ai-api 与尚未更新的函数实例仍在用。

BEGIN;

CREATE TABLE IF NOT EXISTS private.ai_turn_charges (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  uid        text NOT NULL,
  turn_id    text,
  tier       text NOT NULL CHECK (tier IN ('trial', 'pro')),
  used       integer NOT NULL DEFAULT 1,   -- 已覆盖的请求数
  live       integer NOT NULL DEFAULT 1,   -- 其中未失败的请求数，归零即退还
  day        text,                         -- PRO 扣在哪一天 / 哪个月，退还时原样带回
  month      text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_turn_charges_turn_idx ON private.ai_turn_charges (uid, turn_id, id DESC);
CREATE INDEX IF NOT EXISTS ai_turn_charges_created_idx ON private.ai_turn_charges (created_at);
REVOKE ALL ON private.ai_turn_charges FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.charge_ai_turn(p_uid text, p_turn_id text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE v_id bigint; v_tier text; v_access jsonb; v_daily jsonb;
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
  END IF;

  IF p_turn_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('ai-turn:' || p_uid || ':' || p_turn_id, 0));
    UPDATE private.ai_turn_charges SET used = used + 1, live = live + 1
     WHERE id = (SELECT id FROM private.ai_turn_charges
                  WHERE uid = p_uid AND turn_id = p_turn_id ORDER BY id DESC LIMIT 1)
       AND used < 6 AND created_at > now() - interval '10 minutes'
    RETURNING id, tier INTO v_id, v_tier;
    IF v_id IS NOT NULL THEN
      RETURN jsonb_build_object('ok', true, 'covered', true, 'tier', v_tier, 'charge_id', v_id::text);
    END IF;
  END IF;

  v_access := public.consume_ai_access(p_uid);
  IF (v_access ->> 'ok')::boolean IS NOT TRUE THEN RETURN v_access; END IF;
  v_tier := v_access ->> 'tier';

  IF v_tier = 'pro' THEN
    -- 每日 / 每月次数。计数故障时放行但不登记，与原实现一致（token 预扣另行 fail-closed）
    BEGIN
      v_daily := public.consume_daily_feature_quota(p_uid, 'ai.requests.daily', 'ai:req:');
    EXCEPTION WHEN OTHERS THEN
      RETURN v_access || jsonb_build_object('daily_error', SQLERRM);
    END;
    IF (v_daily ->> 'ok')::boolean IS NOT TRUE THEN
      RETURN v_daily || jsonb_build_object('ok', false, 'tier', 'pro', 'reason', 'quota_exceeded');
    END IF;
  END IF;

  INSERT INTO private.ai_turn_charges (uid, turn_id, tier, day, month)
  VALUES (p_uid, p_turn_id, v_tier, v_daily ->> 'day', v_daily ->> 'month')
  RETURNING id INTO v_id;

  -- 顺手清掉一天前的登记；SKIP LOCKED 避免并发清理互等
  DELETE FROM private.ai_turn_charges WHERE id IN (
    SELECT id FROM private.ai_turn_charges WHERE created_at < now() - interval '1 day'
     ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED);

  RETURN v_access || jsonb_build_object('covered', false, 'charge_id', v_id::text);
END;
$$;

-- 返回是否真的退还了次数
CREATE OR REPLACE FUNCTION public.release_ai_turn(p_uid text, p_charge_id text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE v private.ai_turn_charges;
BEGIN
  IF p_charge_id IS NULL OR p_charge_id !~ '^\d{1,18}$' THEN RETURN false; END IF;
  UPDATE private.ai_turn_charges SET live = live - 1
   WHERE id = p_charge_id::bigint AND uid = p_uid AND live > 0
  RETURNING * INTO v;
  IF v.id IS NULL OR v.live > 0 THEN RETURN false; END IF;
  -- 行锁一直持有到提交：同时到达的续轮要么先被覆盖（live > 0，不退），要么等到这行删除后重新扣
  DELETE FROM private.ai_turn_charges WHERE id = v.id;
  IF v.tier = 'trial' THEN
    PERFORM public.refund_ai_trial(p_uid);
  ELSE
    PERFORM public.refund_daily_feature_quota(p_uid, 'ai.requests.daily', v.day, v.month);
  END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.charge_ai_turn(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_ai_turn(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.charge_ai_turn(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_ai_turn(text, text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
