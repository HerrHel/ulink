# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

与链（ulink，原 LinkVault）— 单页书签管理器（PWA）。Vue 3 + Pinia + TipTap 编辑器，Vite + TypeScript，localStorage + IndexedDB（Dexie）持久化，云端同步/认证走**腾讯云开发 CloudBase**。**双语**：中文「与链」/英文「ulink」，UI 语言切换入口在设置面板（设置→语言）；源码注释沿用中文。

> ⚠️ **后端现状（2026-12-06 核对）**：生产已全量切换 CloudBase；**2026-11-30 起前端已无 Supabase 代码**（`VITE_BACKEND` 开关、`lib/supabase.ts` 垫片、`@supabase/supabase-js` 依赖均已删除，见 `docs/SUPABASE_RETIREMENT.md`），Supabase 仅为历史迁移来源，`supabase/` 归档目录也已于 2026-11-30 删除（快照 tag `supabase-archive-final`，见 `docs/ARCHIVED_SUPABASE.md`），**不要再引入 Supabase 依赖**。15 个 HTTP 云函数（含开放 API / 远程 MCP `kb-api`，见 `docs/OPEN_API.md`；手机管理后台 `admin-console`，见 `docs/ADMIN_CONSOLE.md`）+ `maintenance` 定时任务，Cloudflare Pages 退役且 `/api/*` 迁入 `ai-api` 云函数，`video-worker` 容器已下线改走 MiMo 多模态直连。部署 `node scripts/deploy-cloudbase-fn.mjs <fn>`。完整说明见 `AGENTS.md` 顶部「后端现状」区块与 `docs/CLOUDBASE_MIGRATION.md`。

> 本文档为精简版，完整架构与模块清单见根目录 `AGENTS.md`（两者需同步维护）。

Codex 的项目记忆入口、读写规则与后续待办见 [长期记忆总索引](docs/agent-memory/README.md)。

## 常用命令

```bash
npm run dev          # 开发服务器（自动打开浏览器；自己用 npx vite 另起端口默认不打开，别写 --open false）
npm run build        # 生产构建到 dist/
npm run preview      # 预览生产构建
npm run lint         # ESLint 检查 src/（--max-warnings 0，warn 也阻断）
npm run typecheck    # TypeScript 类型检查
npm run test         # 单元测试（vitest run）；test:watch 监听、coverage 覆盖率
npm run test:db      # 数据库契约 / RLS 断言集（PGlite 本地回放全部迁移，无需 Docker，见 cloudbase/tests/README.md）
npm run test:pg-stress  # 真实 PG 17.11 并发 / 锁等待 / 零点翻转压测（embedded-postgres 临时实例，见 docs/HTTP_ENTRY_AUDIT_20261208.md）
npm run admin        # 本机管理页：查用户 / 订单 / 反馈 / 报错，延长会员、封禁、登记退款（连线上库；-- --demo 用假数据，见 docs/BILLING_OPS.md §6）
npm run test:e2e     # Playwright E2E（e2e/，自动起 dev server）
npm run release:manifest  # 发布清单：列出要发的迁移 / 函数 / 站点 / 后台 / 扩展及顺序，查漏发（只读，见 docs/ARCHITECTURE_PHASE_5_20261223.md）
```

单文件：`npx vitest run src/__tests__/utils.test.ts`；`npx playwright test e2e/app.spec.ts`

## 编码规范（硬性要求）

