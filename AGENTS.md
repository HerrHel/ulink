# AGENTS.md

This file provides guidance to Codex (Codex.ai/code) when working with code in this repository.

## Codex 长期记忆

- 每个与链项目新对话的第一项工作是打开 `docs/agent-memory/README.md`，无需等待用户提醒。根据任务读取相应领域文档。续作、跨分支和状态核对同时读 `docs/agent-memory/ledger.md`。涉及协作方式、文案或设计时查 `docs/agent-memory/preferences.md`。
- 结束关键任务前把用户明确确认的偏好、正式决定、已验证结果、遗留或否决理由写回相应文档。先找旧条目，补日期、依据、目标版本与验证范围。没有可复用的新信息时跳过写回。按总索引的维护规则处理分批任务与隐私。
- 用户当前指令优先。代码、CI 与实测决定当前状态，历史建议只用于追溯。原始会话仅按需回查，凭据、个人数据与原始对话留在源处。

## 项目概述

与链（ulink，原 LinkVault）— 单页书签管理器（PWA）+ AI 工作台，Vue 3 + Pinia + TipTap 编辑器，Vite 构建，TypeScript。数据持久化于 localStorage + IndexedDB（Dexie），云端同步/认证走**腾讯云开发 CloudBase**；另有订阅会员（PRO，`plans` 表为价格/权益唯一来源）与视频解析能力。**双语文案**：中文「与链」/英文「ulink」，UI 语言切换入口在设置面板；首页直接进入应用，宣传页位于 `/about`，静态 SEO 默认中文（应用内可在中文 / English 间切换，文档/首装/重置数据均跟随当前语言）。

