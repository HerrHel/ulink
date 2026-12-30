-- 开放 API / 远程 MCP 第二阶段：新增书签、追加备注（kb:write）
--
-- 边界（docs/OPEN_API.md）：
-- - 只能新增，不能改写或删除已有内容；不碰账号、密码、笔记组与私密空间。
-- - 写权限只在创建令牌时单独授予，既有令牌一律保持只读。
-- - 写入函数自己再核对一次令牌（归属、有效期、kb:write），不只靠云函数判断。
-- - 每账号每天 200 次写入（api.writes.daily 可在权益里覆盖），与每日调用次数分开计。
-- - 写入即普通云端行：updated_at / updated_at_num 照常推进，各设备按增量同步取回、按字段合并。
-- 先执行本文件，再部署 kb-api，最后发站点。旧站点仍按两个参数创建令牌，得到只读令牌。

BEGIN;

-- 参数变了必须先删旧签名，否则按名传参会在两个重载之间产生歧义
DROP FUNCTION IF EXISTS public.create_my_api_token(text, integer);
CREATE OR REPLACE FUNCTION public.create_my_api_token(p_label text DEFAULT '', p_days integer DEFAULT 90, p_write boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE
  v_uid text := auth.uid();
  v_f jsonb; v_max integer; v_active integer;
  v_token text; v_id uuid; v_exp timestamptz; v_scopes text[];
BEGIN
  IF v_uid IS NULL OR length(v_uid) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'login_required');
  END IF;
  IF private.is_banned(v_uid) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'banned');
  END IF;
  v_f := private._api_features(v_uid);
  IF coalesce((v_f->>'api.access')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_entitled');
  END IF;
  IF p_days NOT IN (30, 90, 365) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_days');
  END IF;
  v_max := coalesce((v_f->>'api.tokens.max')::int, 0);
  -- 串行化同一账号的并发创建，避免同时创建越过上限
  PERFORM pg_advisory_xact_lock(hashtext('api_tokens:' || v_uid));
  SELECT count(*) INTO v_active FROM private.api_tokens
   WHERE user_id = v_uid AND revoked_at IS NULL AND expires_at > now();
  IF v_active >= v_max THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'too_many_tokens', 'max', v_max);
  END IF;

  -- ulk_ + 64 位十六进制（两个 v4 UUID 拼接，约 244 位随机）
  v_token := 'ulk_' || replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_exp := now() + make_interval(days => p_days);
  v_scopes := CASE WHEN p_write IS TRUE THEN ARRAY['kb:read', 'kb:write'] ELSE ARRAY['kb:read'] END;
  INSERT INTO private.api_tokens (user_id, token_hash, token_prefix, label, scopes, expires_at)
  VALUES (v_uid, encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), left(v_token, 12),
          left(coalesce(trim(p_label), ''), 40), v_scopes, v_exp)
  RETURNING id INTO v_id;

  -- 明文令牌只在这里出现这一次
  RETURN jsonb_build_object('ok', true, 'id', v_id, 'token', v_token, 'prefix', left(v_token, 12),
                            'scopes', to_jsonb(v_scopes), 'expires_at', v_exp);
END;
$$;