- **禁止 var**，用 const/let
- UI 文本、代码注释一律用中文
- 新组件放 `src/components/` 对应子目录；测试放 `src/__tests__/`（子目录 `composables/`、`stores/`）
- 单测：vitest + jsdom + @vue/test-utils，setup 为 `src/__tests__/setup.ts`（mock localStorage，每测试自动建新 Pinia 实例）
- E2E：Playwright 仅 chromium，baseURL `localhost:5173`，CI 下重试 2 次；dev 默认套件 2026-11-29 起也是 **CloudBase 形态**（假 envId / 基址，需登录的用例用 `e2e/helpers/cloudbaseSession.ts`：内存云端 + 真实 UI 密码登录；原 supabaseMock / L1 / L2 已删除，见 `docs/SUPABASE_RETIREMENT.md`）；**同步/支付**只在 prod 模式（`LV_E2E_PROD=1`，build+preview）跑：`e2e/helpers/cloudbaseMock.ts` 是多设备共享的内存 PostgREST 云端（复刻墓地/防复活触发器），用例见 `cloudbase-sync.spec.ts`（同步）、`cloudbase-security.spec.ts`（主密码跨设备 + 私密空间不上云）、`cloudbase-account-switch.spec.ts`（跨账号隔离：会话异常后换号、双标签页；mock 支持多账号 `createCloudBaseBackend(A, [B])`）、`purchase-flow.spec.ts`；CI 开 `failOnFlakyTests`，重试才过也判红
- CI：四个 workflow —— `.github/workflows/ci.yml`（门禁 + 部署，`lint-test`、`unit`（3 分片）、`e2e`（dev 2 片 + 生产构建 3 组）并行，`unit` 后由 `coverage` 合并分片报告并判覆盖率门槛，全绿后 `deploy`）+ `cert-check.yml`（证书到期监控）+ `prune-hosting-assets.yml`（手动清理托管 assets/ 旧分包，默认只统计）+ `backup-check.yml`（每天北京时间 09:00 查当天 db_backup 是否存在，缺失即红并发邮件）。`deploy` 仅 main 且测试全绿才发：复用 build 产物 → `tcb login --cloudbase-api-key` → `tcb hosting deploy ./dist --entry <全部 html,sw.js,version.json>`（CloudBase 静态托管；`assets/` 先由 `scripts/upload-hosting-assets.mjs` 预压成 Brotli + 一年缓存单独上传并经网关核对，**手动 `tcb hosting deploy ./dist` 会用未压缩文件覆盖它们**；入口文件最后上传，**不用 `--safe`**：它每次全量服务端备份且不清理，单步 6.5 分钟）。未配 secret 时跳过部署但门禁照常执行；手动重部署 `gh workflow run ci.yml --ref main`；线上版本自检 `npm run check:prod`。⚠️ **CI 部署与手动 `tcb hosting deploy` 互斥**，统一走 CI
- ESLint（`eslint.config.js`，Flat Config，v10）：ts/js 基础规则作用 `src/**/*.{js,ts}`（no-undef 由 TS 接管故关闭），`.vue` 由 vue flat/recommended 管理，高价值规则（require-v-for-key / no-mutating-props 等）钉 error：
  - error：no-eval / no-implied-eval / no-caller / no-redeclare / no-dupe-keys / no-duplicate-case
  - warn：no-unused-vars（`_` 前缀豁免，args 忽略）/ no-constant-condition / no-debugger / no-empty / no-unreachable / eqeqeq（smart）

## 架构要点

### Store（`src/stores/`，`app.ts` 为 Facade）

- `data.ts` — 数据 CRUD（bookmarks / siblingGroups / categories / customAttributes）、过滤、排序
- `ui.ts` — 运行时 UI 状态；`undo.ts` — 每组独立 undo/redo 栈
- 覆盖层：`toast.ts` / `contextMenu.ts` / `actionSheet.ts` / `attrDropdown.ts` / `overlay.ts`
- 其余：`auth.ts`（认证状态；身份 SDK 经 `src/lib/authDriver.ts` 驱动，类型为其自有的 `AuthUser` / `AuthSession`）、`e2e.ts`（加密开关与解锁状态）、`vault.ts`（主密码/生物识别安全）、`sync.ts`（同步状态/conflicts/realtime）、`share.ts`（分享只读态）+ `shareShadow.ts`（影子数据）
- ⚠️ **禁止使用 bridge 服务定位器**：原 `composables/bridge.ts` 已彻底删除（commit 34a2fef9、055779e0），组件间通信一律走对应 Pinia Store

### 持久化

`persist.ts`（IDB 权威 + localStorage 缓存）、`storage.ts`（Dexie，突破 5MB 限制）、`migrations.ts`（旧格式加载时自动兼容）

**坏数据与导入（2026-12-26）**：本地数据校验不过时**不得回落成示例数据**——完好缓存优先，否则只修补 / 去掉坏记录（`lib/salvage.ts`），原始内容另存 IDB `linkvault_corrupt:<owner>:<时间>` 并提示下载。导入备份：回收站条目仍进回收站；云端彻底删过的 id（墓园 + 本机 `lv_purged_ids`）换新 id（`_remapPurgedIds`），新增导入路径走 `previewAndImport`（先出预览、确认后才写入；清单在 `domain/importPreview.ts`，弹窗 `ImportPreviewModal.vue`，单测默认自动确认见 `__tests__/setup.ts`）；最近一次导入可整批撤销（`domain/importUndo.ts`，记录只存 ID 与指纹，保留 7 天）；备份里的密文经 `domain/importSecrets.ts` 处理，打不开的不写入。

