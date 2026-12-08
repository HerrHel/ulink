-- 组分享 key 解耦 3/4（背景见 20261208000005 文件头）：
--   ① guard_public_gid 换成最终版：不再把同 gid 的后来者改回不公开（各拿各的 key），保留封禁检查与 key 登记；
--   ② record_share_fork / get_my_share_stats 的组分享归属改认登记表；
--   ③ 新增 get_my_group_share_keys() 供前端拼链接。
-- 依赖 000006（取数已切到登记表，放开撞号后旧链接也不会被他人同 gid 组顶替）。
-- 幂等：CREATE OR REPLACE / DROP TRIGGER IF EXISTS。

BEGIN;

-- ── 4. 触发器：变成公开时登记 key；user_id 迁移（旧身份认领）时带走 key ──
CREATE OR REPLACE FUNCTION public.guard_public_gid()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  -- 行被搬到另一个账号名下（claim_legacy_identity）：key 随行走，链接不断
  IF TG_OP = 'UPDATE' AND OLD.user_id IS DISTINCT FROM NEW.user_id THEN
    IF EXISTS (SELECT 1 FROM public.group_share_keys WHERE user_id = NEW.user_id AND group_id = OLD.id) THEN
      -- 新账号名下已有同组 id 的 key：旧 key 作墓碑，不再解析到任何人
      UPDATE public.group_share_keys SET user_id = NULL, group_id = NULL
       WHERE user_id = OLD.user_id AND group_id = OLD.id;
    ELSE
      UPDATE public.group_share_keys SET user_id = NEW.user_id
       WHERE user_id = OLD.user_id AND group_id = OLD.id;
    END IF;
  END IF;

  -- 变成公开（新建即公开、false→true、从回收站恢复、改 id）：确保有 key。
  -- 不再因「同 gid 已被他人公开」而改回不公开——key 全库唯一，两人各拿各的链接。
  IF NEW.is_public IS TRUE AND NEW.deleted_at IS NULL AND (
       TG_OP = 'INSERT'
       OR OLD.is_public IS NOT TRUE
       OR OLD.deleted_at IS NOT NULL
       OR OLD.id IS DISTINCT FROM NEW.id
       OR OLD.user_id IS DISTINCT FROM NEW.user_id
     ) THEN
    -- 被封账号不得开启公开分享（20261201000006，审计 F-04；逐字保留：静默改回 false，不打断批量同步）
    IF EXISTS (
      SELECT 1 FROM public.user_security s
       WHERE s.user_id = NEW.user_id AND s.banned_until IS NOT NULL AND s.banned_until > now()
    ) THEN
      NEW.is_public := false;
      RETURN NEW;
    END IF;
    PERFORM public._group_share_key_ensure(NEW.user_id, NEW.id);
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_public_gid() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_sibling_groups_public_gid_guard ON public.sibling_groups;
CREATE TRIGGER trg_sibling_groups_public_gid_guard
  BEFORE INSERT OR UPDATE OF is_public, deleted_at, id, user_id ON public.sibling_groups
  FOR EACH ROW EXECUTE FUNCTION public.guard_public_gid();

-- ── 7. 统计：fork 只对仍公开的 key 计数；分享者按登记归属看统计 ──
CREATE OR REPLACE FUNCTION public.record_share_fork(p_kind TEXT, p_share_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_uid TEXT := auth.uid();
BEGIN
  IF v_uid IS NULL OR length(v_uid) = 0 THEN RETURN false; END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('g', 'c') THEN RETURN false; END IF;
  IF p_share_id IS NULL OR p_share_id !~ '^[A-Za-z0-9_-]{2,64}$' THEN RETURN false; END IF;

  IF p_kind = 'g' THEN
    IF NOT EXISTS (SELECT 1 FROM public._resolve_group_share(p_share_id) WHERE r_user_id IS NOT NULL) THEN
      RETURN false;
    END IF;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM public.public_category_shares WHERE id = p_share_id) THEN
      RETURN false;
    END IF;
  END IF;

  IF public.consume_rate_limit('share-fork:' || v_uid, 30, 3600) IS NOT TRUE THEN
    RETURN false;
  END IF;

  PERFORM public.record_share_event(p_kind, p_share_id, 'fork', 'app');
  RETURN true;
END;
$$;

-- 组分享归属按登记表：key 永久属于登记人，取消公开后主人仍能看到历史统计，他人永远看不到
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
            SELECT 1 FROM public.group_share_keys k
             WHERE k.share_key = s.share_id AND k.user_id = v_uid))
         OR
         (s.share_kind = 'c' AND EXISTS (
            SELECT 1 FROM public.public_category_shares c WHERE c.id = s.share_id AND c.user_id = v_uid))
       )
     GROUP BY s.share_kind, s.share_id, s.event;
END;
$function$;

-- ── 8. 前端取本人各组的分享 key（拼 /s/<key> 链接） ──
CREATE OR REPLACE FUNCTION public.get_my_group_share_keys()
 RETURNS TABLE(group_id text, share_key text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid TEXT := auth.uid();
BEGIN
  IF v_uid IS NULL OR length(v_uid) = 0 THEN RETURN; END IF;
  RETURN QUERY
    SELECT k.group_id, k.share_key FROM public.group_share_keys k WHERE k.user_id = v_uid;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_my_group_share_keys() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_group_share_keys() TO authenticated, service_role;

COMMIT;