-- 写入前的共同检查：返回拒绝原因，NULL = 放行。通过后持有账号共享锁，与注销互斥
CREATE OR REPLACE FUNCTION private._api_write_denied(p_uid text, p_token_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 OR p_token_id IS NULL THEN RETURN 'bad_args'; END IF;
  IF private.is_banned(p_uid) THEN RETURN 'banned'; END IF;
  PERFORM public.fn_assert_not_banned(p_uid);
  IF NOT EXISTS (SELECT 1 FROM private.api_tokens
                  WHERE id = p_token_id AND user_id = p_uid AND revoked_at IS NULL
                    AND expires_at > now() AND 'kb:write' = ANY (scopes)) THEN
    RETURN 'insufficient_scope';
  END IF;
  IF coalesce((private._api_features(p_uid)->>'api.access')::boolean, false) IS NOT TRUE THEN RETURN 'not_entitled'; END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION private._api_take_write(p_uid text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = public, private
AS $$
  SELECT public.consume_rate_limit(
    'feature:api.writes.daily:' || p_uid || ':' || public._quota_today(p_uid),
    coalesce((private._api_features(p_uid)->>'api.writes.daily')::int, 200), 90000);
$$;

-- 新增书签。同网址（忽略末尾斜杠）已存在则原样返回，不新增也不计写入次数，客户端重试不会存出两份
CREATE OR REPLACE FUNCTION public.api_kb_add_bookmark(
  p_uid text, p_token_id uuid, p_url text, p_title text, p_notes text DEFAULT '', p_category_id text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE
  v_deny text; v_id text; v_cat text := 'uncategorized';
  v_now bigint := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
BEGIN
  v_deny := private._api_write_denied(p_uid, p_token_id);
  IF v_deny IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', v_deny); END IF;
  IF p_url IS NULL OR p_url !~* '^https?://[^[:space:]]+$' OR length(p_url) > 2048
     OR length(coalesce(p_title, '')) > 300 OR length(coalesce(p_notes, '')) > 5000 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
  END IF;
  IF coalesce(p_category_id, '') NOT IN ('', 'none', 'uncategorized') THEN
    SELECT id INTO v_cat FROM categories
     WHERE user_id = p_uid AND id = p_category_id AND id <> 'all' AND deleted_at IS NULL;
    IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'category_not_found'); END IF;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('api_write:' || p_uid, 0));
  SELECT id INTO v_id FROM bookmarks
   WHERE user_id = p_uid AND deleted_at IS NULL AND rtrim(url, '/') = rtrim(p_url, '/')
   ORDER BY created_at_num, id LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'created', false, 'item', public.api_kb_detail(p_uid, 'bookmark', v_id));
  END IF;
  IF private._api_take_write(p_uid) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'writes_exceeded');
  END IF;

  v_id := 'b' || replace(gen_random_uuid()::text, '-', '');
  INSERT INTO bookmarks (user_id, id, title, url, notes, category_id, created_at_num, updated_at_num)
  VALUES (p_uid, v_id, coalesce(p_title, ''), p_url, coalesce(p_notes, ''), v_cat, v_now, v_now);
  RETURN jsonb_build_object('ok', true, 'created', true, 'item', public.api_kb_detail(p_uid, 'bookmark', v_id));
END;
$$;

-- 在书签备注末尾另起一行追加。原备注一个字不动；历史遗留的密文备注不能追加，否则就解不开了
CREATE OR REPLACE FUNCTION public.api_kb_append_note(p_uid text, p_token_id uuid, p_id text, p_text text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE
  v_deny text; v_old text;
  v_now bigint := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
BEGIN
  v_deny := private._api_write_denied(p_uid, p_token_id);
  IF v_deny IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', v_deny); END IF;
  IF length(trim(coalesce(p_text, ''))) = 0 OR length(p_text) > 5000 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
  END IF;
  SELECT coalesce(notes, '') INTO v_old FROM bookmarks
   WHERE user_id = p_uid AND id = p_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_found'); END IF;
  IF v_old ~ '^[A-Za-z0-9+/=]{44}\.[A-Za-z0-9+/=]{16}\.[A-Za-z0-9+/=]{24,}$' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'encrypted');
  END IF;
  IF length(v_old) + length(p_text) > 20000 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'note_too_long');
  END IF;
  -- 最后一行就是这段话：多半是客户端重试，不重复写
  IF v_old = p_text OR right(v_old, length(p_text) + 1) = E'\n' || p_text THEN
    RETURN jsonb_build_object('ok', true, 'appended', false, 'item', public.api_kb_detail(p_uid, 'bookmark', p_id));
  END IF;
  IF private._api_take_write(p_uid) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'writes_exceeded');
  END IF;
  UPDATE bookmarks
     SET notes = CASE WHEN v_old = '' THEN p_text ELSE v_old || E'\n' || p_text END,
         updated_at_num = greatest(coalesce(updated_at_num, 0) + 1, v_now)
   WHERE user_id = p_uid AND id = p_id;
  RETURN jsonb_build_object('ok', true, 'appended', true, 'item', public.api_kb_detail(p_uid, 'bookmark', p_id));
END;
$$;

REVOKE ALL ON FUNCTION public.create_my_api_token(text, integer, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_my_api_token(text, integer, boolean) TO authenticated;
REVOKE ALL ON FUNCTION private._api_write_denied(text, uuid), private._api_take_write(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_kb_add_bookmark(text, uuid, text, text, text, text),
                       public.api_kb_append_note(text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_kb_add_bookmark(text, uuid, text, text, text, text),
                          public.api_kb_append_note(text, uuid, text, text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
