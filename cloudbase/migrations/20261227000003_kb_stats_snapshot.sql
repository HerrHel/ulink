-- 每张实体表只聚合一次。版本只做相等比较，避免客户端时间戳掩盖删除或离线补传。
CREATE OR REPLACE FUNCTION public.api_kb_stats(p_uid text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'bookmarks', b.live, 'groups', g.live,
    'version', jsonb_build_array(
      b.live, b.total, b.latest, g.live, g.total, g.latest,
      c.total, c.latest, a.total, a.latest,
      (SELECT count(*) FROM deleted_item_graveyard WHERE user_id = p_uid)
    )::text
  )
  FROM (SELECT count(*) FILTER (WHERE deleted_at IS NULL) AS live,
               count(*) AS total, extract(epoch FROM max(updated_at)) AS latest
        FROM bookmarks WHERE user_id = p_uid) b
  CROSS JOIN (SELECT count(*) FILTER (WHERE deleted_at IS NULL) AS live,
                     count(*) AS total, extract(epoch FROM max(updated_at)) AS latest
              FROM sibling_groups WHERE user_id = p_uid) g
  CROSS JOIN (SELECT count(*) AS total, extract(epoch FROM max(updated_at)) AS latest
              FROM categories WHERE user_id = p_uid) c
  CROSS JOIN (SELECT count(*) AS total, extract(epoch FROM max(updated_at)) AS latest
              FROM custom_attributes WHERE user_id = p_uid) a;
$$;
REVOKE ALL ON FUNCTION public.api_kb_stats(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_kb_stats(text) TO service_role;
