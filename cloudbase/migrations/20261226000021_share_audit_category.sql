-- 分享功能审查修复（2 / 2）：分类分享的读取与开启、恢复时不自动公开。
-- 幂等，可重复执行。依赖 20261226000020。

BEGIN;

CREATE OR REPLACE FUNCTION public.get_public_category(p_share_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid text; v_cat_id text; v_cat_name text; v_cat_icon text; v_cat_color text;
  v_grps jsonb; v_bms jsonb; v_total bigint;
BEGIN
  IF p_share_id IS NULL OR length(trim(p_share_id)) = 0 THEN RETURN NULL; END IF;

  SELECT user_id, category_id INTO v_uid, v_cat_id
    FROM public_category_shares WHERE id = p_share_id AND disabled_at IS NULL;
  IF v_uid IS NULL THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM user_security s WHERE s.user_id = v_uid AND s.banned_until > now()) THEN
    RETURN NULL;
  END IF;

  SELECT name, COALESCE(icon, ''), COALESCE(color, '') INTO v_cat_name, v_cat_icon, v_cat_color
  FROM categories WHERE id = v_cat_id AND user_id = v_uid AND deleted_at IS NULL;
  IF v_cat_name IS NULL THEN RETURN NULL; END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', sg.id, 'name', sg.name, 'category_id', sg.category_id,
        'icon', COALESCE(sg.icon, ''), 'order', sg."order", 'is_expanded', sg.is_expanded,
        'attributes', COALESCE(sg.attributes, '{}'::jsonb), 'bookmark_ids', COALESCE(sg.bookmark_ids, '[]'::jsonb),
        'notes', COALESCE(sg.notes, ''), 'use_count', 0,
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
     WHERE sg.user_id = v_uid
       -- 进了回收站的带密码组仍然算数：删组不等于同意公开里面的书签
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
    AND NOT EXISTS (SELECT 1 FROM locked l WHERE l.id = b.id)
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
  ), MAX(b.total) INTO v_bms, v_total FROM (
     SELECT *, count(*) OVER () AS total FROM cat_bms ORDER BY "order" ASC NULLS LAST, id ASC LIMIT 500
   ) b;

  SELECT COALESCE(jsonb_agg(x.g || jsonb_build_object('notes', public._scrub_note_cards(x.g->>'notes', v_bms)) ORDER BY x.n), '[]'::jsonb)
    INTO v_grps FROM jsonb_array_elements(v_grps) WITH ORDINALITY AS x(g, n);

  RETURN jsonb_build_object(
    'category', jsonb_build_object('id', v_cat_id, 'name', v_cat_name, 'icon', v_cat_icon, 'color', v_cat_color),
    'groups', v_grps, 'bookmarks', v_bms,
    'total', COALESCE(v_total, 0),
    'attribute_defs', public._share_attribute_defs(v_uid, v_bms || v_grps)
  );
END;
$function$;

-- 重新开启分享 = 解除停用（链接不变）
CREATE OR REPLACE FUNCTION public.upsert_public_category_share(p_category_id text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid text := auth.uid();
  v_id text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN NULL;
  END IF;
  -- 封禁校验：被封禁账号不得开启或重新开启分享
  PERFORM public.fn_assert_not_banned(v_uid);
  IF p_category_id IS NULL OR length(trim(p_category_id)) = 0 THEN
    RETURN NULL;
  END IF;

  -- 定义者身份绕过 RLS：归属只取 auth.uid()，只会写调用者自己的行
  INSERT INTO public_category_shares (id, user_id, category_id)
  VALUES ('cat_' || substring(gen_random_uuid()::text FROM 1 FOR 20), v_uid, p_category_id)
  ON CONFLICT (user_id, category_id)
  DO UPDATE SET updated_at = now(), disabled_at = NULL
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

-- 分类进回收站（或从回收站回来）时停用它的分享记录
CREATE OR REPLACE FUNCTION public.disable_category_share_on_trash()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF (OLD.deleted_at IS NULL) <> (NEW.deleted_at IS NULL) THEN
    UPDATE public.public_category_shares SET disabled_at = now()
     WHERE user_id = NEW.user_id AND category_id = NEW.id AND disabled_at IS NULL;
  END IF;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.disable_category_share_on_trash() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_categories_unshare_on_trash ON public.categories;
CREATE TRIGGER trg_categories_unshare_on_trash
  AFTER UPDATE OF deleted_at ON public.categories
  FOR EACH ROW EXECUTE FUNCTION public.disable_category_share_on_trash();

-- 组从回收站回来时一律不公开。触发器名须排在 trg_sibling_groups_resurrect_guard 之后：
-- 过时的「取消删除」先被它挡回去，这里才不会误判
CREATE OR REPLACE FUNCTION public.unpublish_group_on_restore()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
BEGIN
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
    NEW.is_public := false;
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.unpublish_group_on_restore() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_sibling_groups_unpublish_on_restore ON public.sibling_groups;
CREATE TRIGGER trg_sibling_groups_unpublish_on_restore
  BEFORE UPDATE ON public.sibling_groups
  FOR EACH ROW EXECUTE FUNCTION public.unpublish_group_on_restore();

-- 本次上线前已进回收站的分类，分享记录一并停用
UPDATE public.public_category_shares s SET disabled_at = now()
  FROM public.categories c
 WHERE c.user_id = s.user_id AND c.id = s.category_id AND c.deleted_at IS NOT NULL AND s.disabled_at IS NULL;

COMMIT;
