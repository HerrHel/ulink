-- 一次性清理：删除主表里已不存在的条目的云端历史（20261209000001 上线前残留的部分）
--
-- 背景见 20261209000001：在此之前，移入私密空间 / 彻底删除的条目，云端 data_history 仍保留
-- 最多 10 个明文历史版本，直到 history.days 期满。触发器只管以后的删除，存量要单独清。
--
-- 「孤儿」= 同 user_id 下，bookmark 历史在 bookmarks 里找不到同 id 的行，group 历史在
--   sibling_groups 里找不到同 id 的行。软删除（deleted_at 非空，在回收站里）的行仍存在，
--   它们的历史保留，不受影响。
--
-- 只清 1 小时前写入的历史：推送时 _saveHistory 先于主表 upsert 发出，一个刚新建、主表行
--   还没落地的条目会短暂表现为「孤儿」，留出时间窗避免误删它的第一条历史。
--
-- 执行前可先评估影响行数（只读）：
--   select item_type, count(*) from public.data_history h
--    where h.created_at < now() - interval '1 hour'
--      and ((h.item_type = 'bookmark' and not exists (select 1 from public.bookmarks b
--              where b.user_id = h.user_id and b.id = h.item_id))
--        or (h.item_type = 'group' and not exists (select 1 from public.sibling_groups g
--              where g.user_id = h.user_id and g.id = h.item_id)))
--    group by item_type;
--
-- 可重复执行（幂等）。

delete from public.data_history h
 where h.created_at < now() - interval '1 hour'
   and h.item_type = 'bookmark'
   and not exists (
     select 1 from public.bookmarks b
      where b.user_id = h.user_id and b.id = h.item_id
   );

delete from public.data_history h
 where h.created_at < now() - interval '1 hour'
   and h.item_type = 'group'
   and not exists (
     select 1 from public.sibling_groups g
      where g.user_id = h.user_id and g.id = h.item_id
   );
