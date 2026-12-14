-- 开放 API / 远程 MCP（P1 云轨只读）第 2 批：kb-api 专用的令牌校验、权益执行点、只读数据 RPC
-- 依赖 20261209000004（private.api_tokens、private._api_features）。全部只授予 service_role。
-- 设计与安全边界见 20261209000004 文件头与 docs/MCP_OPEN_API_DESIGN.md §2.3、§4。

BEGIN;

-- ═══ 4. kb-api 专用（service_role）：令牌校验 + 权益 / 额度 ═══
CREATE OR REPLACE FUNCTION public.api_resolve_token(p_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE v_t private.api_tokens%ROWTYPE;
BEGIN
  IF p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_token');
  END IF;
  SELECT * INTO v_t FROM private.api_tokens WHERE token_hash = p_hash;
  IF NOT FOUND OR v_t.revoked_at IS NOT NULL OR v_t.expires_at <= now() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_token');
  END IF;
  -- 最后使用时间：5 分钟内不重复写，避免每个请求都改一行
  IF v_t.last_used_at IS NULL OR v_t.last_used_at < now() - interval '5 minutes' THEN
    UPDATE private.api_tokens SET last_used_at = now() WHERE id = v_t.id;
  END IF;
  RETURN jsonb_build_object('ok', true, 'uid', v_t.user_id, 'token_id', v_t.id, 'scopes', to_jsonb(v_t.scopes));
END;
$$;

CREATE OR REPLACE FUNCTION public.consume_api_access(p_uid text, p_token_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE v_f jsonb; v_limit integer; v_day text;
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 OR p_token_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
  END IF;
  v_f := private._api_features(p_uid);
  IF coalesce((v_f->>'api.access')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_entitled');
  END IF;
  -- 单令牌分钟级限流（60 次 / 分钟）
  IF public.consume_rate_limit('api:tok:' || p_token_id::text, 60, 60) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'rate_limited', 'scope', 'minute');
  END IF;
  v_limit := coalesce((v_f->>'api.requests.daily')::int, 0);
  IF v_limit <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_entitled');
  END IF;
  v_day := public._quota_today(p_uid);
  IF public.consume_rate_limit('feature:api.requests.daily:' || p_uid || ':' || v_day, v_limit, 90000) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'quota_exceeded', 'scope', 'daily', 'limit', v_limit, 'day', v_day);
  END IF;
  RETURN jsonb_build_object('ok', true, 'limit', v_limit, 'day', v_day);
END;
$$;

-- ═══ 5. kb-api 专用（service_role）：只读数据。凭证列与分享密码哈希从不出库 ═══
CREATE OR REPLACE FUNCTION public.api_kb_stats(p_uid text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'bookmarks', (SELECT count(*) FROM bookmarks WHERE user_id = p_uid AND deleted_at IS NULL),
    'groups',    (SELECT count(*) FROM sibling_groups WHERE user_id = p_uid AND deleted_at IS NULL),
    'version',   greatest(
      coalesce((SELECT max(updated_at_num) FROM bookmarks WHERE user_id = p_uid), 0),
      coalesce((SELECT max(updated_at_num) FROM sibling_groups WHERE user_id = p_uid), 0),
      coalesce((SELECT max(updated_at_num) FROM categories WHERE user_id = p_uid), 0),
      coalesce((SELECT max(updated_at_num) FROM custom_attributes WHERE user_id = p_uid), 0),
      -- 删除不会留下 updated_at_num，用墓碑数量参与版本号，保证物理删除也能让缓存失效
      (SELECT count(*) FROM deleted_item_graveyard WHERE user_id = p_uid)
    )
  );
$$;

CREATE OR REPLACE FUNCTION public.api_kb_corpus(p_uid text, p_max integer DEFAULT 5000)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'bookmarks', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', b.id, 'title', b.title, 'url', b.url, 'notes', b.notes, 'categoryId', b.category_id,
        'parentId', b.parent_id, 'attributes', coalesce(b.attributes, '{}'::jsonb),
        'useCount', coalesce(b.use_count, 0), 'updatedAt', coalesce(b.updated_at_num, 0), 'pinnedAt', b.pinned_at))
      FROM (SELECT * FROM bookmarks WHERE user_id = p_uid AND deleted_at IS NULL
             ORDER BY updated_at_num DESC NULLS LAST LIMIT greatest(least(p_max, 20000), 0)) b), '[]'::jsonb),
    'groups', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', g.id, 'name', g.name, 'notes', g.notes, 'categoryId', g.category_id,
        'attributes', coalesce(g.attributes, '{}'::jsonb), 'bookmarkIds', coalesce(g.bookmark_ids, '[]'::jsonb),
        'useCount', coalesce(g.use_count, 0), 'updatedAt', coalesce(g.updated_at_num, 0), 'pinnedAt', g.pinned_at))
      FROM (SELECT * FROM sibling_groups WHERE user_id = p_uid AND deleted_at IS NULL
             ORDER BY updated_at_num DESC NULLS LAST LIMIT greatest(least(p_max, 20000), 0)) g), '[]'::jsonb),
    'categories', coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'order', c."order") ORDER BY c."order")
      FROM categories c WHERE c.user_id = p_uid AND c.deleted_at IS NULL), '[]'::jsonb),
    'attributes', coalesce((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name))
      FROM custom_attributes a WHERE a.user_id = p_uid AND a.deleted_at IS NULL), '[]'::jsonb)
  );
