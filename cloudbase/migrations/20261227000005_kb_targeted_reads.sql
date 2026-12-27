-- 非搜索请求不再提取整库。保留旧 api_kb_get，允许云函数独立回退。
CREATE OR REPLACE FUNCTION public.api_kb_detail(p_uid text, p_kind text, p_id text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  item jsonb;
  ids jsonb;
  members jsonb;
BEGIN
  item := public.api_kb_get(p_uid, p_kind, p_id);
  IF item IS NULL THEN RETURN NULL; END IF;
  item := item || jsonb_build_object('categoryName', (
    SELECT name FROM categories
    WHERE user_id = p_uid AND id = item->>'categoryId' AND deleted_at IS NULL
  ));
  IF p_kind = 'group' THEN
    ids := CASE WHEN jsonb_typeof(item->'bookmarkIds') = 'array'
                THEN item->'bookmarkIds' ELSE '[]'::jsonb END;
    -- 先排除已删除、失效和非本人的引用，再按组内顺序取前 100 条。
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id, 'title', m.title, 'url', m.url, 'notes', m.notes,
      'categoryId', m.category_id, 'categoryName', c.name, 'updatedAt', m.updated_at_num
    ) ORDER BY m.pos), '[]'::jsonb) INTO members
    FROM (
      SELECT b.id, b.title, b.url, b.notes, b.category_id, b.updated_at_num, ref.pos
      FROM jsonb_array_elements_text(ids) WITH ORDINALITY AS ref(id, pos)
      JOIN bookmarks b ON b.user_id = p_uid AND b.id = ref.id AND b.deleted_at IS NULL
      ORDER BY ref.pos LIMIT 100
    ) m
    LEFT JOIN categories c ON c.user_id = p_uid AND c.id = m.category_id AND c.deleted_at IS NULL;
    item := (item - 'bookmarkIds') || jsonb_build_object(
      'bookmarkCount', jsonb_array_length(ids), 'bookmarks', members
    );
  END IF;
  RETURN item - 'attributes';
END;
$$;

CREATE OR REPLACE FUNCTION public.api_kb_categories(p_uid text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT jsonb_build_object('categories', coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id, 'name', c.name, 'bookmarks', coalesce(b.n, 0), 'groups', coalesce(g.n, 0)
  ) ORDER BY c."order", c.id), '[]'::jsonb))
  FROM categories c
  LEFT JOIN (
    SELECT category_id, count(*) AS n FROM bookmarks
    WHERE user_id = p_uid AND deleted_at IS NULL GROUP BY category_id
  ) b ON b.category_id = c.id
  LEFT JOIN (
    SELECT category_id, count(*) AS n FROM sibling_groups
    WHERE user_id = p_uid AND deleted_at IS NULL GROUP BY category_id
  ) g ON g.category_id = c.id
  WHERE c.user_id = p_uid AND c.deleted_at IS NULL;
$$;

REVOKE ALL ON FUNCTION public.api_kb_detail(text,text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_kb_categories(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_kb_detail(text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_kb_categories(text) TO service_role;
