-- 物理删除书签 / 组时，一并删除云端 data_history 里该条目的历史版本
--
-- 问题（2026-12-09 核实，见 docs/VAULT_CLOUD_SYNC_DESIGN.md §5.4）：
--   data_history 只按「每条保留 10 版」与 history.days（免费 7 天 / PRO 365 天）清理，
--   没有任何随主表删除而清理的路径。前端 _permanentDelete 只清本机历史 removeLocalHistory，
--   推送的 delete op 只物理删除主表行。于是：
--   - 「移入私密空间」= 主页永久删除 + 私密空间深拷贝，但云端仍留着最多 10 个明文历史版本
--     （快照只有 username 是 E2E 密文，title / url / notes / 组笔记都是明文）；
--   - 回收站「彻底删除」同样只删了本机历史，云端历史保留到期满，两端不一致。
--
-- 修复：在 bookmarks / sibling_groups 上挂 AFTER DELETE 触发器，按 (user_id, item_id, item_type)
--   删除对应历史。放在数据库层，任何删除入口（同步 delete op、将来的 API、运维脚本）都不会漏。
--   历史面板只对仍存在的条目打开，物理删除后的条目没有任何界面会再读它的历史，不影响现有功能。
--
-- 定义者函数：data_history 开了 FORCE RLS，维护任务 / service_role 触发删除时 auth.uid() 为空，
--   用调用者身份删会被策略过滤成 0 行；定义者属主绕过 RLS（与 record_permanent_delete 同一做法），
--   作用范围由 OLD.user_id 限定，只会删到被删行本人的历史。
-- 注销清理（purge_user_data）会先删主表再删 data_history，触发器在其中做的是重复删除，无副作用。
--
-- 不在本迁移里清存量：已经残留的历史见 20261209000002（单独执行，便于先评估影响行数）。

create or replace function public.purge_item_history_on_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.data_history
   where user_id = old.user_id
     and item_id = old.id
     and item_type = tg_argv[0];
  return old;
end;
$$;

comment on function public.purge_item_history_on_delete() is
  '主表物理删除时清除该条目的云端历史版本（tg_argv[0] = bookmark | group）。'
  '20261209000001，见 docs/VAULT_CLOUD_SYNC_DESIGN.md §5.4。';

-- 触发器函数不需要 EXECUTE 权限，收回默认授权（与 record_permanent_delete 同口径）
revoke all on function public.purge_item_history_on_delete() from public;

drop trigger if exists trg_bookmarks_purge_history on public.bookmarks;
create trigger trg_bookmarks_purge_history
  after delete on public.bookmarks
  for each row execute function public.purge_item_history_on_delete('bookmark');

drop trigger if exists trg_sibling_groups_purge_history on public.sibling_groups;
create trigger trg_sibling_groups_purge_history
  after delete on public.sibling_groups
  for each row execute function public.purge_item_history_on_delete('group');
