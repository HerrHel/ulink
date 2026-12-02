-- 数据库总账审计修复 3/3（2026-12-01，docs/DB_AUDIT_20261201.md F-02）：分享取数确定性选行
--
-- get_public_group / get_public_group_verified 与 2/3 的 get_share_secret 用同一选行规则
-- （is_public 且未删除，按 created_at, user_id 取第一行）。get_public_group 改为「先定位唯一公开行、
-- 再判密码」：若先滤掉带密码行再选，就会落到另一个账号的同 gid 无密码行上。
-- 依赖 2/3（触发器保证同 gid 至多一个公开行；本文件是即使不变量被绕过也不串行的兜底）。

BEGIN;

CREATE OR REPLACE FUNCTION public.get_public_group(p_gid text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  g_id text; g_name text; g_category_id text; g_icon text; g_order integer;
  g_is_expanded boolean; g_attributes jsonb; g_bookmark_ids jsonb;
  g_notes text; g_use_count integer; g_is_public boolean;
  g_updated_at_num bigint; g_deleted_at timestamptz; g_user_id text;
  g_password_hash text;
  bms jsonb;
BEGIN
  IF p_gid IS NULL OR length(trim(p_gid)) = 0 THEN RETURN NULL; END IF;

  -- 先按与 get_share_secret 相同的规则定位唯一的公开行，再判断密码：
  -- 若先过滤掉带密码行再选，就会落到另一个人的同 gid 无密码行上（F-02）
  SELECT
    sg.id, sg.name, sg.category_id, sg.icon, sg."order", sg.is_expanded,
    sg.attributes, sg.bookmark_ids, sg.notes, sg.use_count, sg.is_public,
    sg.updated_at_num, sg.deleted_at, sg.user_id, sg.share_password_hash
  INTO
    g_id, g_name, g_category_id, g_icon, g_order, g_is_expanded,
    g_attributes, g_bookmark_ids, g_notes, g_use_count, g_is_public,
    g_updated_at_num, g_deleted_at, g_user_id, g_password_hash
  FROM sibling_groups sg
  WHERE sg.id = p_gid AND sg.is_public = true AND sg.deleted_at IS NULL
  ORDER BY sg.created_at ASC NULLS LAST, sg.user_id ASC
  LIMIT 1;

  IF g_id IS NULL THEN RETURN NULL; END IF;
  -- 带访问密码的组一律不经匿名 RPC 返回（访客走 share-ssr 验票 + get_public_group_verified）
  IF g_password_hash IS NOT NULL AND length(trim(g_password_hash)) > 0 THEN RETURN NULL; END IF;

  WITH RECURSIVE group_bms AS (
    SELECT b.*
    FROM jsonb_array_elements_text(g_bookmark_ids) AS x(bid)
    JOIN bookmarks b ON b.id = x.bid AND b.user_id = g_user_id
    WHERE b.deleted_at IS NULL
    UNION
    SELECT child.*
    FROM bookmarks child
    JOIN group_bms parent ON child.parent_id = parent.id
    WHERE child.user_id = g_user_id AND child.deleted_at IS NULL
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
  g_id text; g_name text; g_category_id text; g_icon text; g_order integer;
  g_is_expanded boolean; g_attributes jsonb; g_bookmark_ids jsonb;
  g_notes text; g_use_count integer; g_is_public boolean;
  g_updated_at_num bigint; g_deleted_at timestamptz; g_user_id text;
  bms jsonb;
BEGIN
  IF p_gid IS NULL OR length(trim(p_gid)) = 0 THEN RETURN NULL; END IF;

  -- 选行规则必须与 get_share_secret 完全一致：验密行 = 取数行
  SELECT
    sg.id, sg.name, sg.category_id, sg.icon, sg."order", sg.is_expanded,
    sg.attributes, sg.bookmark_ids, sg.notes, sg.use_count, sg.is_public,
    sg.updated_at_num, sg.deleted_at, sg.user_id
  INTO
    g_id, g_name, g_category_id, g_icon, g_order, g_is_expanded,
    g_attributes, g_bookmark_ids, g_notes, g_use_count, g_is_public,
    g_updated_at_num, g_deleted_at, g_user_id
  FROM sibling_groups sg
  WHERE sg.id = p_gid AND sg.is_public = true AND sg.deleted_at IS NULL
  ORDER BY sg.created_at ASC NULLS LAST, sg.user_id ASC
  LIMIT 1;

  IF g_id IS NULL THEN RETURN NULL; END IF;

  WITH RECURSIVE group_bms AS (
    SELECT b.*
    FROM jsonb_array_elements_text(g_bookmark_ids) AS x(bid)
    JOIN bookmarks b ON b.id = x.bid AND b.user_id = g_user_id
    WHERE b.deleted_at IS NULL
    UNION
    SELECT child.*
    FROM bookmarks child
    JOIN group_bms parent ON child.parent_id = parent.id
    WHERE child.user_id = g_user_id AND child.deleted_at IS NULL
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
