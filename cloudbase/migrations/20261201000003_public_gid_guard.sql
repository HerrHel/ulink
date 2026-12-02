-- 数据库总账审计修复 2/3（2026-12-01，docs/DB_AUDIT_20261201.md F-02）：组分享 gid 跨租户碰撞
--
-- 027 把 sibling_groups 主键改成 (user_id, id) 后 id 不再全局唯一，但分享链路只按 gid 定位：
-- 他人在自己名下建同 id 的公开组即可劫持 /s/<gid>（get_public_group 返回他人内容）、读到分享统计。
-- 种子组「上手指南」是全库固定 id sg_welcome，所以**不能**加唯一索引（第二个分享者 23505、整批同步失败）。
-- 本文件：
--   ② 存量清理：同 gid 多个公开行只保留 created_at 最早的一行（trg_share_audit 记 share_off）；
--   ① 不变量触发器 guard_public_gid：同 gid 已被他人公开时把本次公开静默改回 false
--      （不抛错，免得普通同步批量 upsert 整批失败），按 gid 取咨询锁串行化并发公开；
--   ③ get_share_secret 确定性选行（与 3/3 的取数函数规则一致：验密行 = 取数行）；
--   ④ get_my_share_stats 组分享归属只认当前公开且未删除的行。
-- 幂等：CREATE OR REPLACE / DROP TRIGGER IF EXISTS；清理重复执行无副作用。

BEGIN;

-- ② 存量清理：同一 gid 多个公开行时只保留最早的一行
WITH ranked AS (
  SELECT user_id, id,
         row_number() OVER (PARTITION BY id ORDER BY created_at ASC NULLS LAST, user_id ASC) AS rn
    FROM public.sibling_groups
   WHERE is_public = true AND deleted_at IS NULL
)
UPDATE public.sibling_groups s
   SET is_public = false
  FROM ranked r
 WHERE s.user_id = r.user_id AND s.id = r.id AND r.rn > 1;

-- ① 不变量触发器：同一 gid 至多一个公开（未删除）行
CREATE OR REPLACE FUNCTION public.guard_public_gid()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER            -- 需看到他人行（调用者受 RLS 约束只看得到自己的）
 SET search_path TO 'public'
AS $function$
BEGIN
  -- 只在「变成公开」时检查：新建即公开、false→true、从回收站恢复、改 id
  IF NEW.is_public IS TRUE AND NEW.deleted_at IS NULL AND (
       TG_OP = 'INSERT'
       OR OLD.is_public IS NOT TRUE
       OR OLD.deleted_at IS NOT NULL
       OR OLD.id IS DISTINCT FROM NEW.id
     ) THEN
    -- 串行化同一 gid 的并发公开：后到者在锁释放后用新快照看到先到者已提交的行
    PERFORM pg_advisory_xact_lock(hashtext('public-gid:' || NEW.id));
    IF EXISTS (
      SELECT 1 FROM public.sibling_groups o
       WHERE o.id = NEW.id
         AND o.user_id IS DISTINCT FROM NEW.user_id
         AND o.is_public = true
         AND o.deleted_at IS NULL
    ) THEN
      -- 不抛错：普通同步批量 upsert 也会带 is_public，抛错会让整批推送失败
      NEW.is_public := false;
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_public_gid() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_sibling_groups_public_gid_guard ON public.sibling_groups;
CREATE TRIGGER trg_sibling_groups_public_gid_guard
  BEFORE INSERT OR UPDATE OF is_public, deleted_at, id ON public.sibling_groups
  FOR EACH ROW EXECUTE FUNCTION public.guard_public_gid();

-- ③ 按 gid 取数的三个函数：确定性选行（与 ② 的保留规则一致）
CREATE OR REPLACE FUNCTION public.get_share_secret(p_gid text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_hash text;
  v_found boolean;
BEGIN
  IF p_gid IS NULL OR length(trim(p_gid)) = 0 THEN
    RETURN NULL;
  END IF;

  SELECT sg.share_password_hash
    INTO v_hash
    FROM sibling_groups sg
   WHERE sg.id = p_gid
     AND sg.is_public = true
     AND sg.deleted_at IS NULL
   ORDER BY sg.created_at ASC NULLS LAST, sg.user_id ASC
   LIMIT 1;

  v_found := FOUND;
  IF NOT v_found THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'has_password', (v_hash IS NOT NULL AND length(trim(v_hash)) > 0),
    'password_hash', v_hash
  );
END;
$function$;

-- ④ 分享统计归属：组分享只认当前公开且未删除的那一行（不变量保证唯一）
CREATE OR REPLACE FUNCTION public.get_my_share_stats(p_days integer DEFAULT 30)
 RETURNS TABLE(share_kind text, share_id text, event text, total bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'private'
AS $function$
DECLARE
  v_uid TEXT := auth.uid();
  v_days INTEGER := LEAST(GREATEST(coalesce(p_days, 30), 1), 365);
BEGIN
  IF v_uid IS NULL OR length(v_uid) = 0 THEN RETURN; END IF;
  RETURN QUERY
    SELECT s.share_kind, s.share_id, s.event, sum(s.count)::BIGINT
      FROM private.share_stats_daily s
     WHERE s.day >= (now() AT TIME ZONE 'Asia/Shanghai')::date - v_days
       AND (
         (s.share_kind = 'g' AND EXISTS (
            SELECT 1 FROM public.sibling_groups g
             WHERE g.id = s.share_id AND g.user_id = v_uid
               AND g.is_public = true AND g.deleted_at IS NULL))
         OR
         (s.share_kind = 'c' AND EXISTS (
            SELECT 1 FROM public.public_category_shares c WHERE c.id = s.share_id AND c.user_id = v_uid))
       )
     GROUP BY s.share_kind, s.share_id, s.event;
END;
$function$;

COMMIT;
