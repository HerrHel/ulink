-- 组分享 key 解耦 2/4（20261208000005 文件头有完整背景）：按链接段取数的三个函数改走登记表 group_share_keys。
-- 依赖 000005（登记表已回填、过渡期触发器保证新公开的组都已登记）。
-- 幂等：CREATE OR REPLACE。

BEGIN;

-- ── 5. 链接段 → 当前仍公开的组行 ──
-- 只认登记表：没有登记的段一律不解析（不再按 gid 全库猜行，劫持面彻底消失）
CREATE OR REPLACE FUNCTION public._resolve_group_share(p_key text, OUT r_user_id text, OUT r_group_id text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT k.user_id, k.group_id
    FROM public.group_share_keys k
    JOIN public.sibling_groups sg ON sg.user_id = k.user_id AND sg.id = k.group_id
   WHERE k.share_key = p_key
     AND k.user_id IS NOT NULL
     AND sg.is_public = true
     AND sg.deleted_at IS NULL
$function$;

REVOKE ALL ON FUNCTION public._resolve_group_share(text) FROM PUBLIC, anon, authenticated;

-- ── 6. 三个取数函数改走登记表（参数名保持 p_gid，云函数 / 前端调用不变；语义是链接段） ──
CREATE OR REPLACE FUNCTION public.get_share_secret(p_gid text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid text; v_gid text; v_hash text;
BEGIN
  IF p_gid IS NULL OR length(trim(p_gid)) = 0 THEN RETURN NULL; END IF;
  SELECT r_user_id, r_group_id INTO v_uid, v_gid FROM public._resolve_group_share(p_gid);
  IF v_uid IS NULL THEN RETURN NULL; END IF;

  SELECT sg.share_password_hash INTO v_hash
    FROM sibling_groups sg WHERE sg.user_id = v_uid AND sg.id = v_gid;

  RETURN jsonb_build_object(
    'has_password', (v_hash IS NOT NULL AND length(trim(v_hash)) > 0),
    'password_hash', v_hash
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_public_group(p_gid text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid text; v_gid text;
  g_id text; g_name text; g_category_id text; g_icon text; g_order integer;
  g_is_expanded boolean; g_attributes jsonb; g_bookmark_ids jsonb;
  g_notes text; g_use_count integer;
  g_updated_at_num bigint; g_deleted_at timestamptz;
  g_password_hash text;
  bms jsonb;
BEGIN
  IF p_gid IS NULL OR length(trim(p_gid)) = 0 THEN RETURN NULL; END IF;
  SELECT r_user_id, r_group_id INTO v_uid, v_gid FROM public._resolve_group_share(p_gid);
  IF v_uid IS NULL THEN RETURN NULL; END IF;

  SELECT
    sg.id, sg.name, sg.category_id, sg.icon, sg."order", sg.is_expanded,
    sg.attributes, sg.bookmark_ids, sg.notes, sg.use_count,
    sg.updated_at_num, sg.deleted_at, sg.share_password_hash
  INTO
    g_id, g_name, g_category_id, g_icon, g_order, g_is_expanded,
    g_attributes, g_bookmark_ids, g_notes, g_use_count,
    g_updated_at_num, g_deleted_at, g_password_hash
  FROM sibling_groups sg
  WHERE sg.user_id = v_uid AND sg.id = v_gid;

  IF g_id IS NULL THEN RETURN NULL; END IF;
  -- 带访问密码的组一律不经匿名 RPC 返回（访客走 share-ssr 验票 + get_public_group_verified）
  IF g_password_hash IS NOT NULL AND length(trim(g_password_hash)) > 0 THEN RETURN NULL; END IF;

  WITH RECURSIVE group_bms AS (
    SELECT b.*
    FROM jsonb_array_elements_text(g_bookmark_ids) AS x(bid)
    JOIN bookmarks b ON b.id = x.bid AND b.user_id = v_uid
    WHERE b.deleted_at IS NULL
    UNION
    SELECT child.*
    FROM bookmarks child
    JOIN group_bms parent ON child.parent_id = parent.id
    WHERE child.user_id = v_uid AND child.deleted_at IS NULL
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', b.id, 'title', b.title, 'url', b.url, 'notes', b.notes,
        'icon', b.icon, 'category_id', b.category_id, 'parent_id', b.parent_id,
        'order', b."order", 'attributes', b.attributes, 'is_expanded', b.is_expanded,
        'created_at_num', b.created_at_num, 'updated_at_num', b.updated_at_num,
        'deleted_at', b.deleted_at
      )
      ORDER BY b."order" ASC NULLS LAST, b.id ASC
    ), '[]'::jsonb
  ) INTO bms FROM group_bms b;

  RETURN jsonb_build_object(
    'group', jsonb_build_object(
      'id', g_id, 'name', g_name, 'category_id', g_category_id,
      'icon', COALESCE(g_icon, ''), 'order', COALESCE(g_order, 0),
      'is_expanded', COALESCE(g_is_expanded, false), 'attributes', COALESCE(g_attributes, '{}'::jsonb),
      'bookmark_ids', COALESCE(g_bookmark_ids, '[]'::jsonb), 'notes', COALESCE(g_notes, ''),
      'use_count', COALESCE(g_use_count, 0), 'is_public', true,
      'updated_at_num', COALESCE(g_updated_at_num, 0), 'deleted_at', g_deleted_at
    ),
    'bookmarks', bms
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_public_group_verified(p_gid text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid text; v_gid text;
  g_id text; g_name text; g_category_id text; g_icon text; g_order integer;
  g_is_expanded boolean; g_attributes jsonb; g_bookmark_ids jsonb;
  g_notes text; g_use_count integer;
  g_updated_at_num bigint; g_deleted_at timestamptz;
  bms jsonb;
BEGIN
  IF p_gid IS NULL OR length(trim(p_gid)) = 0 THEN RETURN NULL; END IF;
  -- 与 get_share_secret 同一解析：验密行 = 取数行
  SELECT r_user_id, r_group_id INTO v_uid, v_gid FROM public._resolve_group_share(p_gid);
  IF v_uid IS NULL THEN RETURN NULL; END IF;

  SELECT
    sg.id, sg.name, sg.category_id, sg.icon, sg."order", sg.is_expanded,
    sg.attributes, sg.bookmark_ids, sg.notes, sg.use_count,
    sg.updated_at_num, sg.deleted_at
  INTO
    g_id, g_name, g_category_id, g_icon, g_order, g_is_expanded,
    g_attributes, g_bookmark_ids, g_notes, g_use_count,
    g_updated_at_num, g_deleted_at
  FROM sibling_groups sg
  WHERE sg.user_id = v_uid AND sg.id = v_gid;

  IF g_id IS NULL THEN RETURN NULL; END IF;

  WITH RECURSIVE group_bms AS (
    SELECT b.*
    FROM jsonb_array_elements_text(g_bookmark_ids) AS x(bid)
    JOIN bookmarks b ON b.id = x.bid AND b.user_id = v_uid
    WHERE b.deleted_at IS NULL
    UNION
    SELECT child.*
    FROM bookmarks child
    JOIN group_bms parent ON child.parent_id = parent.id
    WHERE child.user_id = v_uid AND child.deleted_at IS NULL
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', b.id, 'title', b.title, 'url', b.url, 'notes', b.notes,
        'icon', b.icon, 'category_id', b.category_id, 'parent_id', b.parent_id,
        'order', b."order", 'attributes', b.attributes, 'is_expanded', b.is_expanded,
        'created_at_num', b.created_at_num, 'updated_at_num', b.updated_at_num,
        'deleted_at', b.deleted_at
      )
      ORDER BY b."order" ASC NULLS LAST, b.id ASC
    ), '[]'::jsonb
  ) INTO bms FROM group_bms b;

  RETURN jsonb_build_object(
    'group', jsonb_build_object(
      'id', g_id, 'name', g_name, 'category_id', g_category_id,
      'icon', COALESCE(g_icon, ''), 'order', COALESCE(g_order, 0),
      'is_expanded', COALESCE(g_is_expanded, false), 'attributes', COALESCE(g_attributes, '{}'::jsonb),
      'bookmark_ids', COALESCE(g_bookmark_ids, '[]'::jsonb), 'notes', COALESCE(g_notes, ''),
      'use_count', COALESCE(g_use_count, 0), 'is_public', true,
      'updated_at_num', COALESCE(g_updated_at_num, 0), 'deleted_at', g_deleted_at
    ),
    'bookmarks', bms
  );
END;
$function$;

COMMIT;
