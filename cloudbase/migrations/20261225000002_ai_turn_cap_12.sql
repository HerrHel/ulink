-- 一次提问的扣费最多覆盖的请求数 6 → 12（2026-12-25）
--
-- 用户一句话由大模型转去做批量补齐时，对话（查询改写 1 + 主对话 1 + 续轮 4）与补齐（最多 6 批）
-- 现在共用同一个提问标识，合计最多 12 个请求；上限仍是 6 会在中途重新扣一次。
-- 除覆盖上限外与 20261225000001 逐字相同。

BEGIN;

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
       AND used < 12 AND created_at > now() - interval '10 minutes'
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

REVOKE ALL ON FUNCTION public.charge_ai_turn(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.charge_ai_turn(text, text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
