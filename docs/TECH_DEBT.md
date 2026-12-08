# 与链（ulink）技术债清单

> 扫描于 2026-08-17，基于 `src/` 源码静态分析；**2026-12-06 全量复核收口**。
> **2026-10-31 追加**：新增 §零（文档核对 + 线上状态发现），并修正正文中已失效的数字/结论；历史表格保留「当时快照」语义，引用前先看行内注记。
> 重要澄清：此前统计的「106 处 TODO」为**误报**——正则把恢复密钥占位符 `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX` 里的 `XXX` 当成了 HACK 标记，加上测试文件里的同类占位符。源码内**没有任何真实的 TODO/FIXME/HACK 注释**。

## 零点二、2026-12-06 全量复核与近期清零记录

> 2026-11-29 ～ 2026-12-06 期间多轮专项治理已陆续落地，原技术债台账已大幅滞后，本节记录已核实完成项（均已在仓库/CI 门禁验证）：

| # | 项 | 完成日期 | 验证与落脚点 |
|---|---|---|---|
| 18 | **Supabase 兼容层与归档彻底退役（P0–P5）** | 2026-11-30 | `b8b43d13`、`b3339770`；前端运行时零残余、`@supabase/supabase-js` 移除、`supabase/` 删除（tag `supabase-archive-final`，见 `docs/ARCHIVED_SUPABASE.md`）；CI 包体指纹归零守卫（`check-bundle-legacy.mjs`） |
| 19 | **AI 上下文瘦身与 Golden 评测** | 2026-11-29 | `fbbed91d` / `b36bb9db`；见 `docs/AI_TOKEN_AUDIT.md`（输入 token -35%～-41%，`test:ai-eval` 31 条覆盖，一次提问计次 `turn-billing` 上线） |
| 20 | **`vite.config.ts` 模块化拆分 + 包体硬预算** | 2026-12-01 | `b78e8480`（PR #117）；拆至 `build/`（`plugins/`、`bundleBudget.ts`、`cssAudit.ts`、`manualChunks.ts`、`pwa.ts`），CI `ULINK_BUILD_STRICT=1` 守卫 |
| 21 | **CSP `connect-src` 收窄 × 无可信 IP 防刷（P0–P5）** | 2026-12-01 | `62d4d74a`（PR #118）；死链判定服务端化 + 海外探针 HMAC 签名直连 + `connect-src` 白名单（`src/config/cspSources.ts`）+ 页内违规遥测（`cspTelemetry.ts`）+ `clientIp` 收口与全局日预算，见 `docs/CSP_ANTIABUSE_DESIGN.md` |
| 22 | **PG 数据库 92 迁移总账审计** | 2026-12-01 | `baf876dc`、`753e06ed`；PGlite 回放全量迁移，修复 F-01～F-12，**219 项契约/RLS 断言**（`npm run test:db`）进 CI，见 `docs/DB_AUDIT_20261201.md` |
| 23 | **万级书签端侧检索 Worker 化** | 2026-12-01 | `b5c99996`；`src/lib/searchCore/` 增量倒排 + 标签共现图谱 + 增量 BM25 RAG，常驻 `search.worker.ts` |
| 24 | **`PurchaseModal` 与 AI 工作台巨型模块拆分** | 2026-12-01 | `a240ddf7`（`PurchaseModal` 2108→570 行 + `purchase/` 子视图）、`cff6a1d7`（`ChatStream` 2028→679 行、`AiWorkspace` 1807→799 行、`universalAgent` 与 `knowledge` 拆子模块） |
| 25 | **云函数派生文件 LF/CRLF 漂移修复** | 2026-12-01 | `9ba58dfc`；`.gitattributes` 统一云函数 `.js` `eol=lf`，消除 Windows `autocrlf` 误报 |

## 依赖：dev 工具链已知漏洞（2026-11-09，2026-11-09 晚更新）

生产依赖经 `npm audit --omit=dev --audit-level=moderate` 为 **0 漏洞**。dev 侧分三类：

