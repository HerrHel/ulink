-- 回收站整体恢复（docs/TRASH_RESTORE_DESIGN.md）：删除时记下「原来挂在哪」，任何设备恢复都能放回。
-- 只存本账号的条目 id，沿用两张表现有的行级安全策略。
-- ⚠️ 必须先于前端发布：前端推送带着这一列，列不存在时整批写入失败。
ALTER TABLE public.bookmarks ADD COLUMN IF NOT EXISTS restore_hint jsonb;
ALTER TABLE public.categories ADD COLUMN IF NOT EXISTS restore_hint jsonb;
