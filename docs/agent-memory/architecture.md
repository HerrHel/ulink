# 数据架构、分享与云端边界

核对至 2026-12-12 的本机记录。日期省略年份。证据读法见[总索引](README.md)。

## 早期沿革（仅 Git 与代码）

| 时间 | 已落地的取舍 | 维护时如何判断 |
|---|---|---|
| 05-28 至 06-28 | 仓库起点 e67fe90e。06-23 的 42cb8f98 已采用队列推送和实时拉取。06-28 的 f9c98ccd、c5ec2a88、50560f8a 转向 Pinia，43564ade、6f5f1c55 统一运行时校验与类型。 | 新能力接对应 Store，app.ts 仍是门面。别重建依赖组件挂载顺序的 bridge。模型从 src/schemas.ts 推导，导入和运行时共用约束。 |
| 07-01 | 771bf1c2 选 IndexedDB 为权威存储，用单调版本避免只比时间戳。 | src/stores/persist.ts、storage.ts 负责加载与落盘。localStorage 缓存可能滞后。离线修改还要看 dirtyPersist.ts 的补推标记。 |
| 08-22 至 09-06 | 62fdc896 改名和双语。分享转入应用只读态，09-01 修复影子数据刷新。 | src/stores/shareShadow.ts 将公开数据隔离于本机数组之外，只有用户选择保存才进入自己的库。渲染和保存要分别测。 |
| 10-22 至 11-30 | daf9fb3e 切 CloudBase，10-28 域名切静态托管。11-09 旧前端 API 迁走，11-30 b36bb9db、b8b43d13、b3339770 分批清理 Supabase。 | 认证经 authDriver，数据访问经 dbApi。旧实现只查归档 tag。03117aae:4155 的工具输出显示 89 个线上 JS 分包中五类旧特征均为零，不能推断旧云项目已销毁。 |

## 换号、离线与加密

**用户约束**　11-25，`74e7af6e:3,123,133,171,232`。登出后仍要支持离线，不能把掉线当作清库，也不能把原账号数据当作游客数据送进下一账号。助手最初的一次性跳过补推方案经追问被推翻。

**落地**　11-26，3b5025df。换号前认定本机归属，按账号分仓，换仓有恢复日志。同步前检查 isSyncAllowedFor，落盘前检查 isWriteAllowed，ensureOwnerFor 负责切换。新账号相关键登记在 `src/lib/dataOwner.ts`。来源不明的数据交给 useAccountStash 询问。测试要含会话突然终止、B 登录并刷新、切回 A 补推和双标签重载。历史工具回执 `74e7af6e:1308,1479` 有 16 次通过与线上提交一致的记录。12-10 的 3666f0dd 再修复测试未等待另一标签重载的问题。

**改密与数据恢复**　11-29 的 `20d0d447:791` 记录改密重写期间可能覆盖并发修改，采用同步锁、快照重查和锁内避免重复取锁。12-06 的 a1d8d823 再处理改密中断、断网死信、存量明文和分页遗漏。见[压测报告](../SYNC_E2E_SCALE_AUDIT.md)，一万书签加一千组，内存数据库与模拟网络所得耗时不代表手机实测。回归重点是中断恢复后能读、能再推、不会误删。

**私密空间**　12-09 用户希望探索加密上云（`716005e2:144,168`）。[设计稿](../VAULT_CLOUD_SYNC_DESIGN.md) 开头保留了实施前状态。52456900 补齐校验字段，c1ea9787 已用 vaultCrypto、vaultKeyRing 和持久化层做本机静态加密，275d7bcd 补浏览器存储断言。历史助手称旧数据解锁时升级，恢复密钥补绑依赖密码解锁，未走线上真人账号（`716005e2:1961,2062`）。**加密上云仍未确认实现**。不要把主页部分凭证加密、私密空间本地加密与整库云端加密混称。

## 分享的目标是顺手保存