**已修（overrides 定向 patch）**
- `brace-expansion`：`overrides` 固定 `^2 → 2.1.7`、`^5 → 5.0.12`，消掉 4 个 DoS advisory（GHSA-mh99-v99m-4gvg / rgw5-rvv9-x895 / q2hr-2g5m-vwhr / qhr7-859c-m2p7 / 6j4f-fj2g-mc7p）。不动 minimatch/glob 主版本，`npm ci` 后全量 5725 用例与 `ext:pack` 均正常。

**暂缓（升级成本 > 收益）**

| 包 | 级别 | 来源链 | 为什么不修 |
|---|---|---|---|
| `vite` 8.1.5 | high | 直接 devDependency | advisory 是**非 Windows 本地 dev server** 的路径匹配问题；生产是静态产物 + CloudBase，不暴露 dev server。当前 8.1.5 → 最新 8.3.7 跨两个 minor，需重新验证 PWA/purgecss 产物，收益不足 |
| `@cloudbase/manager-node` 5.9.2 及其链（`request` / `decompress` / `form-data` / `fast-xml-parser` / `decode-uri-component` / `query-string` / `@cloudbase/cloud-api` / `@cloudbase/toolbox`） | 4 critical + 5 high | 部署 CLI（devDependency） | 唯一修复是**降级**到 4.10.6，会破坏现有 `deploy-cloudbase-fn.mjs`（当前按 5.x 的 `fn deploy --httpFn --path` / `config update` 交互写）。且只影响本地运维处理不受信输入，不在生产路径 |
| `undici` / `fast-uri` | high | vite / ajv 传递 | `npm audit fix` 本仓会崩（历史已知），待定向 overrides 并回归 |

门禁口径：CI 对**生产依赖**阻塞（moderate+），对 **dev 工具链**只输出 warning（见 `.github/workflows/ci.yml` 的「Dependency Audit (dev toolchain, advisory)」）。若日后 dev 依赖进入生产 bundle（例如把 CLI 逻辑搬进前端），必须同步升级并恢复阻塞。

## 零、2026-10-31 新增（文档核对 + 线上状态，按优先级）

