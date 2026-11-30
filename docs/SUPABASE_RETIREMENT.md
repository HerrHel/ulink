# Supabase 垫片安全退役路线图

> 起草：2026-11-29 · 基线：`main@34968e4c`
>
> **进度**：P0 ✅ · P1 ✅ · P2 ✅（2026-11-29）· P3 ✅ · P4 ✅ · P5 ✅（2026-11-30）—— **退役完成**；唯一保留项是 P5-4「是否删除 Supabase 云项目本身」，留给你决定。各阶段记录见文末「执行记录」
>
> 目标：把前端运行时、测试与 CI 里「Supabase 形态」整条兼容链卸掉，生产行为零变化。
> 原则：**先翻转护栏，再删代码**；每步一个可单独 revert 的 PR；每步都有可量化的出口条件。

---

## 0. 盘点结论（现状事实，均已在仓库核对）

### 0.1 规模

| 范围 | 涉及 | 说明 |
|---|---|---|
| 运行时直接 `import { supabase }` | 11 个模块 | authDriver、dbApi、syncRemotePort、useSyncRealtime、useDeadLinkChecker、errorReporter、imageStorage、jinaReader、videoExtract、deepVideoExtract、mimoStream |
| 运行时后端开关 `isCloudBaseBackend()` | 21 个文件 | 另有 usePayment / useRedeem / usePurchasePlans / useAccountDeletion / useSharePassword / share store / SettingsFeedbackModal 等 |
| `@supabase/supabase-js` 类型引用 | 2 处 | `stores/auth.ts`、`lib/authDriver.ts` 的 `Session` / `User` |
| 读 `VITE_SUPABASE_*` 的运行时代码 | 9 处 | 含 AI 请求头里的 `apikey`、反馈接口、图片白名单前缀、`edgeFnUrl` |
| 单测 `vi.mock(lib/supabase)` | 44 / 458 个文件 | CloudBase 形态下这些 mock 是惰性的（CI `unit-cloudbase` 全绿即证明） |
| 单测按形态分叉（`isCloudBaseForm` + runIf/skipIf） | 3 个文件 | 契约真不同的地方（realtime vs 60s 轮询等） |
| 钉死 `createSupabaseAuthDriver()` 的单测 | 2 个文件 | 测 store 逻辑，与后端无关 |
| E2E 走 `supabaseMock` | 3 个 spec | `l1-sync-mock`、`ai-chat`、`file-drop` |
| E2E 走真 Supabase | 1 个 spec | `l2-sync-real`（`LV_E2E_L2=1`，生产早已不是这个后端） |

### 0.2 双套维护的真实成本

- **默认单测套件跑的是非生产形态**：`vitest.config.ts` 把 `VITE_BACKEND` 钉成 `''`（Supabase），生产形态靠 `vitest.cloudbase.config.ts` 再全量跑一遍 → CI 每次推送跑两遍约 5900 条单测（`unit` 3 分片 + `unit-cloudbase` 3 分片），**覆盖率门槛也是按非生产形态算的**。
- **默认 E2E（`npm run test:e2e`，dev server）同样是 Supabase 形态**，生产形态只在 `LV_E2E_PROD=1` 那 6 个 spec 里覆盖。
- 新写测试要同时满足两种形态（`backendForm.ts` 的注释就是这条成本的说明书）。

### 0.3 包体：依赖已摇掉，分支没摇掉

`supabase.ts` 已用构建期常量让 `createClient` 不进包（产物里无 `postgrest` / `GoTrue` / `realtime/v1` 指纹，这一点已经做对了）。**但其余 Supabase 分支全部还在生产包里**，因为 `isCloudBaseBackend()` 是跨模块函数调用，压缩器不会跨 chunk 内联常量。`dist/` 实测：

| 指纹 | 命中 chunk | 内容 |
|---|---|---|
| Supabase 项目 URL + anon key | 3 个 | `SettingsPanel`（反馈接口 Supabase 分支）、`authDriver`（`edgeFnUrl` 的 `functions/v1` 分支）、`data`（图片旧前缀白名单） |
| `Supabase 未配置` | 1 个 | `authDriver` chunk 内整个 null client Proxy |
| `functions/v1` | 2 个 | 同上 |

即：Supabase 驱动、Supabase 同步端口、Realtime channel 管理、`functions.invoke` 分支等都在下发，只是永远不执行。

### 0.4 ⚠️ 三个不能误删的东西（删错即回归）

