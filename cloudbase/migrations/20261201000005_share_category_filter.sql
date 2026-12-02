-- 数据库总账审计修复（2026-12-01，docs/DB_AUDIT_20261201.md F-03）：分类分享过滤缺口
--
-- a. 子书签泄露：直属书签分支只按 sibling_groups.bookmark_ids 排除带密码组引用的书签，但组只列父书签；
--    子书签默认继承父书签分类（useBookmark.addSub），于是带密码组内书签的子书签从分类分享漏出。
--    修复：先递归算出「带密码组书签及其全部后代」locked 集合，直属分支与子书签递归分支一律排除。
--    （被某个无密码组显式引用的书签仍按该组公开——主人自己把它放进了公开组。）
-- b. 软删分类仍公开：取分类时补 deleted_at IS NULL。
-- 其余逐字保留 20261114000002 的定义。CREATE OR REPLACE 保留原授权（anon / authenticated 可执行）。

BEGIN;

CREATE OR REPLACE FUNCTION public.get_public_category(p_share_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid text; v_cat_id text; v_cat_name text; v_cat_icon text; v_cat_color text;
  v_grps jsonb; v_bms jsonb;
BEGIN
  IF p_share_id IS NULL OR length(trim(p_share_id)) = 0 THEN RETURN NULL; END IF;

  SELECT user_id, category_id INTO v_uid, v_cat_id FROM public_category_shares WHERE id = p_share_id;
  IF v_uid IS NULL THEN RETURN NULL; END IF;

  SELECT name, COALESCE(icon, ''), COALESCE(color, '') INTO v_cat_name, v_cat_icon, v_cat_color
  FROM categories WHERE id = v_cat_id AND user_id = v_uid AND deleted_at IS NULL;
  IF v_cat_name IS NULL THEN RETURN NULL; END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', sg.id, 'name', sg.name, 'category_id', sg.category_id,
        'icon', COALESCE(sg.icon, ''), 'order', sg."order", 'is_expanded', sg.is_expanded,
        'attributes', COALESCE(sg.attributes, '{}'::jsonb), 'bookmark_ids', COALESCE(sg.bookmark_ids, '[]'::jsonb),
        'notes', COALESCE(sg.notes, ''), 'use_count', COALESCE(sg.use_count, 0),
        'is_public', COALESCE(sg.is_public, false), 'updated_at_num', COALESCE(sg.updated_at_num, 0),
        'deleted_at', sg.deleted_at
      ) ORDER BY sg."order" ASC NULLS LAST, sg.id ASC
    ), '[]'::jsonb
  ) INTO v_grps FROM sibling_groups sg
  WHERE sg.user_id = v_uid AND sg.deleted_at IS NULL AND sg.category_id = v_cat_id
    AND (sg.share_password_hash IS NULL OR length(trim(sg.share_password_hash)) = 0);

  WITH RECURSIVE locked AS (
    -- 带密码组直接引用的书签
    SELECT x.bid AS id
      FROM sibling_groups sg
     CROSS JOIN jsonb_array_elements_text(sg.bookmark_ids) AS x(bid)
     WHERE sg.user_id = v_uid AND sg.deleted_at IS NULL
       AND COALESCE(length(trim(sg.share_password_hash)), 0) > 0
    UNION
    -- 及其全部后代（子书签默认继承父分类，组里却只列父书签）
    SELECT child.id
      FROM bookmarks child
      JOIN locked l ON child.parent_id = l.id
     WHERE child.user_id = v_uid
  ),
  cat_bms AS (
    SELECT b.*
    FROM bookmarks b
    WHERE b.user_id = v_uid AND b.deleted_at IS NULL AND b.category_id = v_cat_id
      AND NOT EXISTS (SELECT 1 FROM locked l WHERE l.id = b.id)
    UNION
    SELECT b.*
    FROM sibling_groups sg
    CROSS JOIN jsonb_array_elements_text(sg.bookmark_ids) AS x(bid)
    JOIN bookmarks b ON b.id = x.bid AND b.user_id = v_uid
    WHERE sg.user_id = v_uid AND sg.deleted_at IS NULL AND sg.category_id = v_cat_id
    AND (sg.share_password_hash IS NULL OR length(trim(sg.share_password_hash)) = 0) AND b.deleted_at IS NULL
    UNION
    SELECT child.*
    FROM bookmarks child
    JOIN cat_bms parent ON child.parent_id = parent.id
    WHERE child.user_id = v_uid AND child.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM locked l WHERE l.id = child.id)
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', b.id, 'title', b.title, 'url', b.url, 'notes', b.notes,
        'icon', b.icon, 'category_id', b.category_id, 'parent_id', b.parent_id,
        'order', b."order", 'attributes', b.attributes, 'is_expanded', b.is_expanded,
        'created_at_num', b.created_at_num, 'updated_at_num', b.updated_at_num,
        'deleted_at', b.deleted_at
      ) ORDER BY b."order" ASC NULLS LAST, b.id ASC
    ), '[]'::jsonb
  ) INTO v_bms FROM (
     SELECT * FROM cat_bms ORDER BY "order" ASC NULLS LAST, id ASC LIMIT 500
   ) b;

  RETURN jsonb_build_object(
    'category', jsonb_build_object('id', v_cat_id, 'name', v_cat_name, 'icon', v_cat_icon, 'color', v_cat_color),
    'groups', v_grps, 'bookmarks', v_bms
  );
END;
$function$;

COMMIT;