| # | 级别 | 问题 | 处理结果（2026-10-31） |
|---|---|---|---|
| 1 | **P0** | **生产安全响应头**：`ulink.ren` 无 CSP / XCTO / Referrer / Permissions-Policy（CloudBase 静态托管不支持自定义响应头） | ✅ **已补齐（入口页）**：新增云函数 `edge-headers` 反代 `/app` 与 `/legal/*`，下发 CSP（含 `frame-ancestors 'self'`）、XCTO、XFO、Referrer、HSTS；分享页 `/s/*` 由 `share-ssr` 下发 XCTO/XFO；首页 `/` 由 `securityMetaPlugin` 注入 meta CSP/Referrer。**决策（2026-10-31）**：`/`（营销页）无登录/付费/删除等敏感操作，**接受现状**、不为此把全部静态资源反代进函数；如未来上境内 CDN/EdgeOne，再统一加响应头。`check:prod` 已覆盖 `/app`、`/legal` 探测。**2026-11-09 复核**：网关 `ulink.ren` 域 `/` → `STATIC_STORE` 是所有路径的兜底路由，改成 WEB_SCF 会把 `/assets/*` 一并代理进云函数导致整站静态资源失效；`edge-headers` 的 `isAllowed()` 已放行 `/`、`/index.html` 等 HTML 入口但**故意不改路由**，维持「接受现状」的决策，待上境内 CDN/EdgeOne 再统一加响应头（路由快照见 `.workbuddy/routes-backup.json`） |
| 2 | **P0** | **`pay` 云函数 `Update failed`** | ✅ **已修复**：2026-10-31 `node scripts/deploy-cloudbase-fn.mjs pay` 重新部署，`fn detail` 状态 `Active`、ModTime `21:31`；路由 `/pay` 仍为 WEB_SCF |
| 3 | **P1** | **视频深度额度迁移未应用**（`plans.features.video.deep.daily` 为 null） | ✅ **已修复**：2026-10-31 应用 `20261030000001_video_deep_quota.sql`；现 free=0、PRO 各档=2（`test_1fen` 为测试档，未改）。`20261031000001`（退额度）此前已应用 |
| 4 | **P1** | **文档状态与现网相反** | ✅ 2026-10-31 已批量修正：根文档 + 计费/支付/AI/品牌/视频/分享/备案/supabase README 等 20+ 篇；同步给 `pay` 文档补 transactions 说明 |
| 5 | **P1** | **法律文本与产品能力/实现不一致** | ✅ **已修订并上线**：隐私政策（支付已接入、AI 服务商入口恢复、补 Cloudflare 边缘/扩展读取/自动读页/公开图片桶披露）；协议（服务内容补视频解析、统一 AI 表述、配额按实际）；退款政策（删除不存在的"自动续费"、补季付、**退款后自动降级已实现**）；PENDING 同步。**修订对照见 `docs/legal/CHANGELOG-2026-10-31.md`，待你/律师复核（已确认保持现状）** |
| 6 | **P1** | **订阅过期后 AI 额度不回落** | ✅ **已修复**：新增并应用 `20261031000002_ai_quota_expiry.sql`，`ai_quota_check` 在 `expired` / `refunded` 时改用 `plans.free` 的 `ai.tokens.monthly`（已查 `pg_get_functiondef` 确认分支存在） |
| 7 | **P1** | **plans 中写入了未强制执行的额度** | ✅ **已修复（2026-10-31）**：补 `ai.requests.daily`（mimo-chat）与 `linkcheck.daily`（check-link 可选鉴权+手动检查）；`history.days` 落地为 cleanup 按 plan 保留期；`sync.devices` 从 plans 撤下；`storage.bytes` 购买页标注"展示值，暂未限额"。详见 `docs/QUOTA_ENFORCEMENT.md` |
| 8 | **P2** | **`pay` 的 `transactions`/`orders` action 永远 400** | ✅ **已修复**：白名单改为 `Set(create,status,plans,transactions,orders)`；重部署后实测 `POST /pay {action:'transactions'}` 返回 `401 unauthorized`（不再 400 unknown_action） |
| 9 | **P2** | **CLI 仍以 Supabase 为目标** | ✅ **已归档（2026-10-31）**：`cli/` 从活跃代码树移除（无分发渠道、仍指向 Supabase），代码留存 git `6cf8783`，见 `docs/ARCHIVED_CLI.md` |
| 10 | **P2** | **AI 服务商名单入口与联系方式缺失** | ✅ **已修复**：`aiProviders.ts` 增加 `contact` 字段；设置 → 关于 → AI 服务商 已恢复（`SettingsPanel.vue`，含服务商/产品/官网/联系方式/更新时间）；隐私政策与协议同步改为"产品内可查阅 + 邮箱兜底" |
| 11 | **P3** | **文档缺索引与状态机制** | ✅ **已建**：新增 `docs/README.md`（文档索引/最后核实/状态），并保留本文件作为技术债唯一账本 |
| 12 | **P2** | **渠道退款 API 与对账** | ✅ **决策：不做（2026-10-31）**：真实退款调用需要商户退款权限、证书与真实订单联调；当前人工在商户后台退款 → 调 `mark_order_refunded` 自动降级可闭环。保留人工流程，不实现自动退款；对账继续用商户后台导出 |

## 零点一、2026-11-10 追加（深度重构与安全加固，已解决）