1. **`supabase/functions/` 不是纯归档**。`scripts/build-fn-assets.mjs` 以其中的 TS 为**唯一真源**派生线上云函数代码：
   - `check-link/ssrf-guard.ts` → check-link / jina-proxy / extract-video 的 `ssrf-guard.js`（SSRF 防御，53 个单测覆盖的是 TS 那份）
   - `_shared/cb-auth.ts` → jina-proxy / extract-video / mimo-chat 的 `cb-auth.js`
   - `mimo-chat/mimo-guard.ts`、`extract-video/video-adapters.ts` 同理
   CI 的 `Derived fn assets (no drift)` 步骤依赖它。**整目录删除 = 安全代码真源消失。**
2. **存量笔记里的旧 Supabase 图片 URL**：`imageStorage.ts` 的双前缀白名单让 `https://<ref>.supabase.co/storage/v1/object/public/group-images/…` 继续可读。这是**用户数据兼容**，不是垫片；在数据迁移完成前必须保留（但可改为硬编码常量，不再依赖 env）。
3. **旧身份认领**：`claimLegacyIdentity` 与 `dataOwner.ts` 的「疑似 Supabase 旧身份」询问，跑在 CloudBase 侧，处理的是用户 uuid → CloudBase sub 的映射。名字里带 Supabase，但**不属于本次退役范围**，另行日落。

### 0.5 顺带发现的护栏缺口

- `e2e/cloudbase-account-switch.spec.ts`（跨账号隔离）**不在 CI 的 prod E2E 列表里**（`ci.yml` 第 200 行只列了 6 个 spec），文档写着有覆盖，实际 CI 从不跑。
- `src/config/urls.ts` 的 `SHARE_FUNCTION_BASE` 零引用，纯死代码。

---

## 1. 路线图总览

```
P0 护栏与审计 ──► P1 真源搬家 ──► P2 测试形态翻转 ──► P3 运行时逐模块删分支 ──► P4 依赖/配置清扫 ──► P5 归档与收尾
 (不改行为)       (产物字节不变)    (只动测试/配置)      (每模块一个 PR)           (删包、删开关)       (删目录、改文档)
```

依赖关系：P1 与 P2 互不依赖，可并行；P3 必须在 P2 之后（否则默认套件会大面积转红，失去逐步验证能力）；P4 在 P3 全部完成后；P5 最后。

**全程通用门禁**（每个 PR 都要过）：`npm run lint`、`npm run typecheck`、`TZ=UTC` 下 `npm run test` 与 coverage、`npm run test:e2e`、`LV_E2E_PROD=1` prod E2E、`node scripts/build-fn-assets.mjs && git diff --exit-code cloudbase/functions`，外加下面 P0 新增的包体指纹检查（计数只能单调下降）。

---

## P0 · 护栏与审计（不改任何运行时行为）

| # | 动作 | 出口条件 |
|---|---|---|
| P0-1 | 新增 `scripts/check-bundle-legacy.mjs`：扫 `dist/assets/*.js`，统计 Supabase 指纹（项目 ref、anon key 前缀、`functions/v1`、`Supabase 未配置`、`supabase.channel` 等）并输出计数；CI build 后以 **advisory**（不阻断）运行，记录基线 | 基线入库：项目 URL 3 chunk、`functions/v1` 2 chunk、null client 1 chunk |
| P0-2 | 把 `cloudbase-account-switch.spec.ts` 补进 `ci.yml` prod E2E 列表 | CI 绿；P2 删 L1 后它是跨账号隔离的主护栏 |
| P0-3 | **数据审计**（只读 SQL，在 CloudBase PG 跑）：统计 `sibling_groups.notes` 中含 `supabase.co/storage/v1/object/public/group-images/` 的行数与涉及用户数；同时确认 Supabase 项目当前是否在线、Storage 是否还能读 | 得到数字，进入决策 D1 |
| P0-4 | 记录包体基线：`dist/` 总 gzip 体积与 `authDriver` / `data` / `SettingsPanel` 三个 chunk 体积 | 作为 P3 收益的对照 |

### 决策 D1：旧图片怎么处理（需你拍板）

- **A（推荐，若 P0-3 数字非零且 Supabase 仍在线）**：写一次性服务端迁移（云函数或本地脚本）：把旧对象拷进 CloudBase `group-images` 同路径，再改写 notes 中的 URL 前缀，并 `bump updated_at` 让各端拉到新内容。迁移完成并观察一个同步周期后，前端白名单才可删。
- **B**：保留白名单为硬编码常量（不读 env），无限期只读兼容；Supabase 项目必须保持在线，图片才不会挂。
- **C**（若 P0-3 为 0）：白名单随 P3-e 直接删除。

---