**按账号分仓（`src/lib/dataOwner.ts`，2026-11-26）**：本地数据带归属账号 `lv_data_owner`（登出/会话过期都不清）。入队/推送/拉取统一过同步总闸 `isSyncAllowedFor(uid)`，持久化写入过围栏 `isWriteAllowed()`；登录账号 ≠ 归属时整体换仓（主数据、私密空间、推送队列、账号相关 localStorage 收进 IDB `lv_acct_stash:<uid>`）后整页重载，从不删数据。**新增随账号走的本地键必须登记进 `ACCOUNT_SCOPED_KEYS`**，否则换号会串号。待同步标记落盘于 `lv_sync_dirty_v1`（`stores/dirtyPersist.ts`）。

**账号注销（2026-12-27）**：注销先由 `account` 的 `purge_code` 往账号邮箱发验证码，`purge` 必须带回且换得的 uid 与令牌一致（真源 `_shared/gateway-auth.ts`），**不要放开只凭登录令牌注销**；**注销事务里不要同步改写每日备份**（31 份要 10 秒以上，数据接口断开后整个注销回滚），一律登记到 `private.backup_purge_queue`，由 `purge_backup_step` 分批清理；`purge_user_data` 把账号标识哈希登记进 `private.closed_accounts`（满 1 年删），此后该账号本人的新增一律被触发器 `aa_reject_closed_account` 以 `account_closed` 拒绝，防止其他设备整库重传；**新增用户可写的归属表必须挂这个触发器**（守卫 `cloudbase/tests/lifecycle.test.ts`）。下单 / 兑换 / AI / 分享等服务端入口经 `private.is_banned`、`fn_assert_not_banned` 一并拒绝（对外同「账号被限制」），**新增以 uid 参数写入的服务端函数也要先过其一**。封禁期内注销只留 `banned_until`。清完数据后 `account` 用本次验证码换来的本人授权（`verifyOwner().deleteAccount()`）当场删掉登录账号，不需要管理密钥；**封禁中的不自动删**（`closed_account_deletable`），没删成的由 `list_closed_alerts` 邮件提醒管理员手动删。图片只删本人目录（`list_user_image_paths`，不从笔记里提取地址），`_shared/delete-files.ts` 每批 50 个，没删完的由每日 maintenance 补删。前端 `useAccountDeletion.checkClosedAccount` 发现已注销即退出登录，先问再清空本机；`clearAllLocalData` 只清本账号的数据，本机现场属于别的账号时只删自己的分仓。

**登录用户回访（2026-12-30）**：`lib/activeDay.ts` 登录用户打开或切回本站时记一次「来过」，至少隔 10 分钟（`private.active_days`：账号 + 日期 + 最后一次的时间；时间只留最近一个、每次覆盖，**不要改成逐次留存**；保留 90 天、注销即删、有意不进备份），后台经 `admin_active` 看最后来访、近 30 天来过几天与注册 7 天后还回来的比例。**不要加记次数、设备或页面**，隐私政策 1.3 承诺了不记。

**信箱（2027-01-02，原「消息与反馈」）**：侧栏入口打开 `MessagesModal.vue`，一行一封，点开是一张信纸（`overlays.messages`：`true` 为列表，字符串为正在看的那封；返回键 / Esc 先回列表再关）；点开才标已读，只有一封未读时直接展开；单向只看。回信存 `private.feedback_threads`（登录提交反馈时由 `send-feedback` 验令牌后 `link_feedback` 登记，不进备份，注销连反馈原文一起删），登录用户可附最多 3 张截图（`private.feedback_images`，**不要改放图片桶**：那是公开链接；90 天清理、不进备份），两个后台经 `admin_reply_feedback` 写；前端 `stores/messages.ts` 只放内存，不落盘。版本更新写在 `src/config/updates.ts`（随站点发布，约两周到一个月一条，只写用户感觉得到的变化），大功能才填 `HIGHLIGHT_UPDATE` 亮圆点。**不要加聊天、营销推送或群发**。

