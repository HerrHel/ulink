-- 数据库总账审计修复（2026-12-01，docs/DB_AUDIT_20261201.md F-04 / F-11 / F-12）
--
-- F-04 封禁只拦了 RPC：RLS 允许属主直接 UPDATE sibling_groups SET is_public = true、
--      直接 INSERT public_category_shares，被封账号照样开公开分享。
--      → guard_public_gid（20261201000003）在「变成公开」时追加封禁检查：被封则静默改回 false
--        （与 gid 冲突同一策略：不抛错，不打断批量同步）；
--      → public_category_shares 加 BEFORE INSERT 触发器：被封直接抛错（该表只有分享入口会写）。
-- F-11 分享审计只挂 UPDATE：新建即公开（同步时直接 INSERT is_public=true）不留 share_on。
--      → trg_share_audit 同时挂 INSERT（以 guard 修正后的最终 NEW 为准）。
-- F-12 fn_assert_not_banned(p_uid) 对 authenticated 开放，任何登录用户可探测他人封禁状态及到期时间。
--      开放它只是因为 upsert_public_category_share 是 SECURITY INVOKER、要在调用者身份下调用它。
--      → upsert_public_category_share 改 SECURITY DEFINER（身份仍只取 auth.uid()，只写调用者自己的行），
--        随后收回 authenticated 对 fn_assert_not_banned 与 legacy_identity_status（暴露全局迁移统计）的 EXECUTE。

BEGIN;

-- ── F-04：组公开时的封禁检查（在 gid 冲突检查之外追加） ──
CREATE OR REPLACE FUNCTION public.guard_public_gid()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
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
    -- 被封账号不得开启公开分享（20261201000006，审计 F-04）
    IF EXISTS (
      SELECT 1 FROM public.user_security s
       WHERE s.user_id = NEW.user_id AND s.banned_until IS NOT NULL AND s.banned_until > now()
    ) THEN
      NEW.is_public := false;
      RETURN NEW;
    END IF;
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

-- ── F-04：分类分享直写入口的封禁检查 ──
CREATE OR REPLACE FUNCTION public.guard_category_share_ban()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER            -- 需执行已对 authenticated 收回的 fn_assert_not_banned
 SET search_path TO 'public'
AS $function$
BEGIN
  PERFORM public.fn_assert_not_banned(NEW.user_id);
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_category_share_ban() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_public_category_shares_ban_guard ON public.public_category_shares;
CREATE TRIGGER trg_public_category_shares_ban_guard
  BEFORE INSERT ON public.public_category_shares
  FOR EACH ROW EXECUTE FUNCTION public.guard_category_share_ban();

-- ── F-11：分享审计覆盖 INSERT ──
CREATE OR REPLACE FUNCTION public.trg_share_audit()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.is_public IS TRUE THEN
      PERFORM public.fn_audit_write('share_on', NEW.user_id, 'group', NEW.id, NULL,
        jsonb_build_object('has_password', NEW.share_password_hash IS NOT NULL, 'via', 'insert'));
    END IF;
  ELSIF NEW.is_public IS DISTINCT FROM OLD.is_public THEN
    PERFORM public.fn_audit_write(
      CASE WHEN NEW.is_public THEN 'share_on' ELSE 'share_off' END,
      NEW.user_id, 'group', NEW.id, NULL,
      jsonb_build_object('has_password', NEW.share_password_hash IS NOT NULL));
  ELSIF NEW.share_password_hash IS DISTINCT FROM OLD.share_password_hash THEN
    PERFORM public.fn_audit_write('share_password_set', NEW.user_id, 'group', NEW.id, NULL,
      jsonb_build_object('has_password', NEW.share_password_hash IS NOT NULL));
  END IF;
  RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS audit_share_state ON public.sibling_groups;
CREATE TRIGGER audit_share_state
  AFTER INSERT OR UPDATE ON public.sibling_groups
  FOR EACH ROW EXECUTE FUNCTION public.trg_share_audit();

-- ── F-12：upsert_public_category_share 改定义者，收回探测口 ──
CREATE OR REPLACE FUNCTION public.upsert_public_category_share(p_category_id text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid text := auth.uid();
  v_id text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN NULL;
  END IF;
  -- 封禁校验：被封禁账号不得开启新的公开分享
  PERFORM public.fn_assert_not_banned(v_uid);
  IF p_category_id IS NULL OR length(trim(p_category_id)) = 0 THEN
    RETURN NULL;
  END IF;

  -- 定义者身份绕过 RLS：归属只取 auth.uid()，ON CONFLICT 目标含 user_id，只会写调用者自己的行
  INSERT INTO public_category_shares (id, user_id, category_id)
  VALUES ('cat_' || substring(gen_random_uuid()::text FROM 1 FOR 20), v_uid, p_category_id)
  ON CONFLICT (user_id, category_id)
  DO UPDATE SET updated_at = now()
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.upsert_public_category_share(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_public_category_share(text) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.fn_assert_not_banned(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_assert_not_banned(text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.legacy_identity_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.legacy_identity_status() TO service_role;

COMMIT;