| # | 级别 | 问题 | 处理结果（2026-11-10 复核） |
|---|---|---|---|
| 13 | **P0** | **Cloudflare 依赖退役与端点迁入** | ✅ **已彻底完成**：`ulink.pages.dev` 停止承载业务，原 CF Functions `/api/ai-candidates` 与 `/api/extract-metadata` 迁移至国内 CloudBase 云函数 `ai-api`（路由 `/ai-api?action=...`）；`CF_FN_BASE` 默认置空，彻底消除跨洋无效请求 |
| 14 | **P0** | **视频微服务常驻成本与版权隐患** | ✅ **已重构上线**：删除 `ulink-video-worker` 常驻容器（节省约 365 元/月，防固定出口 IP 计费），彻底废除第三方平台在线视频绕过下载；升级为用户端直传媒体 → 前端 `unifiedMedia` 压缩与音频物化 → 直连境内大模型 MiMo-V2.6-Flash 原生多模态 |
| 15 | **P1** | **共享数据库缺失备份能力** | ✅ **已闭环自建**：CloudBase 共享集群不提供备份，自建 `db_backup` 表 + `fn_create_db_backup`，`maintenance` 云函数每日 03:00 自动快照（保留 30 天）；部署脚本幂等维护 `daily-maintenance` 触发器；配套恢复脚本 `scripts/restore-db-backup.mjs`。**恢复路径可执行且已演练**（2026-11-14）：分片暂存（≤8KB/批，单条语句可跨片）+ 单条 DO 块单事务逐条 `EXECUTE`，绕过 ExecutePGSql 10KB 限制同时保持全有或全无；`--apply --dry-run` 用真实备份跑全部语句后强制回滚（实测 800KB / 1412 条 / 数据零变化），当场暴露并修复了 jsonb 列编码缺陷 |
| 16 | **P1** | **安全合规与审计风控** | ✅ **已补齐**：上线 `audit_log_event`（带体积与每日频次上限）与 `user_security` 账号封禁机制；DNS 校验补齐 DoH SSRF 校验（含重定向逐跳防 DNS 重绑定）；分享密码最低位长升级为 6 位；`share-admin` 等写接口 CORS 严格 fail-closed 白名单化 |
| 17 | **P1** | **定价合规消除虚构原价** | ✅ **已规范**：PRO 月付定价 12→15 元，年付划线价改为按月订阅同周期真实合计（180 元），消除价格欺诈合规风险；文案改为「订阅期内锁价」 |

## 一、先排除的误报（非技术债）

| 项目 | 真实情况（2026-12-06 复核） |
|------|----------|
| 源码 TODO/FIXME/HACK | **0 处**（仅 `ai-classify.ts` 关键词列表含 "todo" 字面；非待办） |
| 源码 `@ts-ignore`/`@ts-nocheck`/`@ts-expect-error` | **0 处**（非测试 `src/` 已清零；原 `src/lib/errorReporter.ts` 历史 `@ts-ignore` 随 Supabase 退役移除） |
| 源码 `console.log`/`debugger` | **0 处**（`search.test.ts` 的基准日志已改为 `if (process.env.BENCH)` 门控，属测试） |
| 违反「禁止 var」规范 | **0 处** |
| 测试内 `any`、`@ts-*` | 测试桩代码，不影响产品类型安全，**不算产品债** |

## 二、真正的技术债与现状追踪（按优先级）

### A. 可维护性：大体积模块

> 下表对比了 2026-08-17 初始扫描与 **2026-12-06 实测行数**。`stores/data.ts`、`PurchaseModal.vue`、`ChatStream.vue`、`AiWorkspace.vue`、`universalAgent.ts`、`knowledge.ts` 均已完成领域拆分；仍待评估模块列于下表：