## P1 · 真源搬家（产物字节零变化）

| # | 动作 | 出口条件 |
|---|---|---|
| P1-1 | `git mv` 把 `ssrf-guard.ts`、`_shared/cb-auth.ts`、`mimo-guard.ts`、`video-adapters.ts`（及其被 import 的同目录依赖）搬到 `cloudbase/_src/`（命名可议），改 `build-fn-assets.mjs` 的 `from:` 路径与相关单测 import 路径 | `node scripts/build-fn-assets.mjs` 后 `git diff --exit-code cloudbase/functions` **零 diff**；对应单测数量不变 |
| P1-2 | 核实 `scripts/transform-migrations.mjs`（把 `supabase/migrations` 转成 CloudBase SQL）已无人使用（`cloudbase/migrations` 91 个 vs 来源 39 个，新迁移已直接写 CloudBase）；确认后标注退役，P5 删除 | 文档注明「新迁移只写 `cloudbase/migrations/`」 |
| P1-3 | 更新 `supabase/README.md`、AGENTS.md：去掉「真源在 supabase/」的说法 | — |

完成后 `supabase/` 才真正成为可删除的历史目录。

---

## P2 · 测试形态翻转（只动测试与配置，不动 `src/` 运行时）

核心：**让默认套件 = 生产形态**，Supabase 形态降级为临时第二配置，P3 结束时整体删除。

| # | 动作 | 出口条件 |
|---|---|---|
| P2-1 | `vitest.config.ts` 默认 env 改为 CloudBase 形态（即现 `vitest.cloudbase.config.ts` 的 env）；新建临时 `vitest.supabase.config.ts`（反向覆盖），原 `test:cloudbase` 脚本改名 `test:legacy-supabase` | 两套各自全绿，用例总数与改前一致 |
| P2-2 | CI：`unit`（带 coverage 门槛）跑新默认＝生产形态；`unit-cloudbase` 改为跑 legacy 配置，标注「P4 删除」 | coverage 门槛**按生产形态**重新取基线（Supabase 分支在生产形态下不执行，覆盖率会暂时下降，属预期；先按实测值下调，P3 删分支后回升再调回） |
| P2-3 | 两个钉 `createSupabaseAuthDriver()` 的单测改为注入 fake driver（`__setAuthDriverForTest`），断言 store 行为而非 Supabase 调用形状 | 两套配置下均绿 |
| P2-4 | E2E 默认（dev server）形态翻转为 CloudBase：playwright L1 env 改 `VITE_BACKEND=cloudbase` + 假 `VITE_CLOUDBASE_FN_BASE`；`ai-chat`、`file-drop` 两个 spec 从 `supabaseMock` 迁到 `cloudbaseMock`（mimo-chat SSE、云函数路由按 fn base 拦截；`supabaseMock` 已有 CloudBase 会话键分支可复用） | `npm run test:e2e` 全绿且 `failOnFlakyTests` 下无重试通过 |
| P2-5 | 删除 `l1-sync-mock.spec.ts`（被 `cloudbase-sync.spec.ts` 取代；删除前逐条对照用例，缺的场景补进 cloudbase-sync）、`l2-sync-real.spec.ts` + `helpers/l2Session.ts`（对着已不承载生产的后端做真联调没有意义） | 用例对照表随 PR 附上；`supabaseMock.ts` 引用数归零后删除 |

---

## P3 · 运行时逐模块删 Supabase 分支（每条一个 PR，从叶子到根）

每个 PR 的固定动作：删分支 → 删对应 `vi.mock(lib/supabase)`（已惰性，删了不影响断言）→ 合并对应 runIf/skipIf 成单条断言 → legacy 配置里该模块相关用例同步删除 → 包体指纹计数下降。