> ## ⚠️ 后端与线上部署现状（2026-12-06 核对，务必先读）
>
> **生产已全量切换 CloudBase**；**2026-11-30 起前端已无 Supabase 代码**（`VITE_BACKEND` 开关、`lib/supabase.ts` 垫片、`@supabase/supabase-js` 依赖均已删除，见 `docs/SUPABASE_RETIREMENT.md`），Supabase 仅作历史迁移来源，`supabase/` 归档目录也已于 2026-11-30 删除（快照 tag `supabase-archive-final`，见 `docs/ARCHIVED_SUPABASE.md`），**不要再引入 Supabase 依赖**。ICP 备案已于 **2026-10-27 通过**（`鄂ICP备2026061718号-1`，展示在 `src/config/site.ts` / `public/landing.js`），`ulink.ren` 自 **2026-10-28** 起解析到 CloudBase（网关 `/` → 静态托管），不再经 Cloudflare。
>
> - 环境 `ulink-d1g5srvjo54b1886a`（ap-shanghai，个人版），PG `postgres-2m9745ae`
> - 14 个 HTTP 云函数 + `maintenance` 定时任务：`account / admin-console（手机管理后台，见 docs/ADMIN_CONSOLE.md） / ai-api / check-link / edge-headers / extract-video / ai-chat / read-page / pay / redeem / report-error / send-feedback / share-admin / share-ssr`，代码在 `cloudbase/functions/<name>/`；另有 `kb-api`（开放 API + 远程 MCP，只读，2026-12-09 上线，见 `docs/OPEN_API.md`），合计 15 个
> - 视频/媒体解析现状：`ulink-video-worker` 云托管容器已于 2026-11 **下线并删除**（消除每月 ~365 元常驻成本与版权下载风险；`scripts/video-worker/` 已移出工作树，切勿重新部署）；深度媒体解析已升级为音视频直连境内大模型（MiMo-V2.6-Flash 原生多模态，音频客户端 16kHz 压缩并物化、视频关键帧秒级对齐），用户在聊天面板直接上传拥有权利的媒体文件；`extract-video` 保留 B 站原生适配器，拿不到时直接抓视频网页兜底（`page-fetch.js` / `page-text.js` 与 `read-page` 同一份，改动两边同步）
> - 云函数部署：`node scripts/deploy-cloudbase-fn.mjs <fn>`（`--env-only` 只换环境变量；`maintenance` 会自动幂等补建每日 03:00 备份与每 10 分钟自动对账两个触发器，对账见 `docs/BILLING_OPS.md` §6.5）；派生资产 `node scripts/build-fn-assets.mjs`（云函数共享 TS 真源在 `cloudbase/_shared/`，改真源后重跑，CI 有漂移守卫）
> - **前端部署**：`ulink.ren` = **CloudBase 静态托管**，由 `.github/workflows/ci.yml` 的 `deploy` job 用 `tcb hosting deploy ./dist --entry <全部 html,sw.js,version.json>` 发布（测试全绿才发；入口文件最后上传）。Cloudflare Pages **已全面退役**（原 `/api/ai-candidates` 与 `/api/extract-metadata` 已于 2026-11-09 迁入 CloudBase `ai-api`，`CF_FN_BASE` 默认置空），不要用 `npm run pages:deploy`
> - **`www.ulink.ren`**（2026-12-23 起）：云开发个人版只能绑一个域名，`www` 单独放在 EdgeOne Makers 免费版（项目 `ulink-www`，源码 `www-redirect/`），边缘函数 301 到 `ulink.ren` 并保留路径与参数。解析 `www CNAME www.ulink.ren.pages.dnsoe4.com.`（原值 `ulink.ren.tcbaccess.tencentcloudbase.com.`）。重新发布：进入 `www-redirect/` 执行 `npx edgeone makers deploy . -n ulink-www`
> - 线上自检：`npm run check:prod`（比对 `https://ulink.ren/version.json` 的 commit 与本地 HEAD；构建时 `buildInfoPlugin` 注入）
> - 客户端数据访问入口：`src/lib/dbApi.ts`（`dbFrom`/`dbRpc` → CloudBase rdb，返回 `RdbBuilder`）；测试里的 CloudBase envId / 基址在 `vitest.config.ts` 钉死
> - 网络策略：公开读只能走 SECURITY DEFINER RPC；`consume_rate_limit` 拒绝时返回 `{}`，判定必须 `data !== true`；分享访问密码最短 6 位，`share-admin` CORS 为 fail-closed
> - 数据库运维与备份：共享集群不提供平台备份，由 `maintenance` 云函数每日 03:00 执行 `fn_create_db_backup`（保留 30 天）；整库恢复脚本 `scripts/restore-db-backup.mjs`，只恢复一个用户用 `scripts/restore-user-backup.mjs`（见 `docs/USER_RESTORE.md`；备份范围与笔记图片延迟清理见 `docs/BACKUP.md`）；审计日志 `audit_log_event` + 账号封禁 `user_security`
> - 完整操作手册与坑：`docs/CLOUDBASE_MIGRATION.md`（迁移/备案均已完成，文中"切解析前"属历史方案记录）；备案底稿：`docs/ICP_FILING_PREP.md`（2026-10-27 已通过，保留取证）；**文档索引与状态**：`docs/README.md`
> - ⚠️ **改 UI 配色/排版/动效前必读 `docs/BRAND.md`**：四主题四色相（浅蓝/暗粉/绿/米白）是品牌签名而非漂移，accent 令牌有五处副本需逐字同步
>
> **CLI 速查（任何 agent 可直接使用，无需重新登录）**
> - 二进制：`~/.workbuddy/binaries/node/cli-connector-packages/tcb`（bash 脚本 → `bash <path> ...`；**Windows 无 bash 时直接执行同目录 `tcb.cmd`**，参数相同）
> - 登录态：**机器级共享** `~/.config/.cloudbase/auth.json`——某个 agent 登录后全体可用；报 `No valid identity` 时跑 `tcb login`，把输出的设备码链接交给用户点授权
> - 自检：`bash <tcb> env list`（应见 `ulink-d1g5srvjo54b1886a`）
> - 查库：`bash <tcb> db execute -e ulink-d1g5srvjo54b1886a --json --sql "SELECT ..."`（SQL ≤10KB/批）
> - 函数/路由：`bash <tcb> fn list`、`bash <tcb> routes list --json`
> - **HTML 入口边缘代理 `edge-headers`（2026-10-31 新增；⚠️ 2026-11-12 起已不在入口路径上——`/`、`/app`、`/legal/*` 改为静态托管直连，安全头改由网关「自定义域名 → Headers 设置」注入，见 `scripts/check-prod-version.mjs` 说明；以下为历史形态）**：`/app` 与 `/legal/*` 经该云函数反代静态托管文件，补 `X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、CSP `frame-ancestors 'self'`、HSTS（CloudBase 静态托管无自定义响应头能力）。路由在网关 `*` 域（`/app`、`/legal`，均开 `enablePathTransmission`）；回滚=删除这两条路由，静态兜底会接管。`/`（营销首页）仍直连静态托管，只有构建期 meta CSP/Referrer。
> - 迁移应用：`node scripts/apply-cloudbase-migration.mjs cloudbase/migrations/<file>.sql`（`tcb db execute` 只有 `--sql`，没有 `--file`）
> - 部署（cwd 必须为仓库根）：`node scripts/deploy-cloudbase-fn.mjs <fn> [--env-only]`
> - 发布前先跑 `npm run release:manifest`（只读）：列出要发的迁移 / 函数 / 站点 / 后台 / 扩展及顺序，改共享源时查漏发，见 `docs/ARCHITECTURE_PHASE_5_20261223.md`；派生关系表在 `scripts/fn-asset-jobs.mjs`

## 常用命令

```bash
npm run dev         # 开发服务器（自动打开浏览器；自己用 npx vite 另起端口默认不打开，别写 --open false）
npm run build       # 生产构建到 dist/
npm run preview     # 预览生产构建
npm run lint        # ESLint 检查 src/
npm run typecheck   # TypeScript 类型检查
npm run test        # 运行所有单元测试（vitest run）
npm run test:watch  # 监听模式运行单元测试
npm run test:db     # 数据库契约 / RLS 断言集（PGlite 本地回放 cloudbase/migrations 全部迁移，无需 Docker；见 cloudbase/tests/README.md）
npm run test:pg-stress  # 真实 PG 17.11 并发 / 锁等待 / 零点翻转压测（embedded-postgres 临时实例；见 docs/HTTP_ENTRY_AUDIT_20261208.md）
npm run admin        # 本机管理页：查用户 / 订单 / 反馈 / 报错，延长会员、封禁、登记退款（连线上库；-- --demo 用假数据，见 docs/BILLING_OPS.md §6）
npm run test:ai-eval # AI 真模型 golden 回归评测（手动触发，需 AI_EVAL_TOKEN 或 AI_EVAL_EMAIL/PASSWORD，不进默认 CI）
npm run test:e2e    # Playwright E2E 测试（e2e/，自动起 dev server，端口 5173）
npm run test:e2e:prod # E2E 测试（生产构建模式：build+preview 起 5174，覆盖 PurgeCSS/minify 等仅生产构建生效的回归）
npm run coverage    # 单元测试覆盖率
```

运行单个测试文件：`npx vitest run src/__tests__/utils.test.ts`
Playwright 单个文件：`npx playwright test e2e/app.spec.ts`

**测试按需跑**：日常改动跑定向测试（改动文件对应的单测、相关 spec）即可；全量 `npm run test`（约 5700+ 个用例 / 380 个测试文件）与全量 e2e 仅在门禁场景跑（提交前自检、CI）。全量 vitest 固定 8 并发（`vitest.config.ts` maxWorkers）、e2e 文件级并行 3 worker；怀疑生产构建（PurgeCSS/minify）回归时用 `npm run test:e2e:prod`——dev server 无法复现该类问题，必须对生产产物测。e2e 首跑单条失败先多轮复跑判定 flake 再定性，勿直接当代码缺陷。

## ESLint

`eslint.config.js`（Flat Config，v10）。两块配置：`src/**/*.{js,ts}` 用 `@typescript-eslint/parser`，`src/**/*.vue` 走 `vue.configs['flat/base']` + `flat/recommended`（模板解析交给 vue-eslint-parser，`<script lang="ts">` 再交 TS 解析器）。`no-undef` 由 TS 接管故关闭。主要 error 规则：`no-eval`、`no-implied-eval`、`no-caller`、`no-redeclare`、`no-dupe-keys`、`no-duplicate-case`（vue 侧另有 `vue/require-v-for-key`、`vue/no-mutating-props` 等高价值规则钉 error）。warn 规则：`@typescript-eslint/no-unused-vars`（`_` 前缀豁免，args 忽略）、`no-constant-condition`、`no-debugger`、`no-empty`、`no-unreachable`、`eqeqeq`（smart 模式）。`npm run lint` 带 `--max-warnings 0`，warn 也阻断。

## 架构

### Pinia Store 拆分

Store 按"数据 / UI / 覆盖层 / 同步 / 安全"分多块，`app.ts` 为 Facade：

- **`stores/data.ts`** — 数据 Store 的**组合入口**（bookmarks、siblingGroups、categories、customAttributes 的 CRUD、过滤、排序；对外 API 不变）。实现已拆到同目录：`dataShared.ts`（写保护/影子合并/历史防抖/state 工厂）、`dataGetters.ts`（全部 getters）、`dataActionsCore.ts` / `dataActionsBookmarks.ts` / `dataActionsGroups.ts` / `dataActionsCategories.ts` / `dataActionsAttributes.ts` / `dataActionsIO.ts`；纯函数在 `src/lib/dataQuery.ts`
- **`stores/ui.ts`** — 运行时 UI 状态（视图、面板、模态框、拖拽上下文等；`activeView: 'bookmarks' | 'ai'`）
- **`stores/undo.ts`** — 每组独立的 undo/redo 栈
- **`stores/app.ts`** — Facade，组合 data/ui/undo 三个 Store，对外暴露统一接口；新代码也可直接用具体 Store
- **`stores/share.ts`** — 分享**只读态**（`ui.shareMode`）：分享链接不再走独立页面，而是主应用的一种只读状态（大组卡片 + 只读笔记 / 分类卡片网格），含 `_stripSharePath`、detectShareRoute、fork；`stores/shareShadow.ts` 是零依赖影子数据容器，分享内容只以 Map 合并进 getter，**绝不写进本机 data 数组**
- **覆盖层 Store**：`toast.ts`（Toast/Confirm/Undo）、`contextMenu.ts`、`actionSheet.ts`、`attrDropdown.ts`、`overlay.ts`（batchMove/mfb/mention 等开关）
- **`stores/auth.ts`** — 认证状态（user/session/OTP）；驱动经 `src/lib/authDriver.ts` 对接 CloudBase，类型为其自有的 `AuthUser` / `AuthSession`
- **`stores/e2e.ts`** — E2E 加密开关与解锁状态
- **`stores/vault.ts`** — 主密码/生物识别安全状态（与 E2E 加密协作）
- **`stores/sync.ts`** — 云端同步状态（status/lastSyncAt/conflicts/realtime subscription）；增量拉取起点 `pullSince()` 按云端触发器写的 `updated_at`（服务器时间）推进，**不要改回 `updated_at_num`**（用户编辑时刻，离线后晚上传的修改会漏拉），后者只用于判断新旧与冲突

**架构迁移注意**：原 `composables/bridge.ts` 是模块级服务定位器（ToastAPI/ContextMenuAPI/ActionSheetAPI 等通过组件 onMounted 注册、composable 消费），现已全部迁移至上述 Pinia Store，bridge.ts 文件已彻底删除（commit 34a2fef9 移除服务定位器、055779e0 删空壳）。**新代码一律用对应的 Pinia Store，不要向 bridge 注册任何 API。**

### 持久化与数据迁移

- **`stores/persist.ts`**：IDB 权威 + localStorage 缓存，saveData/loadFromStorage/getStorageInfo
- **`lib/dataOwner.ts`**：本地数据归属账号 + 按账号分仓（跨账号串号修复）。同步总闸 `isSyncAllowedFor`（syncPush/syncPull/_enqueueMissingToCloud 入口）、写入围栏 `isWriteAllowed`（persist/app.save）、`ensureOwnerFor` 换仓（journal 崩溃恢复）、换仓后本机无旧数据的账号留一次性标记 `lv_seed_pending`，首次同步确认云端四表与墓园全空才补初始书签（`seedNewAccount`）、`ACCOUNT_SCOPED_KEYS` 随账号走的本地键清单（新增账号相关键必须登记）；不明归属分仓由 `composables/domain/useAccountStash.ts` 询问合并/保持分开
- **账号注销（2026-12-27）**：注销先由 `account` 的 `purge_code` 往账号邮箱发验证码，`purge` 必须带回且换得的 uid 与令牌一致（真源 `_shared/gateway-auth.ts`），**不要放开只凭登录令牌注销**；**注销事务里不要同步改写每日备份**（31 份要 10 秒以上，数据接口断开后整个注销回滚），一律登记到 `private.backup_purge_queue`，由 `purge_backup_step` 分批清理；`purge_user_data` 把账号标识哈希登记进 `private.closed_accounts`（满 1 年删），此后该账号本人的新增一律被触发器 `aa_reject_closed_account` 以 `account_closed` 拒绝，防止其他设备整库重传；**新增用户可写的归属表必须挂这个触发器**（守卫 `cloudbase/tests/lifecycle.test.ts`）。下单 / 兑换 / AI / 分享等服务端入口经 `private.is_banned`、`fn_assert_not_banned` 一并拒绝（对外同「账号被限制」），**新增以 uid 参数写入的服务端函数也要先过其一**。封禁期内注销只留 `banned_until`。清完数据后 `account` 用本次验证码换来的本人授权（`verifyOwner().deleteAccount()`）当场删掉登录账号，不需要管理密钥；**封禁中的不自动删**（`closed_account_deletable`），没删成的由 `list_closed_alerts` 邮件提醒管理员手动删。图片只删本人目录（`list_user_image_paths`，不从笔记里提取地址），`_shared/delete-files.ts` 每批 50 个，没删完的由每日 maintenance 补删。前端 `useAccountDeletion.checkClosedAccount` 发现已注销即退出登录，先问再清空本机；`clearAllLocalData` 只清本账号的数据，本机现场属于别的账号时只删自己的分仓。
- **登录用户回访（2026-12-30）**：`lib/activeDay.ts` 登录用户打开或切回本站时记一次「来过」，至少隔 10 分钟（`private.active_days`：账号 + 日期 + 最后一次的时间；时间只留最近一个、每次覆盖，**不要改成逐次留存**；保留 90 天、注销即删、有意不进备份），后台经 `admin_active` 看最后来访、近 30 天来过几天与注册 7 天后还回来的比例。**不要加记次数、设备或页面**，隐私政策 1.3 承诺了不记。
- **信箱（2027-01-02，原「消息与反馈」）**：侧栏入口打开 `components/modals/MessagesModal.vue`，一行一封，点开是一张信纸（`overlays.messages`：`true` 为列表，字符串为正在看的那封；返回键 / Esc 先回列表再关）；点开才标已读，只有一封未读时直接展开；单向只看，不做聊天、营销推送和群发。登录时提交的反馈由 `send-feedback` 验令牌后经 `link_feedback` 登记到 `private.feedback_threads`（登记失败按未登录处理，反馈照收）；两个后台经 `admin_feedback` / `admin_reply_feedback` 看和回，正文不进审计；用户侧 `my_feedback_replies` / `mark_my_replies_read` 只认 `auth.uid()`。该表有意不进备份，注销时连反馈原文一起删。登录用户可附最多 3 张截图：前端 `lib/feedbackImage.ts` 压到单张 300KB，`send-feedback` 按文件头核对格式后经 `add_feedback_image` 存进 `private.feedback_images`（每账号每天 15 张、全站 300 张封顶；**不放图片桶**，那是公开链接），存下的同时随提醒邮件发到客服邮箱（`image-mail.js`，图直接显示在正文里），后台经 `admin_feedback_image` 逐张取，90 天后由 `cleanup_expired_data` 删除，不进备份。前端 `stores/messages.ts` 只放内存（不落盘、不进分仓），切回窗口至少隔 10 分钟查一次。版本更新写在 `src/config/updates.ts`，大功能才填 `HIGHLIGHT_UPDATE` 亮圆点。
- **登录设备管理（2027-01-02）**：设置 → 账号列出登录过的设备，可单台或全部退出其他设备，默认勾选「同时清除那台设备上的书签」；`lib/deviceSessions.ts` 调平台 `/v1/user/authorized/devices`（**官方没有文档**，行为为线上实测：退出不存在的设备也回成功，要重读列表核对；「全部下线」会连本机一起退，只能逐台来；被退出后旧令牌最长还能用约 2 小时）。清除标记存 `private.device_wipes`（迁移 `20270102000006`～`000008`，匿名凭「账号 + 随机设备编号」可查时长，最长 1 年，不进备份），**必须先写标记再退出**。`lib/deviceGuard.ts` 在启动 / 登录 / 切回窗口 / 联网时核对本机：**不在列表里不能单独当作被退出**，没有标记时还要续期失败且 SDK 已清掉本机凭证（只在服务端明确回 `invalid_grant` 时发生，SDK 抛出的错误码不可靠）才退出登录，空列表、查不到、认不出的错误一律不动作。`lib/deviceLeave.ts` 清除前先判断有没有云端没有的内容（`hasUnsynced`，拿不准算有）：有就用 `lockAccountData` 收进该账号分仓、现场留空，重新登录搬回；没有才删。**新增只存在本机的内容要补进 `hasUnsynced`**，否则会被当成已同步删掉。数据库函数返回数字时别返回 0：前端 SDK 会变成空值。
- **昵称 / 头像跨设备（2026-12-27）**：SDK 的 `getSession` 只读本机缓存，其他设备的修改靠 `auth.refreshProfile()`（启动 / 切回窗口 / 联网时，至少隔 1 分钟）取回；`lv_user_*_cloud` 记上次见到的云端值，云端变了才覆盖本机的，**不要改成直接以云端为准**（没存上云的头像会被冲掉）。
- **`stores/dirtyPersist.ts`**：主页待同步标记落盘（`lv_sync_dirty_v1`），未登录离线修改刷新后仍能补推
- **同步按字段合并（2026-12-25）**：`_trackChange(id, 字段, 改动前的行)` 首次改某字段时记下旧值指纹（`lib/fieldBase.ts`，随待同步标记落盘、随队列走），合并时只有一端改过的字段各取其新，同一字段两端都改才报冲突；排序 / 图标 / 置顶静默以本机为准，组成员三方合并。推送前先拉涉及的表核对，拉取失败就不推。**新增修改数据的入口必须先 `_trackChange` 再改值**，只标脏不记字段会整行推送，盖掉他端修改。标签也是三方合并（两端各加的都留下）；冲突挂起的修改原地留在队列、不重新入队；「保留本地」只推与云端不同的字段；核对时遇到本机没见过的分类 / 父书签先完整拉取再合并。改同步逻辑后加跑随机场景：`LV_FUZZ_FROM=1 LV_FUZZ_N=150 npx vitest run src/__tests__/composables/syncFuzz.test.ts`（全量单测默认只跑 60 个种子）
- **`stores/storage.ts`**：Dexie IndexedDB 封装，突破 localStorage 5MB 限制
- **`stores/migrations.ts`**：旧格式兼容，在加载时自动执行

**坏数据与导入（2026-12-26）**：本地数据校验不过时**不得回落成示例数据**——完好缓存优先，否则只修补 / 去掉坏记录（`lib/salvage.ts`），原始内容另存 IDB `linkvault_corrupt:<owner>:<时间>` 并提示下载；私密空间仍按原规则直接报错。导入备份：回收站条目仍进回收站；云端彻底删过的 id（墓园 + 本机 `lv_purged_ids`）换新 id（`_remapPurgedIds`），新增导入路径走 `previewAndImport`（先出预览、确认后才写入；清单在 `domain/importPreview.ts`，弹窗 `ImportPreviewModal.vue`，单测默认自动确认见 `__tests__/setup.ts`）；最近一次导入可整批撤销（`domain/importUndo.ts`，记录只存 ID 与指纹，保留 7 天）；备份里的密文经 `domain/importSecrets.ts` 处理，打不开的不写入。 **大批量导入（2027-01-02）**：2000 条以上动手前先画出「正在导入」提示（`_announce`）；确认后只算一次计划，核对与写入共用（`importFromDataInternal` 的 `plan`），两步之间不能插入等待，恢复过回收站条目时要重算。

### Composables 层

composables 按职责分三组：

- `composables/domain/` — 业务逻辑，按域分组：书签/组/批量/属性/导入导出/分享（useBookmark、useGroup、useBatch、useAttrFilter、useDataIO、useDataShare、useUndo、useMention、useSpaceMove、attrSlug、useImageUpload）；同步（useCloudSync、useSyncMapping、useSyncConflict、useSyncRealtime、useSyncHistory + 子模块 syncPush/syncPull/syncMergeCore/syncLocalMerge/syncMappingTables/syncPending/syncRemotePort/syncPortCore/syncRemotePort.cloudbase/syncShare/syncDedup/syncCircuit——熔断器：连续失败退避 + half-open 探活 + 恢复自动补推死信）；安全与账号（useAuth、useE2E、useVault、useVaultBiometric、useBiometric、useAccountDeletion、useSharePassword）；AI 工作台（useAiChat、useAiChatSubmit（分支拆在 aiChatSubmit/：quickBranches / llmBranch / agentLoop / vaultRetrieval / turnOutcome）、useAiChatAgent、useAiChatSessions、useAiActionCards）；计费会员（usePayment、usePurchasePlans、useRedeem、useEntitlement、useTransactions）；死链检测（useDeadLinkChecker）
- `composables/interaction/` — 交互行为：useKeyboard、useDragDrop、useMobileDragReorder、useResize、useScrollHeader、useLongPress、useKeyboardOps、listCardKeyboard
- `composables/ui/` — UI 辅助：useUI、useEditorFormat、useInlineRename、useInlineEdit、useIconPreview、usePasswordVisibility、useSyncStatus、useCardOverflow、useMaskClose、useRotatingPlaceholder；聊天面板（useChatDisplay、useChatInputInteraction、useChatPanelDom、useChatPanelShell）

另有模块级文件：`useApp.ts`（初始化协调）、`useAppHandlers.ts`（事件处理）、`useAppLifecycle.ts`（生命周期）、`useGlobalEvents.ts`（全局事件监听）、`useVirtualScroll.ts`（虚拟滚动：只渲染视口附近的行，列数 / 行高 / 间距沿用各布局 CSS 并从 DOM 实测）、`useInlineCard.ts`（内联卡片 HTML 生成）、`useCombinedList.ts`（从 CardGrid 提取的卡片列表组合逻辑：focus/custom/normal 三种模式）、`useListNav.ts`（列表键盘导航）

**bridge.ts** 已删除（原服务定位器职责全部迁至 Pinia Store，见上"架构迁移注意"）。

### 数据模型

**单一真相源**：`src/schemas.ts` 用 Zod 定义数据模型并做运行时校验，`src/types.ts` 全部经 `z.infer` 从 schema 推导（勿手写平行 interface）：
- **Bookmark**：id, title, url, icon, username, password（string | EncryptedPassword）, notes, categoryId, parentId（支持子书签嵌套）, order, useCount, attributes, isExpanded, createdAt, updatedAt, deletedAt, pinnedAt（置顶时间戳，可选）
- **SiblingGroup**：id, name, categoryId, icon, order, isExpanded, attributes, bookmarkIds[], notes (HTML), updatedAt, useCount, isPublic, pinnedAt（置顶时间戳，可选）
- **Category**：id, name, icon, color, order
- **CustomAttribute**：id, name, type: 'boolean'
- **EncryptedPassword**：{ encrypted: true, data, iv, salt } — AES-256-GCM 加密后的密码对象

### E2E 加密

`src/crypto.ts` 包含三层密码处理：
1. **旧版兼容** — `safeDecodePassword` base64 解码
2. **E2E 加密（P2）** — PBKDF2（600K iterations）密钥派生 + AES-256-GCM 加密/解密，`encrypt`/`decrypt` 返回 salt:iv:ciphertext 格式
3. **密码迁移** — `encryptPassword` 生成 EncryptedPassword 对象，`autoMigratePassword` 自动识别 3 种格式（EncryptedPassword 对象 → 解密、base64 字符串 → 解码、空 → 返回空）

**主密码与私密空间的规则（2026-12-26）**
- **旧钥匙不扔**：主密码派生的旧钥匙由新钥匙锁好放进校验数据的 `keys`（`lib/masterKey.ts`，读写与云端比对在 `domain/masterCanary.ts`），所以改密码后历史版本、私密空间里的旧密文仍能打开。设置 / 改密 / 重置在 `domain/e2eKeyOps.ts`、恢复密钥在 `lib/masterRecovery.ts`，两者与安全弹窗同包，不进首屏。上传密文前过 `canPushCipher()`：本机主密码落后于云端时密文留在队列。
- **弱主密码**（2026-12-27）：设置 / 重置 / 修改主密码的弹窗经 `lib/passwordStrength.ts` 拦下太容易猜的，并由 `NewPasswordHint.vue` 在输入框正下方说明原因（只有数字 / 常见词 / 连号重复 / 不够长；放弹窗底部会被手机键盘挡住）；2026-12-31 起字母加数字的组合放宽，lihua123 这类不拦；解锁与「跟随其他设备」输入的是已有密码，**不得加这项检查**，否则老用户进不来。
- **旧历史补加密**（2026-12-27）：开启加密前的历史快照含明文账号与 base64 密码，每次解锁后由 `domain/historySeal.ts` 在本机加密后经 `my_plain_history` / `seal_my_history` 写回（只收密文）；没加密的密码上云前由 `encryptItem` 换成密文，锁定时留在队列。
- **服务器抓用户给的网址**（2026-12-27）：校验 DNS 后必须连校验过的 IP（`_shared/pinned-request.ts`，只要状态码的用 `check-link/pinned-fetch.js`），**不要校验完再 `fetch(域名)`**，对方可在第二次解析时改指内网。
- **读失败不等于没有**：私密空间、换仓、校验数据一律用会抛错的 `idbRead` 或三态返回，读不到就中止，不得当空数据覆盖。
- **私密空间不留明文**：是否在私密空间看 `lib/privateSpace.ts`。版本历史（`stores/vaultHistory.ts`）与 AI 对话（`lv_ai_vault_sessions_v1`）落盘前加密；AI 学习、检索派生缓存、死链记录不收私密内容。AI 默认不发送，每次进入后先经 `ai/privateAi.ts` 询问。新增会落盘或外发书签内容的功能必须先判断这里。
- **锁定时跳过的他端改动**记在 `lv_sync_locked_since`，解锁后从那里重新拉取。
- **自动锁定**：两个 store 共用 `lib/autoLock.ts`，按时钟判断（休眠后定时器不可靠）；手动锁定经 `crossInstance.notifyLocked` 通知其他标签页，超时锁定不通知。
- **中途打断也要接得上**：换钥匙后账号名要全部重传，没做完记在 `lv_e2e_resend_names`（在私密空间里设置主密码时尤其如此），回主页或下次解锁继续；他端新绑定的恢复密钥（`rk_*` 三段须整套取自同一份）合并时不得丢；拉取途中被锁过按锁定处理。
- **异步结果回来时先看还在不在原空间**：询问框、AI 请求、死链检测返回时若已离开私密空间一律作废；私密 AI 会话没解出来之前不写盘，解不开的另存为 `lv_ai_vault_sessions_v1.unreadable`。换了主密码会通知其他标签页锁定。
- **锁定分两种**：`useE2E().lock()` / `useVault().lockVault()` 是用户主动锁定，会通知其他标签页一起锁；取消解锁、超时等只影响当前页的场合用 store 的 `lock()`。
- **移回主页**（`domain/useSpaceOut.ts`，2026-12-26）：必须换新 id（旧 id 在云端已登记防复活，沿用会被拒收并在他端再删）；先写主页快照与待同步标记、成功后才从私密空间删；全程占住 `spaceGate.held`，空间切换会等它做完；移出书签不带出引用它的私密笔记，移出的笔记不恢复公开。
- 账号名只在上云前加密，本机是明文；界面与恢复密钥文件的说明须与此一致。

### EditorManager

`src/lib/editor.ts` 维护编辑器注册表 `_editors`。GroupEditor.vue 在 onMounted 时注册 TipTap 实例，EditorManager 提供格式化命令（bold/heading/list/taskList/color）和内容操作。Group 的 `notes` 字段存储 TipTap HTML。

### 其他 lib 模块

- `search.ts` — 统一检索入口（书签和组）：小库走 Fuse.js 模糊搜索 + pinyin-pro 拼音匹配；书签 ≥ 3000（组按 ×4 折算，阈值见 `searchClient.ts`）切到大规模引擎。小库的多关键词（顺序不限、各词都命中）、笔记正文字面匹配与 Fuse 本体在懒加载的 `searchFuse.ts`；回收站条目不进索引；命中子书签时列表显示其上级卡片（`dataGetters.filteredBookmarks`）
- `searchClient.ts` — 大规模引擎主线程客户端（2026-12-01）：懒创建常驻 `searchCore/search.worker.ts`，按 `_searchVersion` + 字段指纹只发增量补丁；同步 getter 通过响应式 `resultTick` 读结果缓存，回包后自动重算；回包前沿用同查询上一版 / 同形态上一次结果，首次查询才 includes 降级（按词 AND）；Worker 不可用或出错时降级为同进程引擎（`hybridIndex`/`ragIndex` 动态 import）
- `searchCore/` — 纯计算检索核心（Worker / 主线程通用，**不得引入 Vue / DOM / localStorage / utils.ts**）：
- **搜索范围与保存提示（2027-01-01）**：搜索默认搜全部书签（与下拉一致），范围由 `dataGetters.listScope()` 决定，停在某分类时列表上方的 `SearchScope.vue` 可切「只看该分类」（`ui.searchInCat`，清空搜索词即复位；搜索中点分类等于只看它）；空结果先指回被分类 / 标签挡住的本地结果，都没有才给 AI 找站。空搜索框列最近收藏 5 条，按 `createdAt`，不含示例。存书签的提示统一用 `lib/saveNotice.ts`（写明分类，未登录 / 断网说明只在本机），新增保存入口不要再写死「已保存」
  - `hybridIndex.ts` — 增量 unigram/bigram 倒排（墓碑 + 追加保证有序，墓碑 >30% 压实）+ indexOf 校验零假阳性 + 字段权重 × 位置加成 × IDF；字段含原文、全拼、首字母、去空白标题（拼音/去空白命中经回映射表把高亮落回原文）；≥4 字符全落空时 bigram 重合率容错；组的成员标题随书签变更只重建受影响组
  - `tagGraph.ts` — 精确计数的标签共现图谱（属性 / 分类 / 所属组为概念，cosine 相关度），参与混合打分，`expandGraph` 可召回无关键词命中的文档（过滤路径禁用）
  - `ragIndex.ts` — 增量 BM25 知识切片（RagCore，口径与旧 VaultKnowledgeEngine 一致），查询只对倒排候选打分；`localRAG.ts` 是其主线程门面（自进化图谱 evolvingGraph 依赖 localStorage，留在主线程按签名门控挖掘，邻居随查询传入）
  - `slim.ts` — 主线程 Store → Slim 文档脱水（滤 E2E 锁定态密文、属性名解析）+ 元组指纹差量；位于首屏 data 分包，**不得引入 `searchCore/text.ts`**（首屏会多一个共享分包，`build/manualChunks.ts` 的 `core-shared` 即为此而设）
  - 万级实测（桌面）：热查询 56–114ms → 0.1–8.6ms；单条 CRUD 594ms 整表重建 → Worker 内 0.6ms + 主线程差量 ~3.5ms；RAG 查询 70ms → Worker 内 ~20–30ms 且不占主线程。复测 `npm run bench:search`（`LV_BENCH_N=50000` 调规模）
- `ai-classify.ts` — 基于域名关键词的轻量分类器（本地兜底，不调模型）
- `ai/` — **AI 工作台内核（约 45 个模块）**，见下方「AI 工作台」小节
- `authDriver.ts` — 认证驱动分流（CloudBase / 历史 Supabase），`stores/auth.ts` 消费
- `cloudbase.ts` / `dbApi.ts` — CloudBase 客户端边界与统一数据访问（`invokeCbFunction`、`edgeFnUrl`、`dbFrom`/`dbRpc`；原 `supabase.ts` 兼容层已于 2026-11-30 删除）
- `diffVersions.ts` — 版本差异对比，用于历史版本 diff UI
- `theme.ts` — 主题切换（亮色/暗色/自动）
- `toast.ts` — 轻量 toast 工具函数，委托 useToastStore（调用方无需在 setup 内使用 useToastStore）
- `errorReporter.ts` — Vue errorHandler/unhandledrejection → `report-error` 云函数 → CloudBase `error_logs`（含 `cspTelemetry.ts` 上报的 `component='csp'` 违规源）
- `stats.ts` — 本地匿名使用统计（localStorage 计数器），仅存不上传
- `head.ts` — 客户端 `<head>` 动态注入（title/meta/OG/canonical/JSON-LD），幂等、可清理，用于分享页等 SEO 元数据覆盖
- `recoveryKeyPDF.ts` — 纯 HTML+print 生成 Recovery Key PDF 下载
- **假称已保存的核对（2026-12-29）**：模型没调写工具却说「已保存 / 已删除」时，`lib/ai/claimCheck.ts` 判定、`aiChatSubmit/agentLoop.ts` 补调用一次，仍没执行就在回复末尾如实标注。补发的请求**必须以 role:'tool' 收尾**，换成 user 消息会被服务端当成新提问多扣一次。**AI 处理期间不刷新**：刷新会丢结果的异步操作用 `lib/chunkLoadRecovery.ts` 的 `holdReload()` 包住，新版本刷新（`lib/safeRefresh.ts`）与分包自愈都会等它结束
- **批量补齐备注和标签**（`/enrich` 或「补齐备注和标签」）＝ `lib/ai/batchEnrich.ts`（每批 50 条、一次提问最多 6 批共用一个 turnId 只扣一次，只发标题与域名；「整理未分类」`inboxLlmClassify.ts` 同样自动分批、共用 turnId 只扣一次，新增会发多次请求的 AI 功能都要带同一个 turnId，系统提示词登记在 `src/contracts/aiHelperPrompts/`（ai-chat 逐字核对，对不上就按新提问扣次；改了要先部署 ai-chat 再发站点））+ `enrichApply.ts`（预览 / 写入 / 撤销），两者用到才加载；应用后的下一步提示（整理完接补齐、补齐完给本地搜索例子）＝ `diffFollowUp.ts`，方案 / 应用 / 撤销按匿名总次数进 `funnel_daily`（`trackFunnel`）。默认只补空缺，会替换已有备注的项不勾选；**会员「连续补齐剩下的」**＝ `siteCommands/enrichAll.ts`（2027-01-03）：应用过一批后才给按钮，确认框写明条数与最多扣几次（`estimateEnrichRounds`，**轮数不得超过这个数**），每轮一个 turnId、直接写入、只补空缺，整批共用一个 `createEnrichApplier` 只入一次撤销栈，每轮核对空间 / 账号，整次最多新建 30 个标签；导入文件自带的标签由 `useDataIO._materializeImportTags` 落成真正的标签定义（只写 `attributes.tag_*` 不会显示）
- `deadLinkDecision.ts` — 死链判定纯函数（状态分类 / 评分 / 决策）；`bookmarkDedup.ts` — 父子层级判定；`samePage.ts` — 「同一页」比对键，所有新增入口共用（只提示，可「仍然保存」；同步去重与导入另用更严的 `normalizeSyncUrl`；AI 查找重复与合并也用它，合并规则、补齐字段与撤销只在 `ai/mergeBookmarks.ts`：账号或密码不同、未解锁的不合并；清理面板 `modals/DedupPanel.vue`（设置 → 数据）与 AI 的 `/dedup` 预览都走它）；`dragSwap.ts` — 置顶/换序内核；`importParse.ts` — 导入解析（Raindrop JSON / 书签 HTML / CSV；HTML 带出第一层文件夹名，由 `composables/domain/folderImportChoice.ts` 询问是否转为分类，规则与扩展的浏览器书签导入共用）；`dataQuery.ts` — 数据过滤/排序纯函数；`e2eFields.ts` — 加密字段集；`imageCompress.ts` / `imageExtension.ts` / `imageStorage.ts` — 图片压缩、TipTap 图片扩展、图片存储；`menuConfig.ts` — 右键菜单配置；`pow.ts` — 前端 PoW 挑战；`secureContext.ts` — 生物识别可用环境判定；`avatar.ts` — 头像占位；`preview.ts` — 预览辅助
- `legal/renderLegalDoc.ts` — **法律文档构建期渲染器**：把 `docs/legal/*.md`（协议/隐私/退款政策，唯一真源）渲染成自包含 HTML 页面（内联 CSS、零 JS）。只做「标题锚点 / 目录 / 表格包裹 / 段落语义归类」四类 DOM 增强，条款文字逐字保留；末尾「**发布前检查**」内部引用块会自动剥离，绝不外泄。改法律文本**只改 md**，不要改 `public/privacy.html`、`public/terms.html`（现已降级为跳转桩，正文以 `/legal/<slug>.html` 为准）

> 法律文档产出路径（`build/plugins/legal/index.ts` 的 `legalDocsPlugin`）：`/legal/<slug>.html`（站内链接用）、`/legal/<slug>/`、`/legal/` 索引页；`/legal/<slug>.md` 保留原始 Markdown 供取证。站内链接常量在 `src/config/aiProviders.ts` 的 `LEGAL_DOC_LINKS`，落地页页脚在 `index.html`（键 `foot.terms` / `foot.privacy` / `foot.refund`，英文词典同步 `public/landing.js`）。

工具函数模块：`newId.ts`（ID 生成）、`clone.ts`（深拷贝）、`storageSafe.ts`（安全存储访问）、`withLock.ts`（互斥锁）、`boundedCache.ts`（有界缓存）、`dataReady.ts`（数据就绪标志）、`collectSubIds.ts`（子书签 ID 收集）、`download.ts`（文件下载）、`dragHint.ts`（拖拽提示）、`historyMax.ts`（历史上限）、`preview.ts`（预览辅助）。根级还有 `src/utils.ts`（DOM/HTML 净化等杂项工具）与 `src/version.ts`（构建信息：版本号 + 短提交号，`/version.json` 同源）。

### 组件结构

- `components/cards/` — BookmarkCard、GroupCard、CardGrid、AiInlineCard（AI 候选卡片）
- `components/chat/` — AI 工作台：AiWorkspace（`activeView === 'ai'` 时的异步加载主视图；胶囊形变 / 锚点滚动 / 拖放附件分别在 useCapsuleMorph / useTurnScrollSpy / useAiDropAttach）、ChatCapsuleInput（首问与 dock 共用输入框，回车防误发 useImeEnterSubmit）、ChatHistoryDrawer、ChatStream（逐轮子块在 `stream/`：ChatUserTurn / ChatThinkingBox / ChatTraceBox / ChatReplyFooter / ChatActionCard）、ChatInputDock（ChatSlashSuggest / ChatAttachmentTray，附件元信息 `lib/ai/attachmentMeta.ts`）、ChatConvHeader、ChatTurnRail、ChatTopBar、ChatDagPlan、ChatDraftDiff、AiQuotaChip
- `components/editor/` — GroupEditor、FormatToolbar、ColorPalette
- `components/modals/` — BookmarkModal、ChildBookmarkEditModal、CategoryModal、AttributeModal、GroupEditModal、ConfirmModal、ChoiceModal、AuthModal、HistoryPanel（版本历史 diff）、TrashPanel（回收站）、E2ESetupModal、E2EUnlockModal、E2ECanaryConflictModal、VaultSetupModal、VaultUnlockModal、SetPasswordModal、SetupGuide、ShareModal、PurchaseModal（购买/续费：选套餐 → 二维码 → 轮询 → 到账；子视图 `purchase/` 下 PurchaseTierCard / PurchaseCompareTable / PurchaseCheckoutDialog，卡片模型 `lib/purchasePlans.ts`，渠道图标 `config/payBrands.ts`）、AiEnrichModal；辅助纯函数模块：bookmarkFormFilters.ts、formatTimeEpoch.ts、groupEditUrl.ts、trashOps.ts、e2eHintText.ts、validatePwResetInput.ts
- `components/overlays/` — ContextMenu、ActionSheet、BatchPopover、SearchSuggest、ToastContainer、MentionDropdown、AddPopover、AttrDropdown、CommandPalette、DeadLinksPopover、SyncConflictBanner、SyncStatusPopover、UserPopover、ShortcutHelpPanel
- `components/shell/` — AppHeader、AppNav、FilterBar、BatchBar、BatchBottom、DetailPanel、SettingsPanel、AttrChips、CornerInspectorCard、EdgeStagingSidebar
- 分享功能（**`views/ShareView.vue` 已于 2026-08-31 删除，不要按旧文档去找**）：公开分享与 Fork 逻辑在 `composables/domain/useDataShare.ts`（分享/Fork + 链接生成）+ `composables/domain/syncShare.ts`（云端公开读写）；**只读态 UI 在主应用内**（`stores/share.ts` + `stores/shareShadow.ts`，App.vue 按 `ui.shareMode` 渲染只读大组/分类网格）；后端公开读走 `get_public_group` RPC。**组分享链接段是分享 key 而非组 id**（2026-12-08，迁移 `20261208000005`～`000008`，审计 F-02 残余根治）：`/s/<key>` 经永久登记表 `group_share_keys`（key → 账号 + 组，RLS FORCE、零授权，只经定义者函数读写）解析；存量公开组 key = gid（旧链接不变），撞号（如种子组 `sg_welcome`）时发 `<gid>-<10 位随机>`；取消公开不释放、注销留墓碑。前端拼链接统一走 `syncShare.groupShareUrl()` / `resolveGroupShareKey()`（RPC `get_my_group_share_keys`），`share-ssr` 的 `/go` 与 `__INITIAL_SHARE_DATA__.id` 用链接段。
- **分享页 SSR（解决 OG 预览/SEO）——终态同域**：分享链接为 `https://ulink.ren/s/<gid>`（`SHARE_BASE`，`src/config/urls.ts`）。**生产由 CloudBase `share-ssr` 云函数服务**（`cloudbase/functions/share-ssr/`：网关 `path=/s` + `enablePathTransmission` 前缀透传，函数内分流 `/s/<gid>` 与 `/s/c/<sid>`；渲染核 `share-render.js` 由 `functions/_lib/share-render.ts` 经 `node scripts/build-fn-assets.mjs` 派生；不缓存分享内容，分享者删改后立即生效，数据库取数失败返回 503）。CF Pages 版（`functions/s/[gid].ts`，边缘 Cache API 5min+24h，`x-share-cache: MISS/HIT/STALE`）**仍保留但已非生产路径**（备案 10-27 已通过，主路径固定在 CloudBase）。历史 Deno 版 `supabase/functions/share-html/index.ts` 已随归档目录删除（2026-11-30），曾要求其 T 字典与 `share-render.js` 保持同步。数据走 `get_public_group` RPC；og:image 用品牌 logo `public/logo.png`。渲染核拆为三份：`share-render.ts`（渲染逻辑）/ `share-render-styles.ts`（CSS）/ `share-render-client.ts`（渐进增强脚本，可读 ES5 字符串），bundle 后仍是单个 `share-render.js`。**访问统计（2026-11-25）**：`private.share_stats_daily`（迁移 `20261125000001_share_stats.sql`）只存「分享×天(北京时间)×事件×来源」聚合计数，不存 IP/UA/cookie；share-ssr 在内容页/密码门渲染后计 `view`/`gate`（社交预览 UA 记 `preview`，搜索爬虫与脚本工具不计，见 `share-ssr/share-stats.js`），顶栏「保存这 N 个链接」与文末「免费开始」经 `/s/<gid>/go?to=save|start`（分类 `/s/c/<sid>/go`）先 302（目标白名单，防开放重定向）再异步确认分享存在后计 `cta`/`start`；应用内保存成功由 `stores/share.ts` 调 `record_share_fork`（按 uid 限流）计 `fork`；分享者用 `get_my_share_stats(p_days)` 查询。
- `components/ui/` — E2ELockOverlay（主密码锁定覆盖层）、ErrorBoundary、BrandLogo

### src/config/

- `constants.ts` — 常量（存储键名、toast 时长、undo 限制、favicon/探活 URL 等）
- `icons.ts` — SVG 图标映射表（~65 个图标），`getCategoryIcon` 按名称取图标
- `welcome-data.ts` — 默认示例数据（欢迎笔记 + 使用指南 HTML），从 constants.ts 拆出以减小 bundle
- `aiProviders.ts` — AI 供应商目录/默认模型 + `LEGAL_DOC_LINKS`（法律文档站内链接常量）
- `site.ts` — 站点主体与备案信息（`ICP_NUMBER` / `MPS_NUMBER` / `MPS_CODE` / `MIIT_URL`）
- `urls.ts` — 域名与端点常量（`APP_CANONICAL_BASE`、`SHARE_BASE`、`EDGE_ADDON_URL`、`aiApiUrl`）
- `videoPlatforms.json` — 视频平台域名清单**唯一真源**，由 `node scripts/build-fn-assets.mjs` 派生到 `cloudbase/functions/extract-video/` 与扩展

### 视图

`src/views/` 现仅存分享页拆分出的纯函数模块（`buildItemListJsonLd` / `buildShareEntries` / `deriveShareUrl` / `resolveGroupIconSvg` / `splitCategoryItems`）。**`ShareView.vue` 已于 2026-08-31（commit `6c72f61b`）删除**：分享页改为主应用内只读态（`stores/share.ts`）+ CloudBase `share-ssr` 渲染 `/s/*`；找分享 UI 请去 `App.vue` 与 `components/`。

### AI 工作台（2026-10 新增，`activeView === 'ai'`）

- 入口：`ui.activeView = 'ai'`；`App.vue` 异步加载 `components/chat/AiWorkspace.vue`（不进首屏 bundle）
- 内核 `src/lib/ai/`（约 45 个模块，按职责）：
  - 主链路：llmClient / llmStream / llmPrompt / llmReply（经 `ai-chat` 云函数 SSE 流式，**前端不直连模型**）；候选寻站与网页元数据提取经 `ai-api` 云函数（`action=candidates|extract`）
  - 智能体：universalAgent（barrel；实现按领域在 `agent/`：shared / categories / tags / bookmarks / workspaces / settings）、tools、siteCommander / siteActions / siteIntents / siteHitl / siteUndoStack、taskPlanner
  - 检索与知识：knowledge、localRAG、evolvingGraph、semanticSearch、localClustering、mentalModel、queryExpand、serendipityEngine、ambientInsights / ambientGrooming
  - 录入与整理：smartIntake、smartPrefill、bookmarkEnrich、candidateSave、cloudCandidates、similarWebsites、noteWriteback、draftDiff
  - 卡片与场景：cardReader、cardLocator、chatSessions、chatStreamParser、attachmentHelper、sendSummary
  - 视频/媒体/网页：unifiedMedia（媒体统一分流：图片多模态直传、视频抽帧秒级对齐、音频 16kHz 客户端压缩物化直传；音轨与关键帧都由 ai-chat 从云存储代拉后内联，不让模型端逐个拉；这类提问遇上游 502 由 `aiChatSubmit/llmBranch.ts` 用同一 turnId 重发一次）、toolArgs（清掉模型工具参数里的标记残留，如 `Coolors</url>`）、videoExtract、videoHarvest、deepVideoExtract、videoPlatforms、readerReader、deepLinkExtract、universalUrlInference
  - 安全：secretFilter、urlGuard、aiProfile
- 云端：`cloudbase/functions/ai-chat/`（按 uid 限流 + 额度；线上 `BILLING_MODE=enforce`）；`ai-api`（AI 候选与元数据提取）；模型密钥只在云函数环境变量，**绝不进前端**
- 额度口径见 `docs/PRICING.md` 与 `docs/QUOTA_ENFORCEMENT.md`；改额度先改 `plans.features`，再同步文档。**AI 为 PRO 专属**（2026-11-21）：免费档为终身试用 `ai.trial.total`=10（2026-12-24 前注册的账号保底 30）（无日/月重置），PRO 为每月 `ai.requests.monthly`=3000 次为主限额 + `ai.requests.daily`=300 次防滥用上限（按账号时区 0 点/自然月刷新）+ `ai.tokens.monthly`=300 万兜底；`ai-chat` 与 `ai-api` 统一经 `consume_ai_access` 判定（且自 2026-12-01 起仅对登录用户开放，匿名直接 401；`ai-api` 的判定逻辑在 `cloudbase/functions/ai-api/ai-access.js`），预填提示词与风格样本见 `functions/api/extract-metadata.ts`（派生至 `cloudbase/functions/ai-api/extract-metadata.js`）的 `buildIntakePrompt` 与 `src/lib/ai/styleSamples.ts`。「个性化」（原「AI 学习我的习惯」）见 `src/lib/ai/habitProfile.ts`：书签弹窗保存时用 `bmForm._aiOrigin`（只记服务端 `ai=used` 且实际填入的字段）对比最终值，记录标题 / 备注 / 分类修正；切片 `buildIntakeHabits`（→ extract-metadata `habits`，服务端 `sanitizeIntakeHabits`）、`buildCandidatePreferences`（→ ai-candidates 白名单键，已收藏站点本地 `excludeOwnedSites`）、`buildChatHabitPrompt`（→ `contextSlice.habitPrompt`，发送摘要 `hasHabits` 单列）；设置「偏好设置」分三段：「自定义偏好」＝个人记忆 `aiProfile.ts`（手动 `addManualEntry` / 编辑 / 删除，对话「记住…」同源；`buildProfileRules` 作为 `userRules` 随预填、补齐、发现好站发送，不受学习开关控制，服务端消毒限量 10×60 字）+「自动学习」修正（可删）与归纳（只读）。已服务端强制：`ai.tokens.monthly`、`ai.requests.monthly`、`ai.requests.daily`、`ai.trial.total`、`video.extract.daily`、`video.deep.daily`、`linkcheck.daily`、`linkcheck.auto(.max)`、`history.days`（2026-11-21 起 free 7 天 / PRO 365 天，仅云端 `data_history`）；`storage.bytes`（2026-11-21）与 `sync.devices` 已撤下

### 计费与会员（2026-10 上线）

- 云函数：`pay`（微信 Native / 支付宝电脑与手机网站支付：下单 / 回调 / 查单 + 幂等发货；微信 Native 已上线可收款，支付宝电脑网站支付 `alipay.trade.page.pay` + 手机网站支付 `alipay.trade.wap.pay` 代码就绪已接入自适应收银台）、`redeem`（兑换码）、`account`（注销 + 交易记录）
- 数据：迁移 `20261025000002_billing_core.sql`（plans / entitlements / orders / usage_ledger）、`20261025000004_redeem_code.sql`、`20261028000010_payment_flow.sql`；**价格与权益唯一来源 = `plans` 表（`price_cents` + `features`，PRO 月付 ¥15 / 季付 ¥36 / 年付 ¥108）**，前端不硬编码；全额退款由 `mark_order_refunded` 自动把 entitlements 设为 `refunded`
- 前端：`PurchaseModal.vue` + `usePayment`（下单/轮询/到账）、`usePurchasePlans`、`useTransactions`、`useRedeem`、`useEntitlement`，设置面板会员区
- 计费模式：`BILLING_MODE`（`shadow` 只计量 / `enforce` 超额 429）；**2026-11-07 经 `tcb fn detail ai-chat -e ulink-d1g5srvjo54b1886a --json` 实测线上为 `enforce`**，`reserve_quota → 调用 → settle_quota` 两段式计费已接入云函数（客户端断连亦会 settle）。如需回退改回 `shadow`，见 `docs/BILLING_OPS.md` §7；改额度展示前先读 `docs/BILLING_OPS.md`
- 上线手册：`docs/WXPAY_ROLLOUT.md`、`docs/ALIPAY_ROLLOUT.md`；微信与支付宝双渠道接入细节详见两份手册

### 国际化（i18n）

- `src/i18n/index.ts`：`t(key, params)` / `tN(key, n)`（复数）、`detect()`（localStorage `lv_locale` → 浏览器语言 → 中国时区 → 英文）、`setLocale`；缺 key 运行时回落中文
- **界面术语表（2026-11-22 统一）**：私密空间 / 私密空间密码（不再叫「保险柜」）、主密码（仅指端到端加密）、恢复密钥（首次出现括注 Recovery Key）、标签（不再叫「属性」）、笔记（不再叫「笔记组 / 组 / Group」）、主题笔记（不再叫「主题工作台」）、AI 助手（不再叫「AI 工作台 / 管家 / Agent」）、书签库（英文 Library，不再用 Vault 指代书签库）。文案规范：界面统一用「你」（法律文本保留「您」）；AI 标签页内的条目名不重复「AI」；名称用名词短语；不用营销腔（尊享 / 畅享 / 专属特权 / 极致 / 极客 等）、感叹号与 Emoji；功能宣传必须与 `plans.features` 实际执行一致。
- 语言包：`src/locales/zh.ts`（键全集基准）/ `en.ts`，按域拆到 `src/locales/parts/`（aiCommander、aiPro、purchase、shareApp、modals、e2eVault、editorOverlay、programmatic）；`src/__tests__/i18n.test.ts` 保障键对齐
- **生产构建按需拆中文文案（2026-12-22，`build/plugins/localeSplit.ts`）**：设置 / AI / 收银台等命名空间不进首屏，插件按源码字面量给用到的模块自动注入对应分包，开发与单测仍整包；因此**命名空间不能用变量拼**（守卫 `infra/locale-split.test.ts`），首屏代码要用这些命名空间的键须登记进 `CORE_KEYS`
- 落地页是独立静态脚本 `public/landing.js`，自带词典、**不引用 src**；改落地页双语文案要两边同步
- 规则：新增 UI 文案必须 zh/en 同时加 key，禁止在模板里硬编码中文

### 构建配置

- **双入口 MPA（2026-11-25 改版：首页 = 应用）**：`/` 与 `/app` 都直接是应用主体（`app.html`）——构建后 vite `rootAppCopyPlugin` 把 `dist/app.html` 复制为 `dist/index.html` 承接 `/`，**只在首页副本里删掉 `noindex`**（首页可收录、`/app` 仍 noindex，canonical 都指向 `https://ulink.ren/`；改 app.html 那行 robots meta 的写法需同步改插件匹配，匹配不到构建直接失败）。省掉旧方案「下载 54KB 宣传页 → 等字体 CSS → 跑 landing.js → 跳转 /app」的中转。宣传页搬到 `/about`（`about.html`，静态托管无扩展名自动补 `.html`；2026-11-25 改版为「排版考究的产品目录」：首屏 + 收 / 理 / 用 / 诺 / 价五屏 + 结尾，思源宋体标题（`scripts/subset-landing-font.py` 按 about.html 正文 + landing.js 英文词典用字子集化为 `public/landing/serif-sub.woff2`，**改文案要重跑**），画面全部是**真实应用截图**（`scripts/capture-landing.mjs` 用 Playwright 按剧本截中英两套到 `public/landing/*.webp`，界面改了重跑即可；「用」那张的 AI 回答为演示脚本、图注如实标明），旧的手绘 canvas（hero/manage/sync/share-visual.js）已删除，`public/landing/**` 不进应用 SW 预缓存；双语由 `/landing.js` 切换（`data-i18n` 文本 / `data-i18n-html` 含少量标记 / `data-i18n-aria` / `data-i18n-alt` / `data-src-en` 换英文截图，键名与 EN 词典由 `static-assets.test.ts` 校验一一对应；英文词典只用 ASCII 引号撇号，宋体里弯引号是全角字形），**landing.js 已无任何跳转逻辑**，原 `?stay=1` / 返客秒跳 / `lv_landing_seen_v1` 全部删除）；顶栏「登录」→ `/app?login=1`；**定价区不写任何具体价格/额度数字**（真源 plans 表，免费 / PRO 只做定性对比，`src/__tests__/landing-prices.test.ts` 与 `e2e/landing.spec.ts` 锁死不得出现 ¥、划线价与「N 次/天/万字」），PRO 按钮 → `/app?upgrade=1` 直开购买弹窗（App.vue 读参即清 query）。dev 由 `mpaAliasPlugin` 把 `/`、`/app`、`/s/*` 重写到 app.html、`/about` 到 about.html；**preview 不重写 `/`**（直接服务 dist/index.html，与生产一致）。**首页备案号**：ICP 号必须在首页可见——`app.html` 的 `#app` 内静态写一份（不执行 JS 的核查工具可读，Vue 挂载后替换），运行时由书签列表末尾居中的 `SiteBeian.vue` 展示（滚到底可见，分享态与扩展侧栏模式不渲染）；公安备案号下发后填 `config/site.ts` 并同步 `app.html`、`landing.js`。应用内官网书签：`ensureOfficialSiteBookmark` 固定 id `bm_ulink_home` / `bm_ulink_landing` 指向 `/about`，旧值 `/?stay=1` 启动时幂等改写（用户手改过的 URL 不动）。PWA `start_url`、`share_target.action` 与扩展 `pwa-open.js` 仍指向 `/app`；分享态退出剥路径回 `/app`（stores/share.ts `_stripSharePath`）
- **路径别名**：`@/*` → `src/*`（tsconfig.json + jsconfig.json）
- **构建系统（2026-12-01 模块化）**：`vite.config.ts` 只做装配（~90 行），实现拆在 `build/`：`plugins/`（`buildInfo` → `/version.json`、`securityHeaders`（CSP 真源 + `securityMetaPlugin` + dev/preview `headersPlugin`）、`purgeCss`、`mpa`（`rootAppCopyPlugin` / `mpaAliasPlugin`）、`legal/`（`index` 插件 + `renderer` 内联渲染器）、`metadataExtractor`（dev/preview 元数据中间件）、`bundleBudget`）+ `pwa.ts`（workbox 配置）+ `manualChunks.ts` + 纯函数核心 `bundleBudget.ts` / `cssAudit.ts`（单测 `src/__tests__/build/`）。`vite.config.ts` 与 `build/**` 已纳入 `typecheck`（tsconfig.e2e.json）与 `lint:scripts`。插件注册顺序有语义（见 vite.config.ts 头注释）。法律渲染器两份实现（`build/plugins/legal/renderer.ts` 与 `src/lib/legal/renderLegalDoc.ts`）的一致性由 `legalRendererParity.test.ts` 逐字比对真实文档钉死
- **包体硬预算**：`build/bundle-budget.json`（gzip 口径）——首屏（入口 + 静态 import 闭包 = modulepreload 集合）JS / CSS / 请求数、单 chunk 上限（大库 `chunkGzipOverrides` 单列，key 为去 hash 的 chunk 名）、JS 总量；用到 97% 告警。CI build 设 `ULINK_BUILD_STRICT=1`，超预算构建失败；本地只告警。报告在 `node_modules/.cache/ulink-build/bundle-budget.json`（CI 上传为 `build-reports` artifact）。2026-12-01 基线：首屏 JS 464KB / CSS 34KB / 29 请求，JS 总量 1030KB，预算 = 实测 +5%。**2026-12-29 起预算留日常余量（首屏 285KB / 总量 1200KB），不再每次贴着实际值调**；每次涨了多少由 CI「Bundle size change」（`scripts/compare-bundle.mjs`）对比 main 写进运行摘要，首屏涨 3KB 或总量涨 15KB 以上会提醒
- **手动分包**：tiptap-core、tiptap-extensions、prosemirror、dexie、dompurify、fuse、pinyin-pro、vue-vendor、cloudbase（`build/manualChunks.ts`；其余第三方不兜底合并，由打包器就近放置）。改分组会改 chunk 名 → 同步核对预算 overrides（失效条目构建时会列出）。首屏组件改懒加载时，看清共用小模块有没有被拆成零碎首屏分包（书签 / 笔记操作统一进 `bookmark-core`）。云开发查询依赖由 `plugins/slimRdbClient.ts` 剪掉小程序专用补丁（2026-12-27，约省 17KB），升级 `@cloudbase/js-sdk` 后若 `slim-rdb-client.test.ts` 变红，按新结构改标记
- **首屏（2026-12-22）**：`app.html` 内联静态骨架 + 主题引导脚本（CSP 按哈希放行，`build/plugins/bootShell.ts`），主样式表后移、字体由 `lib/webFonts.ts` 延后挂载，书签读完后 `lib/bootShell.ts` 撤骨架；改导航 / 顶栏 / 卡片尺寸或主题色须同步骨架。`schemas.ts` 用 `zod/mini`（勿改回 `zod`）；导入导出、移动到私密空间、书签智能预填（`lib/ai/bookmarkAssist.ts`）、语义检索均为用到才加载，**首屏模块不要静态引用它们** **云开发 SDK 也是懒加载**：只允许 `lib/cloudbaseSdk.ts` 引用 `@cloudbase/*`、只由 `lib/cloudbase.ts` 动态加载；`dbFrom`/`dbRpc` 仍可同步调用（await 时才加载），取 Auth 先 `await ensureCbReady()` 再 `getCbAuth()`，Storage 用 `await getCbStorage()`；加载失败返回 `CB_SDK_LOAD_FAILED`（登录态未知，不等于未登录），由 `registerAuthRecoverListeners` 定时重试，不触发整页刷新。点了才打开的弹窗用 `lib/offlineChunk.ts` 的 `lazyModal(加载, 收起)` 声明（离线缓存没装好就断网时给提示，联网后不刷新即可打开），不要直接 `defineAsyncComponent`；E2E 断网前先 `waitOfflineReady(page)`。
- **PurgeCSS**：`build/plugins/purgeCss.ts`，`PURGECSS_SAFELIST` 保护动态类名（`/^card-/`, `/^modal-/`, `/^ctx-/` 等前缀）。⚠️ **现状：生产 CSS 实际未被净化**——Vite 把全局样式与组件 scoped 样式合进同一产物，所有 CSS 都含 `[data-v-`，插件对这类文件整份跳过（防改坏 scoped 规则）；改为 dry-run（greedy 保留 `data-v-*` 规则）只出报告，实测即便启用也仅省约 3.6KB/343KB。**误杀审计**（`build/cssAudit.ts`）：收集源码动态 class 前缀（`` `x-${}` ``、`'x-' +`、`<Transition name="x">`），被删选择器里「源码无字面、不在白名单」的元凶 class 命中前缀即判疑似误杀；实际净化的文件出现疑似误杀时 strict 构建失败，报告在 `node_modules/.cache/ulink-build/purgecss-audit.json`。确认是死代码的 class 加 `PURGE_AUDIT_IGNORE`
- **PWA**：vite-plugin-pwa，配置在 `build/pwa.ts`（favicon-cache、font-cache、pages-cache NetworkFirst）；HTML 与 `/version.json` 不进 precache 是 check:prod 与「部署后一次刷新即新」的契约，由 `infra-module7-audit-fixes.test.ts` 钉死
- **安全头**：dev/preview 由 `build/plugins/securityHeaders.ts` 的 `headersPlugin` 注入真实响应头；生产形态（2026-11-12 起）为 `/`、`/app`、`/legal/*` 均直连静态托管，XCTO / XFO / HSTS / Referrer 由网关「自定义域名 → Headers 设置」统一注入，CSP 由构建期 `securityMetaPlugin` 注入页面 `<meta>`（法律页另有 `default-src 'none'` 的严格 CSP meta）；`edge-headers` 云函数代码仍保留但已不在入口路径上；分享页 `/s/*` 由 `share-ssr` 下发严格 CSP + XCTO/XFO/Referrer/HSTS
- **未知路径**：CloudBase 静态托管（腾讯云 COS）对不存在路径返回 404（2026-10-31 实测），不再是 Cloudflare 的 SPA 回退；应用自身不依赖 history 路由（入口固定 `/app`，分享走网关 `/s/*`），新增前端路由需同时在托管侧配回退
- **前端部署**：`npm run build` 产物由 CI 部署到 **CloudBase 静态托管**（`tcb hosting deploy ./dist --entry <全部 html,sw.js,version.json>`）；**后端云函数**用 `node scripts/deploy-cloudbase-fn.mjs <fn>`。Cloudflare Pages 已全面退役（原 `/api/*` 已迁入 CloudBase `ai-api` 云函数，`ulink.pages.dev` 不再承载端点）

### CLI（已归档，2026-10-31）

`cli/` 子项目已于 2026-10-31 从活跃代码树移除（面向零基础用户、无分发渠道、仍指向已停用的 Supabase）。代码保留在 git 历史 `6cf8783`，找回方式与理由见 `docs/ARCHIVED_CLI.md`；**不要在主项目内新增 CLI 功能**，需要自动化能力时优先考虑 MCP Server / 开放 API。

### 浏览器扩展

`extension/` 目录包含 Manifest V3 浏览器扩展（Edge 已发布，Chrome 和 Firefox 见路线图；`npm run ext:pack` 打包）。从 2.0.0 起侧边栏使用主站 iframe，登录、数据库和加密操作由主站完成。
- 文件：`sidepanel.html` / `sidepanel.js`（iframe 嵌入 `https://ulink.ren/app?mode=panel`，15 秒无握手显示离线兜底；推当前标签页、按主站回报设角标 ✓）、`panel-bridge.js`（协议纯函数，与主站 `src/lib/extPanel.ts` 同构，vitest 锁两端契约；本地调试可 `sidepanel.html?app=http://localhost:4173`，只允许本地地址）、`background.js`（快捷键 Ctrl+Shift+S / 右键：在用户手势内同步 `sidePanel.open` → 现场提取元数据 → `PANEL_SAVE` 交付，侧边栏尚未就绪则暂存由 `PANEL_READY` 领取；侧边栏打不开时退回 `pwa-open.js` 新标签 `ext_save` 静默保存）、`meta-extract.js`（OG/描述/划词/视频字幕）。
- 权限：`sidePanel` / `activeTab` / `contextMenus` / `scripting`，host 仅 `https://ulink.ren/*`；**不申请 `tabs`**（H10 隐私取舍）——切换标签后若无 activeTab 授权拿不到网址，主站「当前页」卡片隐藏，快捷键 / 右键 / 点图标仍可用。**点图标必须走 `action.onClicked` 自己开侧边栏**（2.3.2 起）：`openPanelOnActionClick: true` 由浏览器代开，不给 activeTab 授权；侧边栏开着时再点图标，卡片不是当前页就刷新，已是当前页则收起。
- **2.1.0 在网页上保存密码 / 2.1.1 从浏览器书签导入 + 划词保存与已收藏提示**（详见 `docs/EXTENSION_ROADMAP.md`）：新增必需权限只有 `storage`；「读取所有网站」（`optional_host_permissions` http/https）与 `bookmarks`（`optional_permissions`）都是可选权限，**不得放进必需权限**（老用户更新会被停用）。权限申请都必须在外壳收到主站消息时同步调用（`consent-request` / `assist-enable` / `bookmarks-request`）；登录识别（`ulink-login-detect`）与划词按钮（`ulink-web-assist`，`assist.js` + `assist-button.*`）同意后才 `registerContentScripts`；两项都关时才交还网站权限（后台回 `release`）。主站侧 `useExtCredentials.ts` / `useExtBrowserTools.ts` 都按需加载（首屏请求数预算）；已收藏提示用 `lib/extSiteIndex.ts` 把主机名做成 SHA-256 截断哈希推给扩展，两端算法由 `panel-bridge-2-1-1.test.ts` 锁定。
- **2.3.0 候选**：Edge 原生右键菜单「用与链填写密码」绑定顶层标签的 HTTPS 来源、文档和表单。主站按需解锁、选择账号并只解密一条，现有 `activeTab` 与 `scripting` 权限足够。字幕摘要与阅读视图见[路线图](docs/EXTENSION_ROADMAP.md)，代填协议与发行限制见[安全协议](docs/EXTENSION_PASSWORD_FILL.md)。
- **视频链接读取兜底（2026-12-28）**：B站等会拦云服务器。侧边栏的 AI 助手里，服务端解析失败且当前标签页就是该视频时，用扩展已推来的标题与网页描述（`src/lib/ai/openTabVideo.ts`），不新增权限与协议，现有商店版本可用；切标签后扩展拿不到网址时需先在该页触发一次快捷键 / 右键授权。
- 文案：`_locales/{zh_CN,en}` 只保留实际引用的键（护栏测试校验两语同构且无缺键）。
- 1.x 历史：1.2.2 平台视频深度解析下线；1.2.3 删除其残留代码与 `storage` 权限。

**主站侧（侧栏模式）**：直接嵌入 `/app?mode=panel`，主站在 iframe 里完整运行（登录态 / IndexedDB / `navigator.locks` / BroadcastChannel 与普通标签页共享，Chromium 实测；Firefox 未验证）。
- `src/lib/extPanel.ts`：协议纯函数。消息带 `ns:'ulink-ext'` + `v:1`；入站 `tab`（字段白名单 + 截断，URL 只放行 http(s)）/ `save`；出站 `ready` / `matched {url, saved}`（去重）。只收 `window.parent` 且 origin 为 `chrome-extension://` / `moz-extension://` 的消息，含网址的出站消息只发给已确认的扩展 origin；侧栏模式要求真的被 iframe 嵌入，sessionStorage `lv_ext_panel_mode` 跨刷新延续。
- `src/stores/extPanel.ts` + `src/composables/useExtPanel.ts`（App.vue setup 内调用）+ `components/shell/ExtPanelCurrentPage.vue`。保存**复用主站新增书签弹窗**：真实网页标题经 `cleanWebTitle` 去品牌尾巴后置 `_userEditedTitle=true` 且 `_autoTitle` 同值（本地按路径猜的标题不得覆盖、AI 仍可替换）；划选文字作为用户备注保留；已收藏则打开编辑。
- `src/lib/crossInstance.ts`：同浏览器多实例「已落盘」广播（BroadcastChannel `linkvault-data`，只广播主页空间）；`useAppLifecycle.reloadFromOtherInstance` 在本实例空闲时从 IDB 重载，忙则 800ms 后重试。同一 300ms 防抖窗口内两边同时改仍是后写者为准。
- 安全头（⚠️ 线上生效点在**网关**，不在 `edge-headers`）：2026-11-12 起 `/`、`/app`、`/legal/*` 为静态托管直连，XFO/XCTO/HSTS/Referrer 由网关「自定义域名 → Headers 设置」统一注入，CSP 只在页面 `<meta>`（`frame-ancestors` 不能经 meta 交付）。线上 `/app` 只有 `X-Frame-Options: SAMEORIGIN` 时扩展 iframe 会被拦（Chromium 实测）。上线侧栏需在网关域名层**追加一个只含 frame-ancestors 的 CSP 响应头**：`Content-Security-Policy: frame-ancestors 'self' chrome-extension://epjlkfndeonlpjocdafoiaomdigopeeh`（Edge 商店 ID；只有这一条指令，不会与页面 meta CSP 的其他指令取交集），**动作必须选「仅不存在时添加」**——选「存在时覆盖」会把 `share-ssr` 自带的整条严格 CSP（script-src / object-src 'none' / frame-ancestors 'none'，分享页唯一的 XSS 防线，页面无 meta 兜底）替换掉（2026-11-23 上线时踩过，已改正），XFO 保留（现代浏览器在有 frame-ancestors 时以 CSP 为准，Chromium 实测成立，`check:prod` 不受影响）。`edge-headers` 代码里同步加了相同的扩展 ID 白名单（`EXT_FRAME_ORIGINS` 可追加），仅在 `/app` 重新路由回该函数时生效。dev/preview 放行 `chrome-extension: moz-extension:`。
- ⚠️ 发布顺序：**先在网关域名层加上述 frame-ancestors 响应头（并上线主站），再发扩展 2.0**，否则侧边栏只会显示「暂时连不上与链」。✅ 2026-11-23 已在网关添加（仅不存在时添加），并用真实扩展对生产站验证：商店 ID 外的扩展被拦，换成本地 ID 后侧栏握手、保存弹窗预填正常。

### 样式

CSS 按功能模块拆分到 `src/styles/` 目录：tokens.css（设计变量）、reset.css、layout.css、cards.css、group.css、editor.css、modals.css、overlays.css、header.css、nav.css、filter.css、batch.css、drag.css、settings.css、toast.css、responsive.css、utility.css，由 main.css 统一导入。

## 编码规范

- **禁止 var**，用 const/let
- 新 Vue 组件放入 `src/components/` 对应子目录
- UI 文本用中文，代码注释用中文
- 测试文件放 `src/__tests__/`，子目录有 `composables/` 和 `stores/`
- 单元测试使用 vitest + jsdom + @vue/test-utils
- E2E 测试在 `e2e/`，使用 Playwright（`playwright.config.ts` 自动起 dev server，baseURL `localhost:5173`，仅 chromium，CI 下重试 2 次且 `failOnFlakyTests`——重试才过也判红）。dev 模式 2026-11-29 起也是 **CloudBase 形态**（`playwright.config.ts` 注入假 envId / publishable key / 基址 `test.ulink.ren`；需登录的用例用 `e2e/helpers/cloudbaseSession.ts`：内存云端 + 真实 UI 密码登录；原 Supabase 形态的 supabaseMock / l1-sync-mock / l2-sync-real 已删除，见 `docs/SUPABASE_RETIREMENT.md` P2）；**同步与支付只在 prod 模式跑**（`LV_E2E_PROD=1`）：`e2e/helpers/cloudbaseMock.ts` 是多设备共享的内存 PostgREST 云端（复刻 032/035 墓地与防复活触发器），用例 `cloudbase-sync.spec.ts`（双设备往返 / 删除不复活 / 离线补推 / 冲突 / 云端故障）、`cloudbase-security.spec.ts`（主密码跨设备：云端全表无明文 / base64 泄露、错误密码不改云端；私密空间数据不上云）、`cloudbase-account-switch.spec.ts`（跨账号隔离：A 会话异常断掉后登录 B 不串号、切回 A 原样恢复并补推；双标签页换号后另一页自动重载不写旧快照。mock 多账号 `createCloudBaseBackend(A, [B])` + `liveFor(table, sub)`，`LV_E2E_DEBUG=1` 打印各标签页导航/认证日志）与 `purchase-flow.spec.ts`；设备操作辅助在 `e2e/helpers/cloudbaseDevice.ts`
- 测试 setup 文件 `src/__tests__/setup.ts`：mock localStorage，每个测试自动创建新 Pinia 实例

## 窄屏布局与触屏操作分离（2026-12-09）

`ui.isMobile`（`utils.isMobile()`，`max-width: 768px`）只决定**布局**。**交互方式**看 `ui.touchUi`（getter，`isMobile && !finePointer`）或非组件处的 `utils.isTouchInteraction()`；`finePointer` 来自 `(hover: hover) and (pointer: fine)`，`useGlobalEvents` 监听其变化（插拔鼠标）。

已按交互方式判断的位置：全局右键菜单（`useGlobalEvents.onContextMenu`）、长按（`useLongPress`）、批量拖拽手柄（`useMobileDragReorder`）、卡片 `draggable` / ⋮ 菜单按钮 / 展开按钮 / 列表键盘导航（`BookmarkCard`、`GroupCard`）、笔记内嵌卡片 `draggable`（`useInlineCard`）、属性右键（`AttrDropdown`）、AI 工作台自动聚焦（`AiWorkspace`）。底部弹层、详情抽屉、设置分页等仍按宽度（窄屏放不下浮层）。

效果：浏览器扩展侧边栏与拉窄的电脑窗口（窄屏 + 鼠标）右键出菜单、可直接拖拽排序、悬停出操作按钮；手机（窄屏 + 触屏）与宽屏行为不变。单测环境无 `matchMedia`，`finePointer` 恒为 false，故 `touchUi` 等于 `isMobile`。

## 移动端拖拽排序

`useMobileDragReorder.ts` 是纯原生 pointer events 实现（非第三方库），iOS 原生风格：
- 原元素 `position: fixed` 跟手，无克隆体
- 仅 Y 轴移动，X 轴锁定
- 占位符在原位，其他卡片通过 CSS transition 平滑让位
- 所有 DOM 操作（卡片位置、占位符、边缘滚动）统一在 `requestAnimationFrame` 循环中执行，避免 pointer events 和 rAF 之间的竞争条件
- 仅在 `batchMode` 时通过 `.batch-drag-handle` 手柄触发
- 边缘滚动：靠近滚动容器边缘 60px 内自动滚动，速度与距离成正比

## 运维与安全

- **CSP / 安全响应头**：规则定义在 `build/plugins/securityHeaders.ts` 的 `securityHeaders`（script-src `'self'`、无 unsafe-inline；connect-src **2026-12-01 起收窄为白名单**（唯一真源 `src/config/cspSources.ts`：同源 + `*.ulink.ren` + CloudBase SDK 网关 / 认证 / 存储直传主机），死链检测已全量走服务端（check-link 带签名调海外探针），浏览器不再直连任意 URL——**新增浏览器直连第三方必须先改白名单**，漏掉的主机由页面内 `securitypolicyviolation` 遥测（`src/lib/cspTelemetry.ts`）上报到 error_logs（component=csp）；见 `docs/CSP_ANTIABUSE_DESIGN.md`）。生产形态（2026-11-12 起）：`/`、`/app`、`/legal/*` 均为静态托管直连，XCTO/XFO/HSTS/Referrer 由网关「自定义域名 → Headers 设置」统一注入，CSP 在页面 `<meta>`（`securityMetaPlugin`）；`edge-headers` 云函数代码保留但已不在入口路径上；分享页 `/s/*` 由 `share-ssr` 下发严格 CSP + XCTO/XFO/Referrer/HSTS。`npm run check:prod` 探测 `/app`、`/legal` 与分享页 `/s/*`（校验 share-ssr 严格 CSP 特征指令 + XFO/XCTO/noindex，防网关覆盖），缺失退出码 4
- **网页正文读取（`read-page`，2026-12-27 由 `jina-proxy` 改名）**：`src/lib/ai/pageReader.ts` 只请求自家 `cloudbase/functions/read-page/`，由它直接抓取目标网页（`page-fetch.js`：每一跳校验 URL 与 DNS 并固定到校验过的 IP；`page-text.js`：线性扫描提取标题 / 描述 / 正文），不再经 r.jina.ai（上海机房连不上）。鉴权 + 每用户限流（fail-closed）+ 日预算 + CORS fail-closed + 超时与大小上限；日志不记网址。前端每次触发以 toast 告知目标 URL 会发到与链服务器。禁止前端直连外部抓取服务。
- **视频/媒体解析现状（`extract-video` + 端侧多模态直连）**：`ulink-video-worker` 云托管容器已于 2026-11 **下线并删除**（`scripts/video-worker/` 已移出工作树，切勿重新部署）；深度媒体解析已改由前端 `unifiedMedia` 压缩与音频物化直连境内大模型原生多模态。`extract-video` 云函数保留 B 站原生适配器 / YouTube Data API（需 `YOUTUBE_API_KEY`）/ r.jina.ai 兜底。旧 Worker 接口已退役，响应如实带 `provider` / `degraded` / `fallback_reason`，前端必须消费 `degraded` 并对用户披露降级。实际 AI 服务商名单与联系方式维护在 `src/config/aiProviders.ts`（产品内入口「设置 → 关于 → AI 服务商」）；平台域名清单唯一真源 `src/config/videoPlatforms.json`，经 `node scripts/build-fn-assets.mjs` 派生。**无可信 IP 防刷体系已于 2026-12-01 落地（`docs/CSP_ANTIABUSE_DESIGN.md`）**：统一使用 `cloudbase/_shared/abuse-guard.ts` / `tier-gate.ts` / `daily-budget.ts` / `weak-ip.ts`（按身份分池、PoW 通行证 `account` 签发、全局日预算熔断，`X-Forwarded-For` 仅作弱哈希日志）。
- **云函数 check-link**（生产 `cloudbase/functions/check-link/`）：私有 IP 黑名单 + DoH SSRF 校验；超时/CORS/限流由环境变量控制；限流 fail-closed（`consume_rate_limit`）；**2026-12-01 起只对登录用户开放**（匿名 401 `login_required`，前端未登录不发请求并引导登录；AI 的 ai-chat / ai-api 同样只对登录用户开放），上海视角失败时服务端带 HMAC 签名调用海外探针 `ulink-probe.pages.dev`；`tier-gate` 按身份分池保护全局桶并叠加 `daily-budget` 熔断；内网书签不检测；手动检查（`mode=manual`）按 `plans.features['linkcheck.daily']` 计每日额度（按账号时区 0 点刷新），自动巡检（`mode=auto`）按 `linkcheck.auto.max` 限制；history 行数由迁移 033 剪枝触发器自动收敛（每书签留 5 条，与客户端 MAX_HIST 同口径）
- **错误追踪**：Vue errorHandler → `src/lib/errorReporter.ts` → CloudBase `error_logs` 表（生产经 `report-error` 云函数写入，5s 节流）；`ai-chat` 没成功的请求由 `_shared/chat-failure.ts` 直接写一条（`component='ai-chat'`：停在哪一步、什么原因、等了多久；账号只存指纹、不含提问内容，登录失效与次数用完等正常拒绝不记）
- **公开分享**：匿名读取走受控的 SECURITY DEFINER RPC，组链接以分享 key 解析。实现与依据见上方分享功能说明
- **CI/CD**：四个 workflow —— `.github/workflows/ci.yml`（门禁 + 部署）、`cert-check.yml`（证书到期监控）、`backup-check.yml`（每日数据库备份心跳：北京时间 09:00 查当天 `db_backup`，缺失即红）与 `prune-hosting-assets.yml`（手动触发，清理托管 `assets/` 下「不在线上 sw.js 引用里且超过 30 天没被重传」的旧分包，默认只统计，`mode=delete` + `confirm=DELETE` 才删）；依赖更新走 `.github/dependabot.yml`（npm 周检 / GitHub Actions 月检）。`ci.yml` 的 job：
  - `lint-test`：npm ci → lint、脚本 lint、typecheck、数据库契约测试 → `npm audit --omit=dev --audit-level=moderate`（阻断）→ 严格构建并上传产物。全依赖 high 审计允许继续，具体以 workflow 为准
  - `unit`：3 分片并行（`--shard=i/3 --reporter=blob`，`VITEST_COVERAGE_SHARD=1` 让分片只产出含覆盖率原始数据的 blob、不判门槛）
  - `coverage`：`needs: unit`，`vitest --merge-reports --coverage` 合并 3 片结果并按 `vitest.config.ts` 的 thresholds 判覆盖率门槛
  - `e2e`：Playwright chromium（带 `~/.cache/ms-playwright` 缓存加速），5 份并行：dev 全套 2 片（`--shard`）+ 生产构建 3 组（在 `matrix.include` 里点名文件，新增只在生产构建跑的 spec 要加进去）；`cloudbase-sync` / `-security` / `-account-switch` 文件内也并行，这几个文件里的用例必须各自建云端和设备，不要共享状态
  - `deploy`：`needs: [lint-test, coverage, e2e]`（**测试全绿才发布**）+ `if: refs/heads/main`（PR 与其它分支绝不发布）→ 复用 `lint-test` 构建产物 → `node scripts/upload-hosting-assets.mjs` 上传 `assets/`（见下条）并移出 dist → `tcb hosting deploy ./dist --entry <全部 html,sw.js,version.json>`（CloudBase 静态托管）。**不用 `--safe`**：它每次发布前把线上全部文件服务端复制到 `.cloudbase-backup/` 且从不清理，文件越积越多、单步 6.5 分钟；改由 `--entry` 保证入口最后上传，中途失败线上仍是旧版本。回滚：重跑旧提交那次成功的 run（`gh run rerun <run id>`，30 天内有效）或在 main 上 `git revert`；`gh workflow run --ref` 只收分支 / 标签，不能填提交号
  - **静态资源压缩（2026-12-26）**：`ulink.ren` 直连云开发网关（DIRECT），网关不压缩响应，平台自动压缩只随「边缘加速」提供（要标准版）。因此发布前把 `assets/` 预压成 **Brotli**（`Content-Encoding: br`，网关原样放行）并设一年 `immutable` 缓存；**不能用 gzip**，网关会先解开再发。脚本上传后经线上网关核对首屏全部文件与最大的 5 个（压缩格式、缓存头、内容），不过即失败，入口未传、线上不变。HTML / `sw.js` / `version.json` 不压缩、不长缓存。⚠️ 手动 `tcb hosting deploy ./dist` 会用未压缩文件覆盖 `assets/`。`npm run check:prod` 会显示线上是否仍压缩
    - 认证：`tcb login --cloudbase-api-key`（非交互），密钥取 `secrets.CLOUDBASE_APIKEY`；**未配该 secret 时跳过部署并告警**，门禁照常执行
    - 手动重部署：`gh workflow run ci.yml --ref main`
    - 线上版本自检：`npm run check:prod` —— 比对 `https://ulink.ren/version.json` 的 `commit` 与本地 HEAD（构建时由 vite `buildInfoPlugin` 注入；设置→关于 也显示短提交号），并探测安全防护（CSP/Referrer/XCTO）。退出码 0=一致且安全防护完整 / 1=不一致 / 2=线上无该端点（旧版本）/ 3=网络失败 / 4=版本一致但安全防护不完整
    - ⚠️ **CI 部署与手动 `tcb hosting deploy` 互斥**（会互相覆盖），统一走 CI
  - Supabase 时代的 `supabase-db-test` 门禁已于 2026-10-27 移除（验证的是已停用的 schema，对现网无保护作用）；`supabase/` 归档目录已于 2026-11-30 删除，找回方式见 `docs/ARCHIVED_SUPABASE.md`
- **证书监控**：`cert-check.yml` 每周一 02:00 UTC 检查 `ulink.ren` 证书剩余天数（腾讯云免费 DV 仅 90 天），将到期时自动开 issue；**只提醒、不自动申请**——真要续期需手动触发并勾选 `apply`，且最后一步要在 CloudBase 控制台手动关联证书