| 文件 | 2026-12-06 行数（原快照） | 职责 / 构成 | 状态与建议 |
|------|------|------|--------------|
| `src/stores/data.ts` | **已拆（46 行）** ← 1086 | 书签/组/分类/属性 CRUD + 过滤 + 排序 | ✅ 已拆为 `dataActions*.ts` |
| `src/components/modals/PurchaseModal.vue` | **570** ← 2108 | 会员购买外壳 | ✅ 已拆出 `modals/purchase/` + `lib/purchasePlans.ts` |
| `src/components/chat/ChatStream.vue` | **679** ← 2028 | AI 对话流外壳 | ✅ 已拆出 `chat/stream/` 逐轮子块 |
| `src/components/chat/AiWorkspace.vue` | **799** ← 1807 | AI 工作台外壳 | ✅ 已拆出胶囊形变/锚点滚动/拖放等子模块 |
| `src/components/shell/EdgeStagingSidebar.vue` | **1437** | 侧边栏（template 231 / script 555 / **style 651**） | ⏸️ 近半为 scoped CSS；近期不大改侧边栏则无需硬拆 |
| `src/components/shell/CornerInspectorCard.vue` | **1165** | 边角检视卡片（template 148 / script 347 / **style 670**） | ⏸️ 超半数为 scoped CSS；按需与样式一并整理即可 |
| `src/composables/domain/useE2E.ts` | **989** ← 825 | E2E 加密/解密/迁移/金丝雀判定 | 待拆分（加解密批处理/万级压测 + 状态编排分离） |
| `src/composables/domain/useBookmark.ts` | **982** ← 639 | 书签业务逻辑 | 去重纯函数已抽；余下弹窗编排可按需再薄化 |
| `src/composables/domain/useDeadLinkChecker.ts` | **846** ← 724 | 死链检测（服务端调度/视角/favicon 证据） | ✅ 已删除浏览器直连探针，待后续按需瘦身 |
| `src/composables/interaction/useDragDrop.ts` | **772** ← 588 | 拖拽排序 | 置顶换序内核已抽至 `dragSwap.ts` |
| `src/composables/domain/useDataIO.ts` | **699** ← 653 | 导入/导出 | 解析逻辑已抽至 `importParse.ts` |

### B. 类型安全：`any` 使用盘点（2026-12-06 实测）

> `2026-10-31` 记录的 `stores/share.ts`、`lib/imageStorage.ts`、`stores/dataGetters.ts`、`composables/useCombinedList.ts`、`views/buildShareEntries.ts`、`lib/supabase.ts` 等已全部清零；非测试 `src/` 中 `as any` 已为 **0 处**。

现存仅 **17 处**（分布于 9 个文件，均为 `Record<string, any>` 动态字典参数或通用存储返回值，风险低）：
- AI 工具调用动态参数：`useAiChatAgent.ts`（6）、`lib/ai/mimoStream.ts`（4）、`lib/ai/siteActions.ts`（1）、`lib/ai/toolResult.ts`（1）
- 其他动态载荷：`AiEnrichModal.vue`（1，`updates`）、`useSyncHistory.ts`（1，`data`）、`lib/authDriver.ts`（1，`user_metadata`）、`stores/storage.ts`（1，`idbGet`）、`src/utils.ts`（1，`attributes`）
建议：后续仅在顺手重构对应文件时逐步替换为 `Record<string, unknown>`。

### C. 外部服务硬编码 / 魔法字符串（**已解决**）

> 2026-10-31 注：下列各项均已收口到 `src/config/urls.ts`（`FAVICON_PROVIDER_URL` / `NETWORK_PROBE_URLS` / `APP_CANONICAL_BASE` / `CF_FN_BASE`），`constants.ts` 不是正确路径（刻意避免与 `welcome-data` 循环依赖）。下表保留为 8-17 快照。

| 位置 | 原硬编码内容 | 风险 | 现状 |
|------|-----------|------|------|
| `src/utils.ts:68`、`welcome-data.ts` | `https://api.xinac.net/icon/?url=` 第三方 favicon | 单点故障 + 隐私 | ✅ 已收口 `config/urls.ts` |
| `useBookmark.ts` | `google.com/s2/favicons` | 区域可用性 | ✅ 已改 `favicon()` |
| `useDeadLinkChecker.ts` | 写死探活 URL | 换环境失效 | ✅ `NETWORK_PROBE_URLS` |
| `src/views/ShareView.vue` | canonical 写死旧域名 | 换域名麻烦 | ✅ `APP_CANONICAL_BASE`（该组件已删除，常量仍在用） |

### D. ShareView.vue 观察（**已失效**）

`ShareView.vue` 已于 2026-08-31（`6c72f61b`）删除，分享页改为主应用只读态；该节 3 条观察不再适用，保留仅作历史记录。

### E. 微小项（**已解决**）