| # | 模块 | 要点 | 风险 |
|---|---|---|---|
| P3-a | 死代码 | `SHARE_FUNCTION_BASE`；`cloudbase.ts` `edgeFnUrl()` 的 `functions/v1` 分支；`SettingsFeedbackModal` 的 Supabase fetch 分支与 `FEEDBACK_ENDPOINT/ANON_KEY` | 低 |
| P3-b | 调用通道 | `errorReporter`、`useDeadLinkChecker` 改为只走 `invokeCbFunction`；`jinaReader` / `videoExtract` / `deepVideoExtract` / `mimoStream` 去掉 `apikey: VITE_SUPABASE_ANON_KEY` 请求头，`isSupabaseConfigured` 门控换成 `isCloudBaseConfigured`；`usePayment` / `useRedeem` / `usePurchasePlans` / `useAccountDeletion` / `useSharePassword` 去非 CloudBase 分支 | 中：**先在 prod E2E / 线上抓包确认云函数不校验 `apikey` 头**再删 |
| P3-c | 数据层 | `dbApi` 的 `dbFrom/dbRpc` 去分支；删 `createSupabaseSyncPort`；`syncShare` 直连 supabase 处改走 `dbRpc`；`useSyncRealtime` 删 channel 代码，仅保留 CloudBase 的轮询降级 | 中高：同步是核心链路，依赖 `cloudbase-sync` / `cloudbase-security` / `cloudbase-account-switch` 三个 prod spec 兜底 |
| P3-d | 认证 | 删 `createSupabaseAuthDriver`、`getApiToken` 末尾的 `supabase.auth.getSession()` 兜底；`Session` / `User` 改为 `authDriver.ts` 自有类型（`mapSession` 已是唯一边界，字段集以 store 实际读取为准）；`stores/auth.ts` 去掉 `@supabase/supabase-js` 类型 import | 中：auth store 用例多，类型替换先行、逻辑删除后行，可拆两个 PR |
| P3-e | 图片 | `imageStorage` 删 Supabase Storage 分支；旧前缀白名单按 D1 处理（B 方案：改为硬编码常量，不再读 env） | 依 D1 |
| P3-f | 根 | 删 `lib/supabase.ts`、`isSupabaseConfigured`；`isCloudBaseBackend()` 全部调用点内联为真后删除函数；删 `__tests__/helpers/backendForm.ts` | 低（前面都做完后只是收尾） |

**P3 出口**：`git grep -n "lib/supabase\|isCloudBaseBackend\|isSupabaseConfigured" src` 为空；包体指纹中项目 URL 仅剩 D1-B 的白名单常量（或为零）、`functions/v1` 与 null client 为零。

---

## P4 · 依赖与配置清扫

| # | 动作 | 备注 |
|---|---|---|
| P4-1 | `package.json` 移除 `@supabase/supabase-js`，更新 lockfile；删 `vite.config.ts` manualChunks 中的 `@supabase` 分组 | `npm ci && npm run build` 通过 |
| P4-2 | `.env.production` / `.env.example` 删 `VITE_SUPABASE_URL/ANON_KEY` 与 `VITE_BACKEND`；`vitest.config.ts`、`playwright.config.ts` 删对应注入 | ⚠️ **保留 `VITE_OVERSEAS_PROBE_URL`**：死链检测的海外探针（Cloudflare Pages `ulink-probe`）与 Supabase 无关，删了会让「被墙」判定退化为「未确认」（2026-11-29 核实） |
| P4-3 | 删 `vitest.supabase.config.ts`、`test:legacy-supabase` 脚本与 CI `unit-cloudbase` 三个分片 | CI 每次推送少跑一遍全量单测 |
| P4-4 | P0-1 的指纹检查从 advisory 改为**阻断**，防止回潮 | — |
| P4-5（**决策 D2**） | CSP `connect-src` 去掉 `wss://*.supabase.co`（`vite.config.ts`、`public/privacy.html`、`terms.html`、`extension-guide.html` 四处）；`'self' https:` 维持不动 | CLAUDE.md 要求 connect-src 勿私自收紧，这一项需你确认；去掉的只是已无代码使用的 Realtime 源 |

---

## P5 · 归档目录与收尾

| # | 动作 |
|---|---|
| P5-1 | 打 tag `supabase-archive-final` 后删除 `supabase/` 剩余内容、`scripts/migrate-supabase-data.mjs`、`scripts/transform-migrations.mjs`（历史可从 tag 取回，参照 `docs/ARCHIVED_CLI.md` 的做法写一份 `docs/ARCHIVED_SUPABASE.md`） |
| P5-2 | 更新 CLAUDE.md / AGENTS.md：删除「Supabase 仅为历史迁移来源」「L1 注入 mock Supabase URL」「`LV_E2E_L2`」等描述，两者同步 |
| P5-3 | 云函数里大量注释提到 Supabase（`cb-auth.js`、`share-ssr` 等）——只改误导性的，不做全量注释清洗 |
| P5-4（你的操作） | D1 完成且线上观察期过后，再决定暂停/删除 Supabase 云项目本身。**不可逆**，放在最后 |

**范围外**（另立任务）：`functions/api/*`、`wrangler.toml`、`probe-pages/` 属于 Cloudflare 退役遗留，其中 `functions/_lib/` 仍被 share-ssr / ai-api 依赖，不在本次处理。旧身份认领（0.4-3）单独日落。

---

## 2. 预期收益