$$;

-- 大库降级：库超过内存索引阈值时，按标题 / 网址 / 备注做不区分大小写的子串匹配
CREATE OR REPLACE FUNCTION public.api_kb_keyword_search(p_uid text, p_q text, p_limit integer DEFAULT 20)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  WITH q AS (SELECT '%' || replace(replace(replace(left(coalesce(p_q, ''), 100), '\', '\\'), '%', '\%'), '_', '\_') || '%' AS pat)
  SELECT jsonb_build_object(
    'bookmarks', coalesce((SELECT jsonb_agg(x) FROM (
        SELECT jsonb_build_object('id', b.id, 'title', b.title, 'url', b.url, 'notes', left(b.notes, 300),
                                  'categoryId', b.category_id, 'updatedAt', coalesce(b.updated_at_num, 0)) x
          FROM bookmarks b, q
         WHERE b.user_id = p_uid AND b.deleted_at IS NULL AND length(trim(coalesce(p_q, ''))) > 0
           AND (b.title ILIKE q.pat OR b.url ILIKE q.pat OR b.notes ILIKE q.pat)
         ORDER BY (b.title ILIKE q.pat) DESC, b.use_count DESC NULLS LAST
         LIMIT greatest(least(p_limit, 50), 1)) s), '[]'::jsonb),
    'groups', coalesce((SELECT jsonb_agg(x) FROM (
        SELECT jsonb_build_object('id', g.id, 'name', g.name, 'categoryId', g.category_id,
                                  'updatedAt', coalesce(g.updated_at_num, 0)) x
          FROM sibling_groups g, q
         WHERE g.user_id = p_uid AND g.deleted_at IS NULL AND length(trim(coalesce(p_q, ''))) > 0
           AND (g.name ILIKE q.pat OR g.notes ILIKE q.pat)
         ORDER BY (g.name ILIKE q.pat) DESC
         LIMIT greatest(least(p_limit, 50), 1)) s), '[]'::jsonb)
  );
$$;

CREATE OR REPLACE FUNCTION public.api_kb_get(p_uid text, p_kind text, p_id text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT CASE p_kind
    WHEN 'bookmark' THEN (SELECT jsonb_build_object(
        'id', b.id, 'title', b.title, 'url', b.url, 'notes', b.notes, 'categoryId', b.category_id,
        'parentId', b.parent_id, 'attributes', coalesce(b.attributes, '{}'::jsonb),
        'createdAt', b.created_at_num, 'updatedAt', b.updated_at_num)
      FROM bookmarks b WHERE b.user_id = p_uid AND b.id = p_id AND b.deleted_at IS NULL)
    WHEN 'group' THEN (SELECT jsonb_build_object(
        'id', g.id, 'name', g.name, 'notes', g.notes, 'categoryId', g.category_id,
        'bookmarkIds', coalesce(g.bookmark_ids, '[]'::jsonb), 'attributes', coalesce(g.attributes, '{}'::jsonb),
        'updatedAt', g.updated_at_num)
      FROM sibling_groups g WHERE g.user_id = p_uid AND g.id = p_id AND g.deleted_at IS NULL)
    ELSE NULL END;
$$;

REVOKE ALL ON FUNCTION public.api_resolve_token(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.consume_api_access(text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_kb_stats(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_kb_corpus(text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_kb_keyword_search(text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_kb_get(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_resolve_token(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.consume_api_access(text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_kb_stats(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_kb_corpus(text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_kb_keyword_search(text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_kb_get(text, text, text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