**登录设备管理（2027-01-02）**：设置 → 账号列出登录过的设备，可单台或全部退出其他设备，默认勾选「同时清除那台设备上的书签」；`lib/deviceSessions.ts` 调平台 `/v1/user/authorized/devices`（**官方没有文档**，行为为线上实测：退出不存在的设备也回成功，要重读列表核对；「全部下线」会连本机一起退，只能逐台来；被退出后旧令牌最长还能用约 2 小时）。清除标记存 `private.device_wipes`（迁移 `20270102000006`～`000008`，匿名凭「账号 + 随机设备编号」可查时长，最长 1 年，不进备份），**必须先写标记再退出**。`lib/deviceGuard.ts` 在启动 / 登录 / 切回窗口 / 联网时核对本机：**不在列表里不能单独当作被退出**，没有标记时还要续期失败且 SDK 已清掉本机凭证（只在服务端明确回 `invalid_grant` 时发生，SDK 抛出的错误码不可靠）才退出登录，空列表、查不到、认不出的错误一律不动作。`lib/deviceLeave.ts` 清除前先判断有没有云端没有的内容（`hasUnsynced`，拿不准算有）：有就用 `lockAccountData` 收进该账号分仓、现场留空，重新登录搬回；没有才删。**新增只存在本机的内容要补进 `hasUnsynced`**，否则会被当成已同步删掉。数据库函数返回数字时别返回 0：前端 SDK 会变成空值。

**昵称 / 头像跨设备（2026-12-27）**：SDK 的 `getSession` 只读本机缓存，其他设备的修改靠 `auth.refreshProfile()`（启动 / 切回窗口 / 联网时，至少隔 1 分钟）取回；`lv_user_*_cloud` 记上次见到的云端值，云端变了才覆盖本机的，**不要改成直接以云端为准**（没存上云的头像会被冲掉）。

**同步按字段合并（2026-12-25）**：`_trackChange(id, 字段, 改动前的行)` 首次改某字段时记下旧值指纹（`lib/fieldBase.ts`，随待同步标记落盘、随队列走），合并时只有一端改过的字段各取其新，同一字段两端都改才报冲突；排序 / 图标 / 置顶静默以本机为准，组成员三方合并。推送前先拉涉及的表核对，拉取失败就不推。**新增修改数据的入口必须先 `_trackChange` 再改值**，只标脏不记字段会整行推送，盖掉他端修改。标签也是三方合并（两端各加的都留下）；冲突挂起的修改原地留在队列、不重新入队；「保留本地」只推与云端不同的字段；核对时遇到本机没见过的分类 / 父书签先完整拉取再合并。改同步逻辑后加跑随机场景：`LV_FUZZ_FROM=1 LV_FUZZ_N=150 npx vitest run src/__tests__/composables/syncFuzz.test.ts`（全量单测默认只跑 60 个种子）。

**主密码与私密空间（2026-12-26，细则见 AGENTS.md「E2E 加密」）**：改主密码时旧钥匙锁进校验数据 `keys`，旧密文仍可打开；密文上传前过 `canPushCipher()`；读这类数据用会抛错的 `idbRead`，**读失败不得当空处理**。开启加密前的云端历史由 `domain/historySeal.ts` 解锁后补加密；弱主密码只在设置新密码时拦（`lib/passwordStrength.ts`），解锁不查。**私密空间内容不得明文落盘或默认发给 AI**，新增落盘 / 外发先判断 `lib/privateSpace.ts`；自动锁定统一用 `lib/autoLock.ts`。

### Composables（`src/composables/`）

- `domain/` — 业务逻辑：useBookmark、useGroup、useBatch、useCloudSync、useAuth、useE2E、useVault、useBiometric、useSpaceMove 等（sync 子逻辑拆为 syncPush/syncPull/syncMergeCore/syncLocalMerge/syncMapping*/syncPending/syncRemotePort/syncShare 等）
- `interaction/` — 交互：useKeyboard、useDragDrop、useMobileDragReorder、useResize、useLongPress、listCardKeyboard 等
- `ui/` — UI 辅助：useUI、useInlineEdit、useSyncStatus、useCardOverflow 等
- 模块级：useApp*（初始化/事件/生命周期）、useGlobalEvents、useVirtualScroll、useInlineCard、useCombinedList