- `useSyncMapping.ts` 的 `eslint-disable no-redeclare` 已移除。
- `search.test.ts` 的 `console.log` 已加 `if (process.env.BENCH)` 门控。

## 三、当前剩余关注点（2026-12-06 更新）

> 原 §零 P0/P1、文档对齐、B 类旧 `any`、D/E 类均已全面收口（历史记录保留于 §零、§四、§六）。

1. **万级规模 Sync × E2E 加密协同**：万级检索与 RAG 已 Worker 化（`searchCore/`），但 `useE2E.ts`（989 行）与 `syncPush.ts`（703 行）/ `syncPull.ts` 的万级全量加密/同步链路尚未做系统性压测与分片审计。
2. **14 个 CloudBase 云函数入口层契约审计**：PG 数据层已有 `test:db` 219 项断言进 CI；Node 云函数入口（`extract-video` 1306 行、`mimo-chat` 893 行、`pay` 713 行等）目前靠单模块单测覆盖，待补齐入口层统一审计与跨层时区统一（`DB_AUDIT_20261201.md` F-10 残余：`ai.tokens.monthly` 账期）。
3. **已有审计登记的远期改进**：~~`DB_AUDIT_20261201.md` 中的 F-02 残余（分享 ID 与 `sibling_groups.id` 解耦）~~（2026-12-08 已根治，`20261208000005`～`000008`）、~~真实 PG 并发锁等待压测~~（`npm run test:pg-stress`）、`CSP_ANTIABUSE_DESIGN.md` §5.5（`img-src https:`：2026-12-08 已建模，结论暂不收窄，见 `CSP_IMG_SRC_MODEL_20261208.md`，待决 Q-1～Q-4）及 §8 D-5（全局日预算阈值调优）。
4. **轻量逐步收口**：`useE2E.ts` 拆分、剩余 17 处 `Record<string, any>` 逐步收窄为 `unknown`。

## 四、已清理项（2026-09-05 会话）

- **A 类收尾：`stores/data.ts` 上帝 Store 拆分**（1151 行 → 组合器 46 行 + 7 个领域文件，store id 与对外 API 100% 不变）：
  - `dataShared.ts` — 模块级机械（`_denyWrite`/`_mergeShadow`/`_maybeLoadLocalSpace`/历史防抖 Map/`DataState`+state 工厂/`DGM_KEY`）
  - `dataGetters.ts` — 全部 getters
  - `dataActionsCore.ts` — 索引维护/脏标记/搜索版本/本地历史/回收站底层
  - `dataActionsBookmarks.ts` / `Groups` / `Categories` / `Attributes` — 实体 CRUD（跨实体级联经 `this` 直达全 store）
  - `dataActionsIO.ts` — 加载/导入/空间切换
  - `data.ts` 保留为组合入口（既有 `stores/data.js` 导入路径零改动）；`DataStoreThis` 形状接口 + data.ts 末尾 extends 护栏断言防漂移
  - 验证：typecheck ✅ / lint 0 warning ✅ / vitest 全绿 ✅ / build ✅
- **B 类 `any` 清零（源码 13 处 → 1 处）**：`useSyncRealtime` HANDLERS 逐实体入参 + 唯一 cast 收口到 `h.upsert` 调用点；`syncPull` 泛型加 `Record<string, unknown>` 约束去掉 `as any`；`syncRemotePort` 动态表名 `as any` 实验证实冗余直接删除；`useMention` 换 `Editor`（@tiptap/core）+ `MentionItem` 改精确联合（顺带修复 showNear 元素类型不随 isGroup 收窄的类型洞）。唯一保留：`lib/supabase.ts` null-client mock（形状变换代理，非 any 无以表达，已注释说明）。*（2026-10-31：新代码又引入若干 any，见 §二 B）*
- **CODE_CRITIQUE P1/P3**：biometric 环境判断逐字重复 → `src/lib/secureContext.ts` `isBiometricCapableContext()` 单源；3 处「替代 bridge.ts」遗留注释改为当前职责描述。
- **AGENTS.md 过时描述**：「types.ts 与 schemas.ts 两者需保持同步」→ 修正为「schemas.ts 单一真相源，types.ts 经 z.infer 推导」。
- **测试基建抖动修复**（stash 基线对照实验证明全部为存量问题，与上述改动无关）：
  - `vitest.config.ts` 全局 `testTimeout: 30000`——真实 PBKDF2（600K 迭代）× 多次派生的 4s 级用例（useVault resetVaultWithRecoveryKey / forkPublicGroup）在低核高负载下偶发超 5s 默认超时；
  - `TrashPanel-branches.test.ts` 残留抖动**真因**：`seedTrash` 中 b1/b2 软删时间戳同毫秒时 `trashedBookmarks` 降序 sort 稳定序为 [b1,b2]，跨毫秒翻转为 [b2,b1] → 「第 0 行 = b1」点击假设随机落空（删的是 b2，b1 残留）。seed 后显式钉死 b1/b2 时间戳消除毫秒边界竞态；另加 `vi.waitFor` 双保险。
