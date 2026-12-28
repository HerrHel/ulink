// 仅输出汇总。回收站中的引用可在恢复后重连，仅统计物理缺失。
export const healthSql = `WITH members AS (
  SELECT g.user_id,g.id,m.bid FROM public.sibling_groups g
  CROSS JOIN LATERAL jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(g.bookmark_ids)='array' THEN g.bookmark_ids ELSE '[]'::jsonb END
  ) m(bid) WHERE g.deleted_at IS NULL
), refs AS (
  SELECT user_id,category_id FROM public.bookmarks WHERE deleted_at IS NULL
  UNION ALL SELECT user_id,category_id FROM public.sibling_groups WHERE deleted_at IS NULL
), summary AS (
 SELECT
 (SELECT count(*) FROM public.bookmarks b WHERE b.deleted_at IS NULL AND nullif(b.parent_id,'') IS NOT NULL
   AND (b.id=b.parent_id OR NOT EXISTS (SELECT FROM public.bookmarks p WHERE p.user_id=b.user_id AND p.id=b.parent_id))) AS parents,
 (SELECT count(*) FROM members m WHERE NOT EXISTS
    (SELECT FROM public.bookmarks b WHERE b.user_id=m.user_id AND b.id=m.bid)) AS members,
 (SELECT count(*) FROM (SELECT FROM members GROUP BY user_id,id,bid HAVING count(*)>1) d) AS duplicates,
 (SELECT count(*) FROM public.sibling_groups WHERE deleted_at IS NULL AND bookmark_ids IS NOT NULL
   AND jsonb_typeof(bookmark_ids)<>'array') AS malformed,
 (SELECT count(*) FROM refs r WHERE category_id NOT IN ('','uncategorized','all')
   AND NOT EXISTS (SELECT FROM public.categories c WHERE c.user_id=r.user_id AND c.id=r.category_id)) AS categories,
 (SELECT max(day) FROM public.db_backup) AS backup_day,
 (SELECT bytes FROM public.db_backup ORDER BY day DESC LIMIT 1) AS backup_bytes,
 (SELECT count(*) FROM public.bookmarks) AS bookmarks,
 (SELECT count(*) FROM public.sibling_groups) AS groups,
 (SELECT count(*) FROM auth.users) AS accounts,
 (SELECT max(ran_at) FROM private.billing_job) AS reconcile_at,
 (SELECT sum(pg_total_relation_size(relid)) FROM pg_stat_user_tables WHERE schemaname='public'
   AND relname IN ('bookmarks','categories','custom_attributes','sibling_groups','vault_items','vault_sync','deleted_item_graveyard')) AS sync_bytes,
 (SELECT json_agg(json_build_object('table',relname,'seq',seq_scan,'idx',idx_scan,'dead',n_dead_tup))
   FROM pg_stat_user_tables WHERE schemaname='public'
   AND relname IN ('bookmarks','categories','custom_attributes','sibling_groups')) AS reads,
 (SELECT sum(pg_total_relation_size(oid)) FROM pg_class WHERE relkind='r'
   AND relnamespace IN ('public'::regnamespace,'private'::regnamespace)) AS table_bytes
) SELECT row_to_json(summary)::text AS j FROM summary`