### 数据模型

**单一真相源**：`src/schemas.ts` 用 Zod 定义模型并做运行时校验，`src/types.ts` 全部经 `z.infer` 推导（**不要手写平行 interface，也不存在"两者手动保持同步"**）：
- **Bookmark**：id, title, url, icon, username, password（string | EncryptedPassword）, notes, categoryId, **parentId**（子书签嵌套）, order, useCount, attributes, isExpanded, createdAt, updatedAt, deletedAt, **pinnedAt**（置顶，可选）
- **SiblingGroup**：id, name, categoryId, icon, order, isExpanded, attributes, bookmarkIds[], **notes（TipTap HTML）**, updatedAt, useCount, isPublic, **pinnedAt**
- **Category**：id, name, icon, color, order；**CustomAttribute**：id, name, type: 'boolean'
- **EncryptedPassword**：`{ encrypted: true, data, iv, salt }` — AES-256-GCM

### 关键模块

- `src/crypto.ts` — PBKDF2（600K iterations）密钥派生 + AES-256-GCM；`encryptPassword` 生成 EncryptedPassword，`autoMigratePassword` 自动识别 3 种格式（对象/字符串/空）
- `src/lib/editor.ts` — TipTap 实例注册表，GroupEditor.vue 在 onMounted 注册；Group.notes 存 TipTap HTML
- **检索双引擎（2026-12-01）**：`search.ts` 是唯一入口——书签 < 3000（组按 ×4 折算）走 Fuse.js + pinyin-pro；达到阈值切到 `src/lib/searchCore/`（增量 bigram 倒排 + 校验 + 关键词/拼音/标签共现图谱混合打分 + 增量 BM25 RAG），由 `searchClient.ts` 在常驻 `search.worker.ts` 里运行，主线程只做指纹差量（`slim.ts`）与读响应式结果缓存（`resultTick`，同步 getter 靠它在回包后重算），无 Worker 时降级为同进程懒加载引擎。`searchCore/` 必须保持纯计算（不引 Vue/DOM/localStorage/utils.ts）；`slim.ts` 在首屏 data 分包，**不得引入 `searchCore/text.ts`**；首屏共享小模块由 `build/manualChunks.ts` 合入 `core-shared`；Worker 不进 PWA 预缓存。AI 对话 RAG 走 `localRAG.queryVaultContext()` 按规模路由。性能对比 `npm run bench:search`（`LV_BENCH_N` 调规模）
- **搜索范围与保存提示（2027-01-01）**：搜索默认搜全部书签（与下拉一致），范围由 `dataGetters.listScope()` 决定，停在某分类时列表上方的 `SearchScope.vue` 可切「只看该分类」（`ui.searchInCat`，清空搜索词即复位；搜索中点分类等于只看它）；空结果先指回被分类 / 标签挡住的本地结果，都没有才给 AI 找站。空搜索框列最近收藏 5 条，按 `createdAt`，不含示例。存书签的提示统一用 `lib/saveNotice.ts`（写明分类，未登录 / 断网说明只在本机），新增保存入口不要再写死「已保存」
- 其余 lib：ai-classify、diffVersions、theme、toast（委托 useToastStore，setup 外可用）、errorReporter（→ report-error 云函数）、stats、head（SEO 注入）、recoveryKeyPDF；工具函数：newId、clone、storageSafe、withLock、boundedCache、dataReady、collectSubIds、download、dragHint、historyMax、preview；数据访问统一 `lib/dbApi.ts`（`dbFrom`/`dbRpc` → CloudBase rdb）
- **AI 工作台**：`src/lib/ai/`（~45 模块：mimo 主链路、universalAgent（barrel，实现按领域在 `ai/agent/`）/tools、knowledge（barrel，数据表按消费方在 `ai/knowledge/`，新代码直连子模块）/localRAG、smartIntake、unifiedMedia 多模态媒体分流等；**批量补齐备注和标签**（`/enrich` 或「补齐备注和标签」）＝ `lib/ai/batchEnrich.ts`（每批 50 条、一次提问最多 6 批共用一个 turnId 只扣一次，只发标题与域名；「整理未分类」`inboxLlmClassify.ts` 同样自动分批、共用 turnId 只扣一次，新增会发多次请求的 AI 功能都要带同一个 turnId，系统提示词登记在 `src/contracts/aiHelperPrompts/`（ai-chat 逐字核对，对不上就按新提问扣次；改了要先部署 ai-chat 再发站点））+ `enrichApply.ts`（预览 / 写入 / 撤销），两者用到才加载；应用后的下一步提示（整理完接补齐、补齐完给本地搜索例子）＝ `diffFollowUp.ts`，方案 / 应用 / 撤销按匿名总次数进 `funnel_daily`（`trackFunnel`））+ `components/chat/`（AiWorkspace 外壳 + ChatCapsuleInput / ChatHistoryDrawer / ChatStream（逐轮子块在 `chat/stream/`）/ ChatInputDock 等）+ `useAiChat*`（提交分支在 `domain/aiChatSubmit/`）；云端 `ai-chat`（SSE，按 uid 限流/额度，线上 `BILLING_MODE=enforce`）与 `ai-api`（AI 候选与元数据提取）
- **计费会员**：`pay`/`redeem`/`account` 云函数 + `PurchaseModal.vue`（外壳；子视图在 `modals/purchase/`，卡片价格/立省推导为纯函数 `lib/purchasePlans.ts`）+ `usePayment`/`usePurchasePlans`/`useRedeem`/`useEntitlement`/`useTransactions`；价格与权益唯一来源 = `plans` 表（`price_cents` + `features`，PRO 月付 ¥15 / 季付 ¥36 / 年付 ¥108），前端不硬编码；微信 Native + 支付宝电脑/手机网站支付自适应收银台；**AI 为 PRO 专属**，免费为终身试用 `ai.trial.total`=10（2026-12-24 前注册的账号保底 30）（`consume_ai_access`，ai-chat 与 ai-api 共用）；**个性化**（原「AI 学习我的习惯」）＝`src/lib/ai/habitProfile.ts`（端侧采集用户对 AI 结果的修正 + 自写内容，按入口切片注入预填 / 发现好站 / 对话，开关 UI 状态 `aiStyleAdapt`，新增注入点必须同步发送摘要；「自定义偏好」（原「你告诉 AI 的」）＝个人记忆 `aiProfile.ts`，作为 `userRules` 发给所有 AI 入口、不受学习开关控制）；额度执行现状见 `docs/QUOTA_ENFORCEMENT.md`（AI token/请求、视频、死链、历史保留期已强制——云端历史 free 7 天 / PRO 365 天；storage.bytes 与 sync.devices 已撤下）
- **i18n**：`src/i18n/index.ts`（`t`/`tN`/`detect`）+ `src/locales/{zh,en}.ts` + `src/locales/parts/*`；宣传页 `/about`（`about.html` + `public/landing.js`）自带词典（不引用 src），改文案两边同步；画面是真实应用截图（`scripts/capture-landing.mjs` 重拍），标题宋体子集改文案后重跑 `scripts/subset-landing-font.py`，价格区不写数字；**生产构建按需拆中文文案（2026-12-22，`build/plugins/localeSplit.ts`）**：设置 / AI / 收银台等命名空间不进首屏，插件按源码字面量给用到的模块自动注入对应分包，开发与单测仍整包；因此**命名空间不能用变量拼**（守卫 `infra/locale-split.test.ts`），首屏代码要用这些命名空间的键须登记进 `CORE_KEYS`

