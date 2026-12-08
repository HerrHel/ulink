-- HTTP 入口层总账审计（2026-12-08）第 4 批 / 共 4 批：深度解析失败退额按「提交时登记的键」精确退还
--
-- 问题（extract-video refundDeepQuota）：异步任务失败在轮询时才发现，函数按「今天、昨天」依次调
-- refund_deep_quota。但 refund_deep_quota 先 INSERT job_id 再减计数、且无论有没有减到都返回 true：
--   - 第一次（今天的键）就把 job_id 记为已退并返回 true，循环结束 —— 昨天提交的任务**永远退不到昨天**；
--   - 今天恰好也用过深度解析时，退到的是**今天**的计数：昨天白扣、今天白送。
-- 另：轮询退额只按调用者 uid + job_id，任何登录用户拿到别人的失败 job_id 都能给自己退一次。
--
-- 修复：提交成功时登记 (job_id, uid, quota_key, refunded=false)；失败时 refund_deep_quota_job 只认
-- 「本人提交过的 job」，精确减登记的键，一次性。旧 refund_deep_quota 保留给同步失败路径（调用方给的
-- 就是刚扣过的精确键）；对已登记的 job 它会因主键冲突返回 false，不会二次退。
-- 存量行（旧逻辑写入的都是「已退」记录）refunded 默认 true。

BEGIN;

ALTER TABLE private.deep_quota_refunds ADD COLUMN IF NOT EXISTS quota_key text;
ALTER TABLE private.deep_quota_refunds ADD COLUMN IF NOT EXISTS refunded boolean NOT NULL DEFAULT true;

/** 深度任务提交成功后登记扣额键（幂等；同 job_id 重复登记无副作用） */
CREATE OR REPLACE FUNCTION public.register_deep_quota_job(p_uid text, p_job_id text, p_key text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = private, public
AS $$
  WITH ins AS (
    INSERT INTO private.deep_quota_refunds (job_id, uid, quota_key, refunded)
    SELECT p_job_id, p_uid, p_key, false
     WHERE coalesce(p_uid, '') <> '' AND coalesce(p_job_id, '') <> '' AND coalesce(p_key, '') <> ''
    ON CONFLICT (job_id) DO NOTHING
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM ins)
$$;

/**
 * 登记过的深度任务失败退额：只认提交者本人、只退一次、只减登记的那个键。
 * 返回 {found, refunded}：found=false 表示该 job 没登记（旧版本提交 / 他人 job），调用方自行降级。
 */
CREATE OR REPLACE FUNCTION public.refund_deep_quota_job(p_uid text, p_job_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = private, public
AS $$
DECLARE v_key text; v_found boolean;
BEGIN
  SELECT true INTO v_found FROM private.deep_quota_refunds
   WHERE job_id = p_job_id AND uid = p_uid AND quota_key IS NOT NULL;
  IF v_found IS NULL THEN
    RETURN jsonb_build_object('found', false, 'refunded', false);
  END IF;
  UPDATE private.deep_quota_refunds SET refunded = true
   WHERE job_id = p_job_id AND uid = p_uid AND refunded = false
  RETURNING quota_key INTO v_key;
  IF v_key IS NULL THEN
    RETURN jsonb_build_object('found', true, 'refunded', false);
  END IF;
  UPDATE private.rate_limit_counters SET count = GREATEST(count - 1, 0)
   WHERE key = v_key AND count > 0;
  RETURN jsonb_build_object('found', true, 'refunded', true);
END;
$$;

REVOKE ALL ON FUNCTION public.register_deep_quota_job(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_deep_quota_job(text, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.refund_deep_quota_job(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refund_deep_quota_job(text, text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
