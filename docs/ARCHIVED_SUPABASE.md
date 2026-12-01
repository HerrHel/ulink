# Supabase 已归档（2026-11-30）

## 结论

`supabase/` 历史归档目录与三个只为 Supabase 服务的脚本已于 2026-11-30 从活跃代码树删除，
这是 Supabase 退役路线图的最后一步（P5，全过程见 `docs/SUPABASE_RETIREMENT.md`）。此前：

- 生产后端 2026-10-22 已全量迁到 CloudBase；
- 2026-11-29 / 11-30 前端运行时删除了全部 Supabase 代码、`VITE_BACKEND` 开关与 `@supabase/supabase-js` 依赖；
- 曾夹在 `supabase/functions/` 里的 5 个云函数共享真源（ssrf-guard / cb-auth / share-lock /
  video-adapters / mimo-guard）已于 2026-11-29 迁到 `cloudbase/_shared/`。

删除时目录里剩下的都是纯历史：

| 原路径 | 内容 | 现在的对应物 |
|---|---|---|
| `supabase/migrations/`（39 个） | Supabase 时代的 PG 迁移 | `cloudbase/migrations/20261022000001`～`20261022130001`（首行 `-- 源文件:` 注明来源） |
| `supabase/functions/*/index.ts` | 旧 Deno Edge Functions | `cloudbase/functions/<同名>/`；`share-html` 的对应物是 **`share-ssr`** |
| `supabase/tests/database.test.sql` | pgTAP 不变量断言（CI 门禁已于 2026-10-27 移除） | CloudBase 侧用 `tcb db execute` 核对实际 schema |
| `supabase/email-templates/` | 旧 Supabase Auth 邮件模板 | `cloudbase/email-templates/`（`scripts/apply-cloudbase-email-templates.mjs`） |
| `supabase/verify/`、`config.toml`、`README.md` | 历史校验脚本、本地栈配置、目录说明 | — |
| `scripts/transform-migrations.mjs` | 一次性：把上面的 migrations 转成 CloudBase 版 | 已完成使命 |
| `scripts/migrate-supabase-data.mjs` | 一次性：Supabase → CloudBase 数据搬迁 | 已完成使命 |
| `scripts/sync-email-template.cjs`（`npm run email:sync`） | 把旧模板推到 Supabase 云端 Auth | 发信已走 CloudBase |

## 如何找回

完整快照保留在 tag **`supabase-archive-final`**（指向删除前的提交 `b8b43d13`）：

```bash
# 查看某个文件
git show supabase-archive-final:supabase/migrations/032_sync_delete_guard.sql

# 只恢复目录到工作区（临时查阅，用完删掉，不要再提交回来）
git checkout supabase-archive-final -- supabase

# 或整份检出到旁边
git worktree add ../ulink-supabase-archive supabase-archive-final
```

## 仍与 Supabase 云项目有关的东西

前端与 CI 已与 Supabase 完全解耦，但以下**可选**的运维路径仍可能访问 Supabase 管理 API
（只读本地 `.env` / `.env.local`，不受仓库内配置影响）：

- `scripts/verify-smtp-auth.mjs`：SMTP 密码优先读 `.env.local`，未配置时才回退到 Supabase 管理 API；
- `scripts/apply-cloudbase-email-templates.mjs --from-supabase`：仅在显式传该参数时沿用 Supabase 里存的 SMTP 配置。

**决定删除 Supabase 云项目本身之前**：先确认 SMTP 密码已放在 `.env.local`（或其它自有位置），
再删除——删除不可逆，且之后上面两个回退路径会失效。

## 已同步更新的引用

- `AGENTS.md` / `CLAUDE.md` 的「后端现状」改为「`supabase/` 已删除，见本文」
- `.gitignore` 去掉三条 `supabase/**/README.md` 豁免；本机 Supabase CLI 缓存 `supabase/.temp/` 仍忽略
- `src/__tests__/share-dict-sync.test.ts` 不再读 `supabase/functions/share-html/index.ts`，改为锁 `share-render.ts` 真源自身（双语 key 一致等）
- `functions/_lib/share-render.ts`、`cloudbase/functions/check-link/index.js`、`cloudbase/_shared/*.ts`、
  `ci.yml`、`syncResurrectGuard.test.ts` 中「真源在 / 需与 supabase/… 同步」的现在时描述改为指向新位置或本 tag
- 各云函数头注释「从 `supabase/functions/<fn>/index.ts` 迁移而来」与迁移文件首行 `-- 源文件:` 属于历史叙述，配合本 tag 仍可追溯，保留不改
