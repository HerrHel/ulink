-- 同步按服务端时间拉取，id 是同一时间戳内的稳定次序。保留旧的编辑时刻索引。
BEGIN;
SET LOCAL lock_timeout = '1500ms';
SET LOCAL statement_timeout = '10s';
CREATE INDEX IF NOT EXISTS bookmarks_pull_cursor ON public.bookmarks(user_id, updated_at, id);
CREATE INDEX IF NOT EXISTS sibling_groups_pull_cursor ON public.sibling_groups(user_id, updated_at, id);
CREATE INDEX IF NOT EXISTS categories_pull_cursor ON public.categories(user_id, updated_at, id);
CREATE INDEX IF NOT EXISTS custom_attributes_pull_cursor ON public.custom_attributes(user_id, updated_at, id);
COMMIT;
