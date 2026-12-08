-- HTTP 入口层总账审计（2026-12-08）第 3 批 / 共 4 批：每日 / 每月功能额度「扣在哪天，就退回哪天」
--
-- 问题：consume_daily_feature_quota 扣的是「扣减那一刻」的账号时区日期键，refund_daily_feature_quota
-- 却在「退还那一刻」重新算 _quota_today / _quota_month。请求跨过本地零点（23:59:59 扣、上游 115s 后
-- 失败于 00:01:54 退）时：
--   - 退到了**新一天**的键上：昨天的扣减永远不退，今天平白多一次（count>0 时）或退空（count=0 时）；
--   - 月末同理，ai.requests.monthly 退到下个月。
-- 时区 pending 恰好在请求中途生效时，同样会退错键。
--
-- 修复：
--   1. consume_daily_feature_quota 一次性算定 day / month 并在返回值里带回（ok 与拒绝分支都带）；
--   2. refund_daily_feature_quota 新增可选 p_day / p_month：调用方原样回传 consume 给的值即精确退还；
--      不传时沿用旧行为（按当前时刻），兼容未升级的云函数。参数做格式校验，只接受 YYYY-MM-DD / YYYY-MM。
-- 签名变化：DROP 旧的 (text, text) 再建 (text, text, text DEFAULT NULL, text DEFAULT NULL)；
--   PostgREST 按命名参数调用，旧调用方只传 p_uid / p_feature 时自动落到新函数（默认值）。

BEGIN;

CREATE OR REPLACE FUNCTION public.consume_daily_feature_quota(
  p_uid text, p_feature text, p_key_prefix text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE
  v_ent jsonb; v_features jsonb; v_limit integer; v_key text; v_ok boolean;
  v_month_limit integer; v_month_key text; v_day text; v_month text;
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0
     OR p_feature NOT IN ('ai.tokens.monthly', 'video.deep.daily', 'video.extract.daily', 'ai.requests.daily', 'linkcheck.daily') THEN
    RETURN jsonb_build_object('ok', false, 'limited', true, 'reason', 'bad_args');
  END IF;
  v_ent := public.resolve_entitlement(p_uid);
  IF v_ent IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'limited', true, 'reason', 'no_entitlement');
  END IF;
  IF coalesce(v_ent->>'status', '') IN ('expired', 'refunded') THEN
    SELECT features INTO v_features FROM public.plans WHERE id = 'free';
    IF v_features IS NULL THEN v_features := v_ent->'features'; END IF;
  ELSE
    v_features := v_ent->'features';
  END IF;
  v_limit := (v_features ->> p_feature)::int;
  IF v_limit IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'limited', true, 'reason', 'feature_not_configured');
  END IF;
  IF v_limit <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'limited', true, 'limit', 0);
  END IF;

  -- 日期 / 月份键只算一次，并回传给调用方：退还时原样带回，跨零点也退到同一个键
  v_day := public._quota_today(p_uid);
  v_month := public._quota_month(p_uid);
  v_key := 'feature:' || p_feature || ':' || p_uid || ':' || v_day;
  v_ok := public.consume_rate_limit(v_key, v_limit, 90000);
  IF v_ok IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'limited', true, 'limit', v_limit, 'scope', 'daily',
                              'day', v_day, 'month', v_month);
  END IF;

  IF p_feature = 'ai.requests.daily' THEN
    v_month_limit := (v_features ->> 'ai.requests.monthly')::int;
    IF v_month_limit IS NOT NULL AND v_month_limit > 0 THEN
      v_month_key := 'feature:ai.requests.monthly:' || p_uid || ':' || v_month;
      IF public.consume_rate_limit(v_month_key, v_month_limit, 2764800) IS NOT TRUE THEN
        UPDATE private.rate_limit_counters SET count = GREATEST(count - 1, 0)
         WHERE key = v_key AND count > 0;
        UPDATE private.rate_limit_counters SET count = GREATEST(count - 1, 0)
         WHERE key = v_month_key AND count > v_month_limit;
        RETURN jsonb_build_object('ok', false, 'limited', true, 'limit', v_month_limit, 'scope', 'monthly',
                                  'day', v_day, 'month', v_month);
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object('ok', true, 'limited', true, 'limit', v_limit, 'day', v_day, 'month', v_month);
END;
$$;

DROP FUNCTION IF EXISTS public.refund_daily_feature_quota(text, text);

CREATE OR REPLACE FUNCTION public.refund_daily_feature_quota(
  p_uid text, p_feature text, p_day text DEFAULT NULL, p_month text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = private, public
AS $$
DECLARE v_key text; v_updated integer; v_day text; v_month text;
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0
     OR p_feature NOT IN ('ai.tokens.monthly', 'video.deep.daily', 'video.extract.daily', 'ai.requests.daily', 'linkcheck.daily') THEN
    RETURN false;
  END IF;
  IF p_day IS NOT NULL AND p_day !~ '^\d{4}-\d{2}-\d{2}$' THEN RETURN false; END IF;
  IF p_month IS NOT NULL AND p_month !~ '^\d{4}-\d{2}$' THEN RETURN false; END IF;
  v_day := coalesce(p_day, public._quota_today(p_uid));
  -- 只给了日期没给月份：月份取该日期所在月（与 consume 时的 v_month 必然一致）
  v_month := coalesce(p_month, CASE WHEN p_day IS NOT NULL THEN left(p_day, 7) END, public._quota_month(p_uid));

  v_key := 'feature:' || p_feature || ':' || p_uid || ':' || v_day;
  UPDATE private.rate_limit_counters
     SET count = GREATEST(count - 1, 0)
   WHERE key = v_key AND count > 0;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated > 0 AND p_feature = 'ai.requests.daily' THEN
    UPDATE private.rate_limit_counters
       SET count = GREATEST(count - 1, 0)
     WHERE key = 'feature:ai.requests.monthly:' || p_uid || ':' || v_month
       AND count > 0;
  END IF;
  RETURN v_updated > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_daily_feature_quota(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_daily_feature_quota(text, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.refund_daily_feature_quota(text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refund_daily_feature_quota(text, text, text, text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
