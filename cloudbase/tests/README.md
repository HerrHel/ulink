# 数据库契约 / RLS 断言集

```bash
npm run test:db                                            # 全套（约 3–4 秒）
npx vitest run --config vitest.db.config.ts cloudbase/tests/share.test.ts   # 单文件
```

不需要 Docker、不需要本机装 PostgreSQL：用 [PGlite](https://pglite.dev)（WASM 编译的真 PostgreSQL）
在进程内回放 `cloudbase/migrations/` 全部迁移，再以 `anon` / `authenticated` / `service_role`
三种身份逐条断言。审计结论见 [`docs/DB_AUDIT_20261201.md`](../../docs/DB_AUDIT_20261201.md)。

## 怎么跑起来的

| 文件 | 作用 |
| --- | --- |
| `cloudbase-stub.sql` | 复刻 CloudBase 平台对象：三个 API 角色、`auth.uid()`（读会话 GUC `request.jwt.claim.sub`，返回 text）、`auth.users(id bigint, sub text)`、`storage` 桩，以及**平台默认授权**（新表对三角色全开——没有这段，「新表忘了收权」永远测不出来） |
| `global-setup.ts` | 回放一次全部迁移并落快照，按「桩 + 迁移内容」哈希缓存在 `node_modules/.cache/ulink-pg/`；任何一个迁移回放失败即整套红 |
| `harness.ts` | `run(db, role, uid, sql)`：单事务内 `SET LOCAL ROLE` + 写入身份 GUC，返回行或 SQLSTATE |

## 文件分工

| 文件 | 覆盖 |
| --- | --- |
| `privileges.test.ts` | 权限面**白名单快照**：anon 零表权限、无 RLS 表零授权、FORCE RLS、anon / authenticated 可执行函数清单、定义者函数钉 `search_path`、带 `p_uid` 的开放函数必须比对 `auth.uid()`、策略形态 |
| `rls.test.ts` | 5 张用户表 × 7 项越权矩阵（读 / 改 / 删他人、冒名插入、改归属、anon、空身份），只读侧表，墓碑防复活 |
| `share.test.ts` | 公开分享 RPC 列白名单、密码 / 删除 / 未公开过滤，gid 跨租户碰撞，封禁对分享入口的约束 |
| `billing.test.ts` | 22 个 service 专用 RPC 对 anon / authenticated 不可达；下单、结算、迟到回调、注销用户订单、退款、兑换码 |
| `quota.test.ts` | 两段式预扣、终身试用、日 / 月功能额度及退还对称、限流清理口径、账号时区（10 个含夏令时 / ±14h 时区的不变量） |
| `lifecycle.test.ts` | 注销清理覆盖面、备份覆盖面与可灌回、旧身份认领、迁移链可重建性、加锁序静态断言 |

## 约定

- **新增 API 可调函数 / 关闭 RLS 的表 / 新的用户表**，`privileges.test.ts` 的白名单会变红：在 PR 里更新白名单并写明理由，这是有意的评审关卡。
- `it.fails('[F-xx] …')` = 审计确认、尚未修复的问题。用例写的是**正确行为**，当前按预期失败；修复后它会转红，提示删掉 `.fails`。
- 注销清理的残留表写成快照（`lifecycle.test.ts`），新表漏清会立刻变红。

## 与线上的差异（解读结果时注意）

- 迁移以超级用户执行，定义者函数属主绕过 RLS。线上属主同样必须绕过（否则公开分享 RPC 读不到数据），所以行为一致。
- PGlite 是单连接：死锁 / 加锁序只能静态断言（`lifecycle.test.ts` 末段），真并发需要在真实 PG 上另做压测。
- `now()` 不能伪造：跨日 / 跨月 / 跨时区只断言与当前时刻无关的不变量。
- 平台 `auth` / `storage` 为最小桩，只保证迁移里引用到的形态。