- **CI**：去掉 `unit-cloudbase` 三个分片，单测从每次两遍降为一遍；默认 E2E 测的就是线上形态。
- **维护**：新测试只需写一种形态；`backendForm.ts`、`supabaseMock.ts`、`l2Session.ts`、legacy 配置全部消失；44 个测试文件里的惰性 mock 清空。
- **包体**：去掉 3 个 chunk 中的 Supabase 分支、null client Proxy、Supabase 同步端口与 Realtime 管理代码，以及项目 URL / anon key 的下发。具体 KB 以 P0-4 基线对比 P3 结束后的实测为准（这里不预估数字）。
- **安全面**：生产包不再携带 Supabase anon key 与端点；CSP 少一个外部源（若 D2 通过）。

## 3. 回滚策略

- P0–P4 每个 PR 都只改前端/测试/配置，`git revert` 即可回到上一步；服务端数据不受影响。
- 唯一碰数据的是 D1-A 的图片迁移：迁移脚本先 dry-run 输出变更清单，旧对象不删，URL 改写可按清单反向恢复。
- 部署仍走 CI（测试全绿才发），线上用 `npm run check:prod` 自检。

---

## 执行记录

### P0（2026-11-29）

- **P0-1 / P0-4**：新增 `scripts/check-bundle-legacy.mjs` + 基线 `scripts/bundle-legacy-baseline.json`，CI `lint-test` 在 Build 之后跑「Bundle legacy fingerprints (no regrowth)」。比路线图原计划更严一档：**直接阻断，但只拦回潮**（任一指纹出现次数超过基线即红），下降不报错，只提示用 `--update` 下调。按出现次数而不是 chunk 数判，避免分包变化引起误报。
  基线（`main@34968e4c` 当日构建）：`supabase-host` 3、`supabase-anon-key` 5（`app` / `cloudAiClient` / `SettingsPanel`，即 AI 请求头里的 `apikey` 与反馈接口）、`edge-functions-v1` 2、`null-client` 1、`supabase-js-internals` 0；87 个 JS chunk，3255 KB，gzip 1090 KB。
- **P0-2**：`cloudbase-account-switch.spec.ts` 已加入 CI 的 prod E2E 列表。
- **P0-3 数据审计**（只读，生产库 `tcb db execute`，只统计行数，不读内容）：

  | 查询 | 结果 |
  |---|---|
  | `sibling_groups.notes` 含旧 Supabase 图片 URL | **0** 行（含 CloudBase 图片 URL 的有 1 行） |
  | `bookmarks.notes` 含旧 Supabase 图片 URL | **0** |
  | `data_history.data` 含旧 Supabase 图片 URL | **0** |
  | 任意 notes 含 `supabase.co` | **0** |
  | 非 HTML（疑似密文）的组笔记 | **0** |

  **D1 结论 → 方案 C**：云端没有存量旧 URL，P3-e 可以直接删除白名单。剩下的风险只在「从未同步过的纯本地数据」：P3-e 动手前先确认白名单不匹配时的行为是「保留原样」还是「剥掉 `<img>`」。如果是后者，先改成保留原样再删白名单。

### P1（2026-11-29）

- 5 个真源 `git mv` 到 `cloudbase/_shared/`（与另一会话新建的 `http-kit.ts` 同目录、同约定）：`ssrf-guard.ts`、`cb-auth.ts`、`share-lock.ts`、`video-adapters.ts`、`mimo-guard.ts`。改了 `build-fn-assets.mjs` 的 `from:`、`video-adapters.ts` 的相对 import、`functions/_lib/probe-core.ts` 与 `functions/api/extract-metadata.ts`、6 个单测（含 ai-eval），以及 4 个历史 Deno 入口 `supabase/functions/*/index.ts`。
- 验证：重新生成派生资产后，`cloudbase/functions/**` 与 `probe-pages/functions/**` 的 diff **只有注释行**（文件头的「从 … 生成」和 esbuild 的模块路径注释），可执行代码字节不变；相关 7 个单测文件 170 条在两种后端形态下都通过；`typecheck` 通过。
- P1-2：`transform-migrations.mjs` 已在头部标注退役（最后一次改动和 `supabase/migrations` 冻结都在 2026-10-22），P5 随目录删除。
- `supabase/` 现在剩下的引用：`share-dict-sync.test.ts` 读 `functions/share-html/index.ts`（P5 删目录前要先改这个测试）。

### P2（2026-11-29）

