-- 一次扣费只含一个主提问（2026-12-26）
--
-- 原规则：同一提问标识 10 分钟内最多覆盖 12 个请求，不看内容。标识由客户端给，不能单凭它放行。
-- 改为 mimo-chat 按请求内容归类后传入 p_kind，分别限量：
--   question 主提问 1 个（p_fp 为内容指纹；网络重试内容不变，最多 3 次）
--   followup 工具续轮 4 个；helper 查询改写 1 + 批量补齐 / 整理 6 = 7 个
-- 超出的按新提问重新扣。失败的请求把对应名额还回，重试不会多扣。
-- p_kind 为空时沿用旧规则：迁移先上线、函数后部署的间隙里旧函数仍可用。
-- 其余与 20261225000001 / 20261225000002 逐字相同。

BEGIN;

ALTER TABLE private.ai_turn_charges
  ADD COLUMN IF NOT EXISTS q_fp text,
  ADD COLUMN IF NOT EXISTS questions integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS followups integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS helpers integer NOT NULL DEFAULT 0;

-- 参数变多必须先删旧签名，否则两个重载并存、按名调用有歧义
DROP FUNCTION IF EXISTS public.charge_ai_turn(text, text);
DROP FUNCTION IF EXISTS public.release_ai_turn(text, text);

CREATE FUNCTION public.charge_ai_turn(
  p_uid text, p_turn_id text DEFAULT NULL, p_kind text DEFAULT NULL, p_fp text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE v_id bigint; v_tier text; v_access jsonb; v_daily jsonb;
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
  END IF;

  IF p_turn_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('ai-turn:' || p_uid || ':' || p_turn_id, 0));
    UPDATE private.ai_turn_charges SET used = used + 1, live = live + 1,
           q_fp = CASE WHEN p_kind = 'question' THEN p_fp ELSE q_fp END,
           questions = questions + (p_kind IS NOT DISTINCT FROM 'question')::int,
           followups = followups + (p_kind IS NOT DISTINCT FROM 'followup')::int,
           helpers   = helpers   + (p_kind IS NOT DISTINCT FROM 'helper')::int
     WHERE id = (SELECT id FROM private.ai_turn_charges
                  WHERE uid = p_uid AND turn_id = p_turn_id ORDER BY id DESC LIMIT 1)
       AND used < 12 AND created_at > now() - interval '10 minutes'
       AND CASE p_kind
             WHEN 'question' THEN questions = 0 OR (q_fp = p_fp AND questions < 3)
             WHEN 'followup' THEN followups < 4
             WHEN 'helper'   THEN helpers < 7
             ELSE p_kind IS NULL
           END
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

  INSERT INTO private.ai_turn_charges (uid, turn_id, tier, day, month, q_fp, questions, followups, helpers)
  VALUES (p_uid, p_turn_id, v_tier, v_daily ->> 'day', v_daily ->> 'month',
          CASE WHEN p_kind = 'question' THEN p_fp END,
          (p_kind IS NOT DISTINCT FROM 'question')::int,
          (p_kind IS NOT DISTINCT FROM 'followup')::int,
          (p_kind IS NOT DISTINCT FROM 'helper')::int)
  RETURNING id INTO v_id;

  -- 顺手清掉一天前的登记；SKIP LOCKED 避免并发清理互等
  DELETE FROM private.ai_turn_charges WHERE id IN (
    SELECT id FROM private.ai_turn_charges WHERE created_at < now() - interval '1 day'
     ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED);

  RETURN v_access || jsonb_build_object('covered', false, 'charge_id', v_id::text);
END;
$$;

CREATE FUNCTION public.release_ai_turn(p_uid text, p_charge_id text, p_kind text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE v private.ai_turn_charges;
BEGIN
  IF p_charge_id IS NULL OR p_charge_id !~ '^\d{1,18}$' THEN RETURN false; END IF;
  UPDATE private.ai_turn_charges SET live = live - 1,
         questions = greatest(questions - (p_kind IS NOT DISTINCT FROM 'question')::int, 0),
         followups = greatest(followups - (p_kind IS NOT DISTINCT FROM 'followup')::int, 0),
         helpers   = greatest(helpers   - (p_kind IS NOT DISTINCT FROM 'helper')::int, 0)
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

REVOKE ALL ON FUNCTION public.charge_ai_turn(text, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_ai_turn(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.charge_ai_turn(text, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_ai_turn(text, text, text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