- **用户**　11-25～26，`4053dad4:540,1432,2175,2501,2531`。分享承担引流。用户反感两次跳转和重复确认，希望访客也能直接保存。
- **落地**　79d595ec 记录聚合访问与转化，6c3b4e0c 支持访客本地保存。f70dd32e 修复密码分享和重复空壳。用户再报重复书签（`4053dad4:3165`），原会话中断。续聊 `c0ff0141:1693` 仅报告本地修好，`18e2fa5b:1669,1676` 才有 8ddb3d9d 部署证据。规范化网址后只补缺失项，不反向批量清理旧重复。
- **现行边界**　12-08 的 8609a534 引入永久链接键，避免不同账号的相同种子组 ID 冲突。链接经 syncShare.groupShareUrl 解析，公开读走受控 RPC，不能依赖旧文档末尾的匿名直查描述。网页预览由 share-ssr 提供，渲染真源在 functions/_lib，改完重建派生文件。参考[数据库审计](../DB_AUDIT_20261201.md)和[分享手册](../SHARE_PASSWORD.md)。

## 开放接口与访问范围

用户 12-09 要求探索知识库接口（`716005e2:3`）。b37936e3 是方案，b21c9cfd 实现云端只读，a060730d 合并。主线 `docs/OPEN_API.md` 标注 12-09 上线，12-10 UTC 的 `716005e2:3207` 记录部署、冒烟和权益开通。两者日期口径不同。以提交与回执为据，勿沿用[初稿](../MCP_OPEN_API_DESIGN.md)的“未实现”。

主线 kb-api 提供普通书签、笔记、分类读取，排除账号密码与私密空间。PRO 配置当时每天 2000 次、最多 5 个有效访问凭据，以 plans 当前配置为准。助手未用真实 PRO 客户端完成端到端成功读取。没有证据表明写接口或本地解锁桥已上线。

## 长期登录态与 SDK 会话保护（2026-12-15）

**用户决定**　2026-12-15 用户反馈在浏览器中隔段时间被迫重新登录，确认执行「方案 1」（CloudBase 多端设备上限放宽 + 前端/SDK 并发刷新、主动续期与断网恢复加固）。

**云端实测调整**　2026-12-15 对环境 `ulink-d1g5srvjo54b1886a` 通过 `TCB.DescribeClient` 查得原配置 `MaxDevice: 1`、`AccessTokenExpiresIn: 7200`、`RefreshTokenExpiresIn: 2592000`（30 天，平台上限；实测 `ModifyClient` 传 `MaxDevice: -1` 被服务端忽略仍为 `1`）。随后执行 `TCB.ModifyClient` 将 `MaxDevice` 改为 `50` 并经 `DescribeClient` 复核生效（`UpdatedAt: 2026-12-15T20:23:22+08:00`）。