- **P2-1 单测默认形态翻转**：`vitest.config.ts` 默认 env 改为 `VITE_BACKEND=cloudbase` + 假 envId / publishable key（即原 cloudbase 配置的 env）。原 `vitest.cloudbase.config.ts` 经 `git mv` 改为 `vitest.supabase.config.ts`（反向覆盖为 Supabase 形态，不收集覆盖率）。脚本 `test:cloudbase` 改名为 `test:legacy-supabase`。
- **P2-2 CI**：`unit` + `coverage` 现在按生产形态判门槛；`unit-cloudbase` 改名为 `unit-legacy-supabase`，跑旧形态，`deploy.needs` 同步改了（main 没有分支保护和 ruleset，改名不会卡合并）。**覆盖率门槛不用下调**：生产形态实测 语句 78.91 / 分支 69.35 / 函数 75.72 / 行 81.54，现有门槛 75 / 65 / 72 / 78 照常通过。路线图原先预期翻转后覆盖率会下降，实际没有发生。
- **P2-3**：`stores/auth.test.ts`、`auth-lifecycle.test.ts` 去掉 `createSupabaseAuthDriver` + Supabase SDK mock，改成驱动层 fake，断言 store 交给 `AuthDriver` 的参数（如 `sendOtp(email, captcha)`、`signInWithOAuth('github', …/app)`、`updateUserMeta({ avatar })`）。42 条用例在两种形态下都通过。
- **P2-4 E2E dev 默认形态翻转**：`playwright.config.ts` 的 dev env 改为 CloudBase 形态（假 envId / publishable key / 基址 `test.ulink.ren`）。新增 `e2e/helpers/cloudbaseSession.ts`（`installCloudBaseSession` + `gotoAppSignedIn`：`cloudbaseMock` 内存云端 + 真实 UI 密码登录），`ai-chat`（6 条）和 `file-drop`（4 条）从 `supabaseMock` 迁过来。`cloudbaseMock` 的云函数兜底从 `ulink.ren` 扩到 `*.ulink.ren`，这样 dev 下的假基址也不会真实出站。
  - 没走 `supabaseMock` 现成的 CloudBase 分支（手工往 localStorage 塞 `credentials_*`）：实测在 CloudBase 形态下登录态恢复不了，还会触发「本地数据归属已变更」整页重载，3 个 spec 每次都失败。
  - **顺带修了一个线上 bug**（`AuthModal.vue`）：`.auth-pw-slot--open{visibility:visible}` 盖过了 `.modal-mask` 关闭时的 `visibility:hidden`。结果是密码登录后弹窗关掉，屏幕中央留下一个**透明但能接住点击**的密码框，吞掉后续确认框「确定」的点击（拖入导入书签时复现）。改成 `visibility:inherit`。
- **P2-5**：删除 `l1-sync-mock.spec.ts`、`l2-sync-real.spec.ts`、`helpers/supabaseMock.ts`、`helpers/l2Session.ts`，以及 `playwright.config.ts` 的 `LV_E2E_L2` 分支和 `.env.example` 的 L2 段。删除前做了用例对照：L1 happy path 的「设置抽屉显示登录邮箱 / 同步状态非失败」、冲突横幅的「同步冲突文案 / 保留本地 + 使用云端两个按钮 / 处理后横幅收起」，已补进 `cloudbase-sync.spec.ts` 的往返和冲突用例。同步类 spec 仍只在 prod 跑（避免 CI 重复跑两遍），skip 原因已更新。
- **验证**：dev 默认 E2E 41 passed / 15 skipped（CI 参数：重试 2 次 + `failOnFlakyTests`）；CI 的 prod E2E 列表（7 个 spec）39 passed；包体指纹与基线一致；`lint`、`lint:scripts`、`typecheck` 通过。两套全量单测各有 3 条失败，都在 `useInlineRename.test.ts`：另一个会话未提交的改动把 `setEditInputRef` 改成了 `el instanceof HTMLInputElement`，测试里的假 input 被判为 null，与本次改动无关。排除这个文件后，生产形态 6541 条用例通过、覆盖率门槛通过。
- **留给 P3**：`src/main.ts` 的 DEV-only `__LV_E2E__.addConflict` 钩子已经没有 E2E 在用了（原 `l1-sync-mock` 专用），可以随 P3 一并删除。

### P3 + P4（2026-11-30）

**前端运行时已无 Supabase 代码**：`src/lib/supabase.ts`、`isCloudBaseBackend()`、`VITE_BACKEND` 开关、`@supabase/supabase-js` 依赖全部删除。