### 配置与视图

- `src/config/`：`constants.ts`（存储键名、toast/undo 常量）、`icons.ts`（SVG 图标映射，`getCategoryIcon`）、`welcome-data.ts`（默认示例数据）、`aiProviders.ts`（供应商目录 + `LEGAL_DOC_LINKS`）、`site.ts`（ICP/MPS 备案号）、`urls.ts`（域名常量）、`videoPlatforms.json`（视频平台真源）
- **首页 = 应用（2026-11-25）**：`/` 与 `/app` 都是 `app.html`（构建后 `rootAppCopyPlugin` 复制为 `dist/index.html` 并去掉 noindex），宣传页在 `/about`，`landing.js` 不再跳转；首页备案号静态写在 `app.html` 的 `#app` 内 + 书签列表末尾居中的 `SiteBeian.vue`。详见 AGENTS.md「双入口 MPA」
- `src/views/` 仅存分享页纯函数模块；**`ShareView.vue` 已于 2026-08-31 删除**，分享页是主应用内只读态（`stores/share.ts` + CloudBase `share-ssr` 渲染 `/s/*`）

### 构建 / 扩展 / 样式

- 别名 `@/*` → `src/*`；`vite.config.ts` 只做装配，实现拆在 `build/`（`plugins/` 各插件、`pwa.ts` workbox、`manualChunks.ts` 分包、PurgeCSS safelist `/^card-/`、`/^modal-/`、`/^ctx-/` 等前缀在 `plugins/purgeCss.ts`）；**包体硬预算** `build/bundle-budget.json`（gzip，首屏 JS/CSS/请求数 + 单 chunk + 总量），CI 设 `ULINK_BUILD_STRICT=1` 超预算或 PurgeCSS 疑似误杀即构建失败；预算留有日常余量，每次增量看 CI「Bundle size change」；⚠️ 生产 CSS 目前实际未被 PurgeCSS 净化（所有产物都混有 scoped 规则被整份跳过，详见 AGENTS.md「构建配置」）；**生产部署 = CloudBase 静态托管**（CI `tcb hosting deploy ./dist --entry …`，入口最后上传），GitHub Pages / spa404Plugin 均已停用，Cloudflare Pages 已全面退役（原 `/api/*` 迁入 `ai-api` 云函数，不要用 `pages:deploy`）
- **首屏（2026-12-22）**：`app.html` 内联静态骨架 + 主题引导脚本（CSP 按哈希放行，`build/plugins/bootShell.ts`），主样式表后移、字体由 `lib/webFonts.ts` 延后挂载，书签读完后 `lib/bootShell.ts` 撤骨架；改导航 / 顶栏 / 卡片尺寸或主题色须同步骨架。`schemas.ts` 用 `zod/mini`（勿改回 `zod`）；导入导出、移动到私密空间、书签智能预填（`lib/ai/bookmarkAssist.ts`）、语义检索均为用到才加载，**首屏模块不要静态引用它们** **云开发 SDK 也是懒加载**：只允许 `lib/cloudbaseSdk.ts` 引用 `@cloudbase/*`、只由 `lib/cloudbase.ts` 动态加载；`dbFrom`/`dbRpc` 仍可同步调用（await 时才加载），取 Auth 先 `await ensureCbReady()` 再 `getCbAuth()`，Storage 用 `await getCbStorage()`；加载失败返回 `CB_SDK_LOAD_FAILED`（登录态未知，不等于未登录），由 `registerAuthRecoverListeners` 定时重试，不触发整页刷新。点了才打开的弹窗用 `lib/offlineChunk.ts` 的 `lazyModal(加载, 收起)` 声明（离线缓存没装好就断网时给提示，联网后不刷新即可打开），不要直接 `defineAsyncComponent`；E2E 断网前先 `waitOfflineReady(page)`。
- `cli/` — **已归档（2026-10-31 移除）**：无分发渠道且仍指向 Supabase，代码留存 git 历史 `6cf8783`，见 `docs/ARCHIVED_CLI.md`
- `extension/` — Manifest V3 扩展（v2.0.0）：**侧边栏 = 主站 iframe 壳**（`sidepanel.js` 嵌入 `/app?mode=panel`，`panel-bridge.js` 协议与主站 `src/lib/extPanel.ts` 同构），扩展不再直连数据库；Ctrl+Shift+S / 右键在侧边栏内原地保存（复用主站新增书签弹窗含 AI 预填），侧边栏打不开时退回 `ext_save` 新标签保存；必需权限 sidePanel/activeTab/contextMenus/scripting/storage + host `ulink.ren`；「读取所有网站」与 `bookmarks` 只能是可选权限（2.1 保存密码 / 2.1.1 书签导入 + 划词保存，申请须在外壳收到消息时同步调用）。主站侧 `lib/crossInstance.ts` 多实例落盘广播防互相覆盖；线上 `/app` 为静态托管直连、安全头由网关域名层注入，网关已加 `Content-Security-Policy: frame-ancestors 'self' chrome-extension://<Edge 商店 ID>`，**动作必须是「仅不存在时添加」**（选「覆盖」会抹掉 share-ssr 分享页自带的严格 CSP；只改 edge-headers 不生效）。详见 AGENTS.md「浏览器扩展」
- `src/styles/` — tokens/reset/layout/cards/group/editor/modals/overlays/header/nav/filter/batch/drag/settings/toast/responsive/utility.css，由 main.css 统一导入