- **杂物**：会话调试产物 `outputs/`（截图 + smoke 脚本）加入 `.gitignore`。

## 五、登记在案、有意保留（非遗漏）

- **share-render 副本说明**：`supabase/` 已于 2026-11-30 归档删除（`docs/ARCHIVED_SUPABASE.md`）；现仅存真源 `functions/_lib/share-render.ts` 与派生 `cloudbase/functions/share-ssr/share-render.js`（`build-fn-assets` 生成，生产在用）；CF Pages `functions/s/[gid].ts` 仅保留历史源码、非生产路径。
- `data_history` 无法上 pg_cron（托管实例未启用）：触发式保留 + 注释。
- `auto-opt/*` 机器提交 169 条（总提交 1462，约 11.6%）：新提交已全部人工语义化，历史包袱不再增长。
- ~~`docs/*.md` 被 `.gitignore` 挡在版本管理外~~：**已不成立**——`.gitignore` 现有 `!docs/**/*.md`，23 篇 docs 全部入库（2026-10-25 `8afa63d5` 起）。`cli/README.md` 仍未入库，建议补白名单。

## 六、已清理项（2026-08-17 会话）

- 删除空占位目录 `src/components/share/`，并在 `AGENTS.md` 补了分享功能真实实现位置说明。
- **A 类巨型模块纯函数抽取（行为零改动，对外 API 经 re-export 保持 100% 稳定）**：
  - `stores/data.ts`（1086→ 已拆出 `src/lib/dataQuery.ts`，上一会话完成）
  - `useBookmark.ts` → 去重/规范化抽至 `src/lib/bookmarkDedup.ts`（`isUrlSuffixVariant`/`isExactDuplicate`/`findDuplicateBookmarks`）
  - `useE2E.ts` → 加密字段集抽至 `src/lib/e2eFields.ts`（`ENCRYPT_FIELDS`/`LEGACY_DECRYPT_FIELDS`/`E2ECanaryMismatch`）
  - `useDeadLinkChecker.ts` → 决策纯函数抽至 `src/lib/deadLinkDecision.ts`（`classifyHttpStatus`/`makeCheckResult`/`gradeLocalNetwork`/`decide` 及类型）
  - `useDataIO.ts` → 导入解析抽至 `src/lib/importParse.ts`（`detectFormat`/`parseRaindropJSON`/`parseBookmarkHTML`/`parseCSV`/`resolveCsvColumns`/`validateImportData`）
  - `useDragDrop.ts` → 置顶换序内核抽至 `src/lib/dragSwap.ts`（`_samePinStatus`/`_swapAndMarkDirty`）
  - 验证：typecheck ✅ / lint 0 warning ✅ / 全量测试全绿 ✅ / build ✅
- **C 类 / E 类 / B 类（非同步）**：上一会话完成（commit 20f09c2c）。
- **D 类**：`ShareView.vue` 错误态加「重试」按钮 + `get_public_group` RPC 加 `Promise.race` 超时（commit e4ba9a6e）；该组件后已于 `6c72f61b` 删除。