- **P3-a**：删 `SHARE_FUNCTION_BASE`（零引用）、`edgeFnUrl` 的 `functions/v1` 分支、反馈弹窗的 Supabase Edge Function 分支（`send-feedback` 只走 `invokeCbFunction`）。
- **P3-b**：`errorReporter` / `useDeadLinkChecker` 只走 `invokeCbFunction`；`jinaReader` / `mimoStream` / `videoExtract` / `deepVideoExtract` 去掉 `apikey: <Supabase anon key>` 请求头与 `isSupabaseConfigured` 门控（已核实云函数只在 CORS 预检里允许 `apikey` 头，从不读取）；`usePayment` / `useRedeem` / `usePurchasePlans` / `useAccountDeletion` / `useSharePassword` / `share` store / `deepMediaUpload` 去掉「非 CloudBase 即退出」守卫。
- **P3-c**：`dbApi` 返回类型从 supabase-js 推导改为 `cloudbase.ts` 自有的 `RdbBuilder<T = any>`（行类型 any 与原无类型客户端同语义，调用侧零改动）；删 `createSupabaseSyncPort`；`useSyncRealtime` 重写为只含 CloudBase 60s 轮询——删除 Supabase Realtime channel、`_handleRealtimeChange` 推送处理器（约 300 行，只能经 channel 触发，生产从未执行）、代际过滤与指数退避重连，以及随之成为孤儿的 `syncDedup._findContentDuplicate`。
- **P3-d**：删 `createSupabaseAuthDriver` 与 `getApiToken` 末尾的 `supabase.auth.getSession()` 兜底；`Session` / `User` 改为 `authDriver.ts` 自有的 `AuthSession` / `AuthUser`。
- **P3-e（偏离 D1=C，有意为之）**：删 Supabase Storage 分支，但**旧 Supabase 图片 URL 的识别保留为一条通用正则**（不再读 `VITE_SUPABASE_URL`、不写死项目 ref）。原因：编辑器只把 `isGroupImageUrl` 放行的 `<img>` 解析为图片节点，不放行的会在打开笔记时被丢弃；云端审计为 0，但「从未同步过的纯本地旧笔记」无法审计，删掉识别会让它们在下次编辑时静默丢图。已加单测锁住（`imageStorage.test.ts`「isGroupImageUrl 白名单」），注释写明这不是遗留代码。
- **P3-f**：删 `lib/supabase.ts`、`isCloudBaseBackend()`、`__tests__/helpers/backendForm.ts`、`lib/supabase.test.ts`，以及 `src/main.ts` 的 DEV-only `__LV_E2E__` 钩子。测试侧：26 个文件的残留 `vi.mock('lib/supabase.js')` 直接删除；12 个把 mock 出来的 `supabase` 当假数据库用的文件改为文件内 `vi.hoisted` 定义的 `fakeDb`；`cloudbaseEnvSwitch.test.ts` 改为只锁 CloudBase 数据访问路径。
- **测试的连带修正（重要）**：有 5 个测试文件（`security-module4-audit-fixes` 的 2 条 `purgeAccount`、`billing-prep`、`jinaReader`、`mimoClient`）的登录令牌**一直是经 `getApiToken` 末尾的 Supabase 兜底拿到的**——兜底删除后改为在 `authDriver` 层提供令牌（`getApiToken` mock 或注入驱动），走生产同一路径，断言不变。`usePayment` 的「非 CloudBase → not_configured」用例改为测仍存在的「云函数基址为空 → not_configured」。
- **P4-1**：`package.json` 移除 `@supabase/supabase-js`（lockfile 移除 9 个包：supabase-js 及其 auth/functions/phoenix/postgrest/realtime/storage 子包 + iceberg-js）；删 `vite.config.ts` 的 `@supabase` 分包规则。
- **P4-2**：`.env.production` / `.env.example` 删 `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` / `VITE_BACKEND`；`vitest.config.ts`、`vitest.ai-eval.config.ts`、`playwright.config.ts` 删对应注入。`VITE_OVERSEAS_PROBE_URL` 按约定保留。
- **P4-3（提前执行）**：原计划 P3 期间保留旧形态套件作安全网、逐模块修剪；实际在 P3 删完 `isCloudBaseBackend()` 后旧形态已无分支可测（反而会因 publishable key 置空大面积误报），所以与 P3 一起删除：`vitest.supabase.config.ts`、`test:legacy-supabase` 脚本、CI `unit-legacy-supabase` 三个分片，`deploy.needs` 同步改为 `[lint-test, coverage, e2e]`。**CI 每次推送少跑一遍全量单测。**
- **P4-4**：包体指纹基线下调到全 0（`scripts/bundle-legacy-baseline.json`），CI 已是「超过基线即红」，此后任何 Supabase 端点 / anon key / null client 回到生产包都会被拦。
- **验证**：`typecheck`、`lint`、`lint:scripts` 通过；单测 466 文件 6502 passed / 32 skipped，覆盖率 语句 79.23 / 分支 69.75 / 函数 76.15 / 行 81.89（均高于门槛 75/65/72/78，且比 P2 时略升）；生产构建后 Supabase 指纹 5 项全部为 0（基线 3/5/2/1/0）；dev E2E 41 passed / 15 skipped（CI 参数）；CI 的 prod E2E 列表 39 passed。
- **包体**：JS 总量 3254.8 KB → 3236.9 KB（gzip 1090.4 → 1084.5 KB）。注意这是与 P0 基线的直接比较，期间其他会话也有代码进出，不全是退役的贡献；退役本身的确定收益是上面 5 项指纹归零（项目 URL、anon key、Edge Function 端点、null client 不再下发）。
- **新发现（P5 前置条件；2026-11-30 复核后降级为「可选回退」，见 P5 记录）**：运维脚本 `scripts/verify-smtp-auth.mjs` 默认从 **Supabase 管理 API** 读取 SMTP 密码，`apply-cloudbase-email-templates.mjs` 也读本地 `.env` 的 `VITE_SUPABASE_URL` + `SUPABASE_ACCESS_TOKEN`。它们只读本地 `.env`（不受 `.env.production` 改动影响），但**删除 Supabase 云项目（P5-4）之前必须先把 SMTP 密码的来源迁走**，否则发信排障工具会失效。

