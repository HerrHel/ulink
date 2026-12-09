-- 补建 user_security.vault_canary：修复已登录用户无法设置私密空间密码
--
-- 问题（2026-12-09 线上核实）：
--   前端 useVault 读写 user_security.vault_canary（私密空间密码校验串，多设备共享），
--   但这一列只在 Supabase 时代存在，CloudBase 迁移从未建过。线上接口对该列返回
--   `42703 column user_security.vault_canary does not exist`（列存在性检查先于权限检查）。
--   后果：已登录用户设置私密空间密码时 _saveCanaryData 的 upsert 必然失败 →
--   setupVaultPassword 删除本地 canary 并返回 false → 界面提示「设置失败，请重试」，永远设不上。
--   未登录时设置、后来才登录的用户不受影响（解锁优先读本地 canary）。
--
-- 内容只有校验串与 KDF 参数（salt / it / recovery_*），与 master_canary 同性质，不含任何私密数据。
--
-- 列级授权：20261110000001 已把 authenticated 的 UPDATE 收紧到 (master_canary, updated_at)，
--   upsert 冲突走 UPDATE 路径，必须同时放开 vault_canary，否则已有行（启用过 E2E）的用户仍会失败。
--   INSERT 为表级授权，新列自动可插入。banned_until 仍不可改。

alter table public.user_security add column if not exists vault_canary jsonb;

grant update (vault_canary) on public.user_security to authenticated;

comment on column public.user_security.vault_canary is
  '私密空间密码校验串（canary + salt + it + recovery_*），多设备共享；20261209000003 补建。';
