-- 分享功能审查修复（2026-12-26，1 / 2；后半见 20261226000021）
--
-- 1. 分类分享：带密码组里的书签（含子书签）不再经「同分类普通组也引用了它」或「带密码组进了回收站」漏出
-- 2. 封禁账号的已有分享下线（组与分类），解封后恢复
-- 3. 从回收站恢复不自动重新公开：组改回不公开；分类分享记录停用，重新开启时沿用原链接
-- 4. 笔记正文里不在分享范围内的书签卡片整张去掉；组数据不再下发已删成员的编号与使用次数；分类数据带上书签总数（超过 500 条时分享页提示）
-- 5. 带上用到的标签名（此前只有编号，保存别人的分享时标签丢失）
-- 幂等，可重复执行。依赖 20261208000006。

BEGIN;

ALTER TABLE public.public_category_shares ADD COLUMN IF NOT EXISTS disabled_at timestamptz;

-- 笔记正文里指向「本次没有分享出去的书签」的卡片整张去掉（已删除 / 移进私密空间 / 带密码）。
-- 卡片文字是插入时写死的标题和域名；组引用卡片（ref:）的 id 带冒号，不匹配。
CREATE OR REPLACE FUNCTION public._scrub_note_cards(p_notes text, p_bms jsonb)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
DECLARE
  v_out text := COALESCE(p_notes, '');
  v_id text;
BEGIN
  FOR v_id IN
    SELECT DISTINCT m[1] FROM regexp_matches(v_out, 'data-bm-id="([A-Za-z0-9_-]+)"', 'g') AS m
     WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_bms) AS e(v) WHERE e.v->>'id' = m[1])
  LOOP
    v_out := regexp_replace(v_out,
      '<span[^<>]*\sdata-bm-id="' || v_id || '"[^<>]*>(?:[^<]|<img[^<>]*>|<br[^<>]*>|<span[^<>]*>[^<]*</span>)*</span>',
      '', 'g');
  END LOOP;
  RETURN v_out;
END;
$function$;

REVOKE ALL ON FUNCTION public._scrub_note_cards(text, jsonb) FROM PUBLIC, anon, authenticated;

-- 分享出去的书签 / 组实际用到的标签名，保存到别人库里时才认得出（没用到的标签名不下发）
CREATE OR REPLACE FUNCTION public._share_attribute_defs(p_uid text, p_items jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name) ORDER BY a.id), '[]'::jsonb)
    FROM public.custom_attributes a
   WHERE a.user_id = p_uid AND a.deleted_at IS NULL
     AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) AS e(v)
                  WHERE e.v->'attributes'->>a.id = 'true')
$function$;

REVOKE ALL ON FUNCTION public._share_attribute_defs(text, jsonb) FROM PUBLIC, anon, authenticated;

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
     -- 封禁期间分享下线；数据不动，解封后自动恢复
     AND NOT EXISTS (SELECT 1 FROM public.user_security s
                      WHERE s.user_id = k.user_id AND s.banned_until > now())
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

  SELECT COALESCE(jsonb_agg(x.bid ORDER BY x.n), '[]'::jsonb) INTO g_bookmark_ids
    FROM jsonb_array_elements_text(g_bookmark_ids) WITH ORDINALITY AS x(bid, n)
   WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(bms) AS e(v) WHERE e.v->>'id' = x.bid);

  RETURN jsonb_build_object(
    'group', jsonb_build_object(
      'id', g_id, 'name', g_name, 'category_id', g_category_id,
      'icon', COALESCE(g_icon, ''), 'order', COALESCE(g_order, 0),
      'is_expanded', COALESCE(g_is_expanded, false), 'attributes', COALESCE(g_attributes, '{}'::jsonb),
      'bookmark_ids', COALESCE(g_bookmark_ids, '[]'::jsonb), 'notes', public._scrub_note_cards(g_notes, bms),
      'use_count', 0, 'is_public', true,
      'updated_at_num', COALESCE(g_updated_at_num, 0), 'deleted_at', g_deleted_at
    ),
    'bookmarks', bms,
    'attribute_defs', public._share_attribute_defs(v_uid, bms || jsonb_build_array(jsonb_build_object('attributes', g_attributes)))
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

  SELECT COALESCE(jsonb_agg(x.bid ORDER BY x.n), '[]'::jsonb) INTO g_bookmark_ids
    FROM jsonb_array_elements_text(g_bookmark_ids) WITH ORDINALITY AS x(bid, n)
   WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(bms) AS e(v) WHERE e.v->>'id' = x.bid);

  RETURN jsonb_build_object(
    'group', jsonb_build_object(
      'id', g_id, 'name', g_name, 'category_id', g_category_id,
      'icon', COALESCE(g_icon, ''), 'order', COALESCE(g_order, 0),
      'is_expanded', COALESCE(g_is_expanded, false), 'attributes', COALESCE(g_attributes, '{}'::jsonb),
      'bookmark_ids', COALESCE(g_bookmark_ids, '[]'::jsonb), 'notes', public._scrub_note_cards(g_notes, bms),
      'use_count', 0, 'is_public', true,
      'updated_at_num', COALESCE(g_updated_at_num, 0), 'deleted_at', g_deleted_at
    ),
    'bookmarks', bms,
    'attribute_defs', public._share_attribute_defs(v_uid, bms || jsonb_build_array(jsonb_build_object('attributes', g_attributes)))
  );
END;
$function$;

COMMIT;