**仍待处理**：P4-5（CSP 去掉 `wss://*.supabase.co`，决策 D2，需要你确认）；P5（删 `supabase/` 归档目录、迁移脚本，改 `share-dict-sync.test.ts` 不再读 `supabase/functions/share-html/index.ts`，处理上面的 SMTP 依赖后再考虑 Supabase 云项目本身）。

### D2 + P5（2026-11-30）

- **D2（按推荐执行）**：CSP `connect-src` 去掉 `wss://*.supabase.co`，保留 `'self' https:`（死链 `checkDirect` 直连任意 URL 所需，按约定不收紧）。改了 `vite.config.ts`（构建注入页面 meta 的唯一来源）、`public/privacy.html` / `terms.html` / `extension-guide.html` 各自写死的 meta、退役的 `public/_headers`，以及 `edge-headers` 云函数源码（该函数 2026-11-12 起不在入口路径上，**未部署**，仅保持源码一致）。前端已无任何 WebSocket（CloudBase SDK 只注册 auth / storage / rdb），dev HMR 同源 ws 由 `'self'` 覆盖。
- **P5-1**：打本地 tag `supabase-archive-final`（指向 `b8b43d13`，删除前完整快照）后删除 `supabase/`（58 个受跟踪文件）、`scripts/transform-migrations.mjs`、`scripts/migrate-supabase-data.mjs`、`scripts/sync-email-template.cjs` 与 `npm run email:sync`。本机 Supabase CLI 缓存 `supabase/.temp/` 不入库、未动，`.gitignore` 继续忽略。找回方式写在 `docs/ARCHIVED_SUPABASE.md`。
- **share-dict-sync 测试**：原来锁的是「Supabase 版 share-html 与 share-render 两份 T 字典同步」，归档删除后改为锁 `share-render.ts` 真源自身——双语分支存在、分类分享 key 齐全、**zh-CN 与 en-US key 集合一致**（英文 `*_one` 单数变体除外，且其基础键必须双语都有）。新断言首次运行即确认现状一致，没有发现缺译。
- **P5-2**：AGENTS.md / CLAUDE.md / docs/README.md 更新；云函数头注释与迁移首行里「从 supabase/… 迁移而来」「源文件:」属历史叙述，配合 tag 仍可追溯，保留；「真源在 / 需与 supabase/… 同步」这类现在时描述已全部改写。派生资产重新生成零差异。
- **对「SMTP 前置条件」的更正**：复核脚本后，`verify-smtp-auth.mjs` 是 `.env.local` 优先、未配置才回退 Supabase 管理 API；`apply-cloudbase-email-templates.mjs` 只有显式加 `--from-supabase` 才碰 Supabase。两者都是**可选回退**，不是硬依赖，P3+P4 记录里「必须先迁走」的说法偏重。删除 Supabase 云项目前只需确认 SMTP 密码已在 `.env.local`。
- **仍留给你决定**：P5-4 是否暂停 / 删除 Supabase 云项目本身（不可逆，且是你账号下的操作）。代码、CI、线上前端都已不依赖它。