### 窄屏布局 ≠ 触屏操作（2026-12-09）

`ui.isMobile`（≤768px）只管**布局**（单列、精简顶栏、底部抽屉）；**交互方式**（右键菜单 vs 长按、卡片能否直接拖拽、⋮ 菜单按钮 vs 展开按钮、列表键盘导航、自动聚焦输入框）一律看 `ui.touchUi` / `isTouchInteraction()`＝窄屏且主要输入设备不是鼠标。扩展侧边栏、拉窄的电脑窗口是「窄屏 + 鼠标」，走电脑交互；手机与宽屏行为不变。新增交互分支不要再直接用 `isMobile`。

### 移动端拖拽（`useMobileDragReorder.ts`）

纯原生 pointer events（无第三方库）：原元素 `position: fixed` 跟手、仅 Y 轴移动；所有 DOM 操作统一在 `requestAnimationFrame` 循环执行（避免竞争条件）；仅 batchMode 时经 `.batch-drag-handle` 触发；靠近容器边缘 60px 内自动滚动，速度与距离成正比。

## 安全与运维

- CSP / 安全头：规则定义在 `build/plugins/securityHeaders.ts`（script-src `'self'`、无 unsafe-inline；connect-src **2026-12-01 起收窄为白名单**（唯一真源 `src/config/cspSources.ts`：同源 + `*.ulink.ren` + CloudBase SDK 网关 / 认证 / 存储直传主机），死链检测已全量走服务端（check-link 带签名调海外探针），浏览器不再直连任意 URL——**新增浏览器直连第三方必须先改白名单**，漏掉的主机由页面内 `securitypolicyviolation` 遥测（`src/lib/cspTelemetry.ts`）上报到 error_logs（component=csp）；见 `docs/CSP_ANTIABUSE_DESIGN.md`）。生产形态（2026-11-12 起）：`/`、`/app`、`/legal/*` 均为静态托管直连，XCTO / XFO / HSTS / Referrer 由**网关「自定义域名 → Headers 设置」统一注入**，CSP 只在构建期注入的页面 `<meta>`（`securityMetaPlugin`）；`edge-headers` 云函数仍保留但已不在入口路径上；分享页由 `share-ssr` 下发 XCTO/XFO。`npm run check:prod` 探测 `/app`、`/legal` 与分享页 `/s/*`（校验 share-ssr 严格 CSP 特征指令 + XFO/XCTO/noindex，防网关覆盖），缺失退出码 4
- 服务器抓用户给的网址：DNS 校验后只连校验过的 IP（`cloudbase/_shared/pinned-request.ts`），不要再 `fetch(域名)`
- 云函数 check-link（生产 `cloudbase/functions/check-link/`）：私有 IP 黑名单防 SSRF；CORS/超时/限流由云函数环境变量控制
- 错误追踪：errorHandler → `src/lib/errorReporter.ts` → `report-error` 云函数 → CloudBase `error_logs`（5s 节流）
- 公开分享：匿名读取走受控的 SECURITY DEFINER RPC，组链接以分享 key 解析；分享页由 `share-ssr` 云函数渲染（渲染核拆为 `functions/_lib/share-render.ts` + `-styles.ts` + `-client.ts`）。**访问统计**（2026-11-25）：`private.share_stats_daily` 按「分享×天×事件×来源」聚合计数、不存 IP/UA（迁移 `20261125000001_share_stats.sql`）；事件 view/gate/preview 由 share-ssr 计，cta/start 经 `/s/<gid>/go`、`/s/c/<sid>/go` 白名单 302 计，fork 由 `stores/share.ts` 调 `record_share_fork`；分享者查询用 `get_my_share_stats`。**组分享链接段 ≠ 组 id**（2026-12-08，迁移 `20261208000005`～`000008`）：`/s/<key>` 经永久登记表 `group_share_keys` 解析到（账号, 组），多数 key = gid，撞号时带随机后缀；前端拼链接一律用 `syncShare.groupShareUrl()` / `resolveGroupShareKey()`，**不要再手拼 `${SHARE_BASE}/${gid}`**
- CI/CD：`ci.yml`（lint+typecheck+test+e2e+audit 门禁，测试全绿才部署 CloudBase 静态托管）+ `cert-check.yml`（证书周检）+ Dependabot（npm 周检）