**前端与 SDK 根因及落地（本机工作区，待发布至 `ulink.ren`）**：
- `@cloudbase/js-sdk` `3.10.3` 原生缺陷：`OAuth2Client._acquireLock` 仅为单标签内存锁、多标签并发刷新会用同一一次性 `refresh_token` 互相顶掉并由慢侧 `setCredentials(null)` 清空本地存储；`OAuth2Client.request` 遇 `unauthenticated` 未先刷新即清凭证；`app.rdb()` 因传 `shouldThrowOnError: false`，HTTP 401 不走 SDK 内置重放。
- `src/lib/cbAuthGuard.ts` + `src/lib/cloudbase.ts`：`cloudbase.init` 显式传 `persistence: 'local'` 并安装幂等 `installCbAuthGuard`，以 `withLock('ulink-cb-auth-refresh')`（Web Locks）串行跨标签刷新并在锁内重读存储复用已轮换令牌、拦截非显式登出期间的误清 `setCredentials(null)`、为 `oauth2client.request` 与 `app.request.fetch` 提供 401/`unauthenticated` 静默刷新或同步新令牌重试。`cbAuthGuard.ts`（含 `withLock`）未在打包产物增加新的首屏 chunk。
- `src/lib/authDriver.ts` + `src/stores/auth.ts` + `src/composables/useAppLifecycle.ts`：驱动层 `refreshSession()` 同标签单飞、`getApiToken()` 对 `<=15s` 将过期会话提前刷新；`auth.ts` 在 `expires_at` 前 5 分钟设主动续期定时器、`recoverSession` 节流分支先复查 `driver.getSession()`、`ensureFreshSession()` 对接主动续期与断网恢复（纯游客不发请求，刷新遇到瞬时网络错误不清登录态）；`useAppLifecycle` 通过 `registerAuthRecoverListeners` 监听 `online`/`visibilitychange` 补救启动断网漏掉的会话引导与实时同步订阅。
- **验证范围（2026-12-15 本机与干净隔离工作树）**：认证/同步/生命周期 65 个单测文件 874 用例全绿（含新增 `cbAuthGuard.test.ts`、`authDriver.guard.test.ts`、`authProactiveRecovery.test.ts`、`useAppLifecycleAuthRecovery.test.ts`）；数据库契约 `npm run test:db` 10 文件 288 用例通过（1 预期失败）；`npm run lint`、`npm run lint:scripts`、`npm run typecheck`、派生资产防漂移与 `check-bundle-legacy` 均通过；干净隔离工作树下 `ULINK_BUILD_STRICT=1 npm run build` 通过（首屏 `app` JS `477.5KB` / `31` 请求，预算 `31`），`LV_E2E_PROD=1` 下 41 项全套生产产物 E2E 全部通过。待 CI 门禁发布至 `ulink.ren` 后做线上长期留存复核。

## 架构审计基线（2026-12-22）

[分阶段审计](../ARCHITECTURE_AUDIT_20261222.md) 基于 main 4a182d38 含已有未提交改动。严格生产构建首屏 JS 256.0 KiB、总 JS 1084.7 / 1088 KiB，定向测试 119 通过，数据库 352 通过及 F-15 一项预期失败。万条搜索、同步模拟已跑，11,000 条首次写入 3,800 次端口调用，分页漏返样例仍可复现。换号前 flush 失败继续换仓为静态风险，未复现用户数据丢失。方案待评审，未改业务、未发布，模拟耗时不代表生产。

同日按用户要求在本地实施阶段 0–2，见[实施和验证](../ARCHITECTURE_PHASES_0_2_20261222.md)。增加桌面基线、写盘失败阻断换号、主页快照与待同步标记同写、会话准备共用和批量追加。单测 6,980 通过、32 跳过，数据库 352 通过及 F-15 一项预期失败，生产构建浏览器回归 62 通过，含并行启动改动的较新构建另测 12 项通过。万条库保存中位数 657 ms，仍需关注。隔离模拟数据，未发布。

2026-12-22 [阶段 3](../ARCHITECTURE_PHASE_3_20261222.md) 在 main 4cc6f0ab 工作区本地验证。万条库同机交替五轮保存中位数 397 → 264 ms，11,000 条模拟写入端口调用 3,800 → 2,205。分页交界重读、漂移重试一次，拉取写盘失败不推进水位，保留 5 行上限与 8 批并发。全量 6,988 通过、32 跳过，追加定向 37 通过，PGlite 352 通过及 F-15 预期失败，万级压测 6 通过，浏览器 25 通过，最终换号保护构建重测 8 通过。未发布，真实多端与网关待验。

2026-12-23 [阶段 4](../ARCHITECTURE_PHASE_4_20261223.md)与[阶段 5](../ARCHITECTURE_PHASE_5_20261223.md)在 main 4cc6f0ab 工作区完成，未提交、未发布。阶段 5 增加发布清单（`npm run release:manifest`）、跨端契约回放和恢复演练，并修复备份含公开分享组时恢复必失败。
