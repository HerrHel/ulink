# 个人知识库 MCP Server / 开放 API 架构设计

> 2026-12-09 初稿，状态：**设计待评审，未实现**。
> 两个硬约束：① E2E 零知识——云端解不开的密文，任何新通道都不能让它变得可解；② 不绕过服务端 `plans.features` 权益体系——沿用 `docs/QUOTA_ENFORCEMENT.md` 的原则：**先有服务端执行点，再展示额度**。

## 0. 先纠正一个前提：现网的「零知识」范围比想象的窄

按现有代码核对（`src/lib/e2eFields.ts`、`useE2E.ts`、`useVault.ts`），数据分三层：

| 层 | 内容 | 云端形态 | 谁能解 |
|---|---|---|---|
| **A 知识层** | 书签 title / url / notes、组名与组笔记（TipTap HTML）、分类、属性、标签 | **明文**（加密范围已收窄，`LEGACY_DECRYPT_FIELDS` 只做旧密文单向迁移），靠 RLS 隔离 | 服务端可读 |
| **B 凭证层** | 书签 `username`（`ENCRYPT_FIELDS`）、`password`（EncryptedPassword） | 密文，`salt.iv.data` 三段 | 仅持主密码的端：`PBKDF2(主密码, user_security 里 canary 的 salt, it)` 直接派生 AES-GCM key（**无 DEK 包装层**） |
| **C 私密空间** | vault 全部数据 | **不上云**（本地 IDB `linkvault_vault_v1`，目前本机为明文，仅有解锁门禁），独立主密码、5 分钟自动锁 | 仅解锁后的那个浏览器实例 |

> 私密空间计划升级为「本机加密 + 加密上云」，见 `docs/VAULT_CLOUD_SYNC_DESIGN.md`。升级后 C 层在云端以 `vault_items` 密文存在，但结论不变：云轨 `kb-api` 永不读取 `vault_items`，私密内容只能经 L1 浏览器桥在已解锁实例内检索。

结论直接决定架构：

1. 「知识库」要的东西 **几乎全在 A 层**——它本来就不是零知识数据，云端 API 能直接服务，无需碰任何密钥。
2. B 层是账号密码，**不该进知识库**：把凭证交给一个会被提示词注入的 Agent 是纯风险、几乎无收益。`localRAG` 已经通过 `secretFilter` 把三段密文和常见密钥脱敏，MCP 沿用同一立场：**默认不暴露 B 层**。
3. C 层根本不在云上，只有「本地轨」能碰，而且只能在已解锁的浏览器实例里碰。

所以「云端解不开密文，本地 MCP 怎么拿密钥」的答案是：**大多数情况下不需要拿；需要时也不把密钥搬给 MCP，而是把查询送进已解锁的实例里执行（compute-to-key，而不是 key-to-compute）。**

## 1. 总体形态：双轨 + 一个共同的服务端闸

```
                 ┌──────────────── 云轨（Track C）────────────────┐
 远程 MCP 客户端 ─┤ HTTPS  kb-api 云函数 ── /v1/* REST  ── /mcp（Streamable HTTP）
 （Claude/Cursor/ │        │ 校验 PAT / OAuth → uid + scopes
  脚本、自动化）   │        │ consume_api_access(uid, tool)  ← plans.features 执行点
                 │        └─ 只读写 A 层；B 层字段一律剥离；C 层不存在
                 └──────────────────────────────────────────────┘

                 ┌──────────────── 本地轨（Track L）──────────────┐
 本地 MCP 客户端 ─┤ stdio  ulink-mcp（本机进程）
                 │   L2 独立模式：PAT 拉 A 层 → 本地磁盘索引（复用 searchCore）
                 │   L1 浏览器桥：Native Messaging → 扩展 → 主站实例内执行
                 │                （B/C 层只在这里、只在已解锁实例里、逐次人工确认）
                 └──────────────────────────────────────────────┘

 凡是有服务端成本的工具（AI 摘要、死链检测、视频解析、云端读写）——两条轨都只能经现有云函数，
 吃同一套 consume_* RPC，没有第二条特权路径。
```

## 2. 云轨（Track C）：开放 API + 远程 MCP

### 2.1 新云函数 `kb-api`

- 一个 HTTP 云函数同时承载 `/v1/*`（REST）与 `/mcp`（MCP Streamable HTTP）。两者是同一组工具的两种外壳，工具实现只写一份。
- 部署沿用 `node scripts/deploy-cloudbase-fn.mjs kb-api`；部署后按记忆规则核对上游状态码（CLI 成功 ≠ 函数能启动）。
- **检索内核复用 `src/lib/searchCore/`**：P0① 已实测可零改动打进 Node（§6.1）。按 `uid + max(updated_at)` 在实例内存里缓存索引，命中失效时增量重建（`SlimDiffer` 已支持差量）。好处：API 与 App 的排序口径一致。
- **内存是硬约束（P0① 修订，原「缓存 ≤ 2 万条」不成立）**：完整索引约 17 MB / 千条（2 万条 ≈ 350 MB 堆），建索引峰值 RSS 远高于堆。结论：
  - 服务端**不建拼音字段、不建 RAG 索引**：拼音匹配（`sheji`→设计）是给人手打的，MCP 查询来自大模型，写的是原文；RAG 合成留给客户端（§2.4 本就不提供 `ask`）。两项合计省约 60% 内存。
  - `kb-api` 配 **256 MB** 内存，`scf_bootstrap` 改为 `node --max-old-space-size=160 --max-semi-space-size=8 index.js`；
  - 单用户 A 层 **≤ 5000 条**走内存索引（实测去拼音去 RAG 8000 条堆 ≈ 75 MB，留足余量）；实例内按 uid 做 LRU，总文档预算 2 万；
  - 超过阈值的大库：服务端退化为 PG 关键词检索（`pg_trgm` 索引 title / url，notes 只做前缀截断匹配），并在响应里提示「大库建议使用本地模式（L2），检索更全更快」。

### 2.2 认证：PAT 先行，OAuth 2.1 第二步

| 方式 | 用途 | 说明 |
|---|---|---|
| **PAT**（个人访问令牌） | 脚本、本地轨 L2、支持 Bearer 的 MCP 客户端 | 设置页生成，`ulk_` 前缀 + 32B 随机；库里只存 `sha256`；带 scopes、到期时间、最后使用时间、备注；可随时吊销 |
| **OAuth 2.1 + PKCE** | 需要标准授权流的远程 MCP 客户端 | MCP 规范对远程服务器要求的形态；授权页就是主站一个确认页（展示 scopes），回调换取同样存在 `api_tokens` 表里的令牌 |

- 新表 `private.api_tokens(id, user_id, token_hash, scopes text[], created_at, expires_at, last_used_at, revoked_at, label)`，只允许 service role 访问。
- Scopes：`kb:read`（默认）、`kb:write`、`kb:share`（读自己的公开分享统计）。**没有任何 scope 能拿到 B 层**。
- 不复用 CloudBase 登录会话给第三方：refresh_token 一旦外泄等于整个账号外泄，而 PAT 可以被限权、被吊销、被单独限流。

### 2.3 数据访问：RPC 里按 uid 过滤，不靠调用方自觉

`kb-api` 用管理员凭据连库，RLS 的 `auth.uid()` 不再生效，所以**不能在函数里手拼 SQL**。做法：

- 所有读写都走 `SECURITY DEFINER` 的 `api_*` RPC（如 `api_list_bookmarks(p_uid, p_cursor, p_limit)`），只 GRANT 给 service role；`p_uid` 只来自令牌校验结果，函数体内第一行就是权益与限流检查（见 §4）。
- 读：恒过滤 `deleted_at is null`；**投影里不含 `username` / `password`**（不是返回后再删，是 SELECT 列表里就没有）；遗留的三段密文值（`isThreePartCipher` 同口径的 SQL 判定）返回 `null` 并标 `encrypted: true`。
- 写：只允许 A 层字段；写入走现有表，墓地 / 防复活触发器照常生效，App 端经正常 pull / realtime 收到变更，不需要新的同步协议。写请求若带 B 层字段直接 400。
- 分享链接一律用 `resolveGroupShareKey()` 同口径的服务端函数生成，不手拼 `${SHARE_BASE}/${gid}`。

### 2.4 工具集（REST 与 MCP 同一份）

| 工具 | scope | 计费 | 说明 |
|---|---|---|---|
| `search(query, limit, filters)` | kb:read | `api.requests` | searchCore 混合打分；返回片段已过 `redactSensitivePatterns` |
| `get_bookmark(id)` / `get_group(id)` | kb:read | `api.requests` | 组笔记转纯文本（`htmlToPlainText`），可选返回原 HTML |
| `list_categories` / `list_groups` | kb:read | `api.requests` | 分页 |
| `related(id)` | kb:read | `api.requests` | 标签共现图谱 + 同组 |
| `add_bookmark(url, title?, notes?, groupId?)` | kb:write | `api.requests` + `api.writes` | **不自动调 AI 预填**；要预填由调用方显式调 `enrich` |
| `enrich(url)` | kb:write | 走 `ai-api` 现有路径 → `consume_ai_access` | 与 App 内「AI 补全」同一扣次口径 |
| `check_link(id)` | kb:read | 走 `check-link` → `linkcheck.daily` | 与手动检查同额度 |

刻意**不提供** `ask(question) → 答案`：MCP 客户端自带大模型，我们只做检索，合成留给客户端——既省 mimo 成本，又避免第二条 AI 计费口径。

## 3. 本地轨（Track L）：`ulink-mcp` 本机进程

本地 MCP 客户端（Claude Desktop、Cursor、Claude Code 等）以 stdio 启动 `ulink-mcp`。它有两种模式，可以同时开。

### 3.1 L2 独立模式（默认，P2 交付）

- 用 PAT（`kb:read`）从 `kb-api` 增量拉取 A 层，在本机磁盘建索引（同样复用 `searchCore`，Node 下运行），之后 `search` / `get` 纯本地执行、零网络、离线可用。
- 缓存目录按 uid 分仓（与 `dataOwner.ts` 的按账号分仓同一思路）：`%APPDATA%/ulink-mcp/<uid>/`；令牌对应的 uid 变了就整仓切换，从不混读。
- 增量拉取本身每次都过 `kb-api`，即每次同步都吃一次 `api.requests`——本地检索免费，**数据出云这一步受权益控制**。
- **L2 不碰 B 层、碰不到 C 层**：C 层不在云上；B 层理论上可以「本地输入主密码 → 取 canary salt → 派生 key」（扩展端曾这样实现过），但本设计**明确不做**：一个常驻的本机进程持有主密码派生的 key，等于把 15 分钟自动锁、后台 60 秒锁全部架空。

### 3.2 L1 浏览器桥（P3 交付，唯一能碰 B / C 层的路径）

**原则：密钥永远不离开已解锁的浏览器实例，MCP 只拿到执行结果。**

```
ulink-mcp ⇄ Native Messaging（stdio JSON） ⇄ 扩展 service worker
          ⇄ 侧边栏 / offscreen 页里的 /app?mode=panel iframe（postMessage，extPanel 协议 v2）
          ⇄ 同源其他标签页（BroadcastChannel，复用 crossInstance 通道）
```

1. **通道**：扩展新增 `nativeMessaging` 权限，`ulink-mcp --install` 在 `HKCU\Software\Microsoft\Edge\NativeMessagingHosts`（及 Chrome 对应键）登记宿主，`allowed_origins` 只写与链扩展 ID。只有我们的扩展能跟它说话，不开本机端口、不改页面 CSP（避开 `connect-src 127.0.0.1` 与 Chrome 本地网络访问提示）。
2. **协议**：`extPanel.ts` 升 `EXT_MSG_VERSION = 2`，新增 `mcp.request` / `mcp.response`，沿用现有的 origin 校验、字段白名单、长度截断，回包只发给已确认的扩展 origin。
3. **执行位置**：
   - A 层查询：任一主站实例即可，直接用内存里的数据与 `queryVaultContext()`，比 L2 更新鲜（含未同步的本地改动）。
   - B / C 层查询：只发往 **当前已解锁** 的实例。panel 实例经 BroadcastChannel 询问「谁解锁了 E2E / vault」，由持有 key 的那个标签页在本页内解密、组装结果、回传结果。没有已解锁实例就返回 `locked`，**MCP 不能触发解锁**（不能弹主密码框、不能调生物识别）。
4. **人工确认（HITL）**：B / C 层工具（如 `get_credential`、`search(space='vault')`）默认关闭；在设置里开启后，**每次调用**仍在页面内弹确认条（复用 `siteHitl` 的交互），展示调用方、工具、参数，用户点允许才回传。确认不缓存跨会话。
5. **回包脱敏**：即便用户允许，回包仍过 `redactSensitivePatterns`；`get_credential` 是唯一例外，且只返回所请求的那一条。
6. **账号一致性**：桥接时比对 `ulink-mcp` 配置的 uid 与实例的 `lv_data_owner`，不一致拒绝服务，防止换号后串号。
7. 侧边栏没开时，扩展用 `chrome.offscreen` 起一个隐藏页承载 iframe 处理 A 层请求；offscreen 是新的 JS 实例，必然是锁定态，所以只能服务 A 层——这正好符合原则。

### 3.3 为什么不选其他办法

| 备选 | 否决理由 |
|---|---|
| 本地 MCP 直接读浏览器 IndexedDB 文件 | LevelDB 格式私有、浏览器运行时加锁、跨浏览器不一致；且读到的仍是密文 |
| 页面连 `ws://127.0.0.1` 本地服务 | 要放宽 CSP 白名单；Chrome 本地网络访问会弹权限；任意网页都能尝试扫端口 |
| 把 key 通过桥传给 MCP 缓存 | 自动锁形同虚设，进程转储即可拿到 key |
| 引入 DEK + 设备公钥包装，让 MCP 成为「受信设备」 | 架构上最干净，但要改密钥体系（现为主密码直接派生 key、改密即全量重加密），代价远超知识库收益；列为远期选项（§7） |

## 4. 权益：不绕过 `plans.features`

### 4.1 新增权益键（先有执行点，再进 plans 和购买页）

| 键 | free | PRO | 执行点 |
|---|---|---|---|
| `api.access` | `false` | `true` | `kb-api` 令牌校验后第一步，`resolve_entitlement` 判定；过期 / 退款自动回落 |
| `api.requests.daily` | — | 2000 | `consume_daily_feature_quota(uid, 'api.requests.daily', 'api:req:')`，沿用账号时区 0 点刷新、扣在哪天退在哪天 |
| `api.writes.daily` | — | 200 | 同上，只计写工具 |
| `api.tokens.max` | 0 | 5 | 创建 PAT 的 RPC 内计数拒绝 |

数值是占位，定价时按 `docs/PRICING.md` 再定。是否给免费档少量 API 试用（类比 `ai.trial.total`），产品决定。

### 4.2 统一执行点 `consume_api_access(uid, tool)`

- 模仿 `consume_ai_access`：一个 RPC 内完成「权益是否开通 → 日额度 → 写操作额度」，返回 `{ ok, scope, resets_at }`；`kb-api` 只看返回值，自己不做任何判定。
- 失败时 fail-closed（503），与 `mimo-chat` 的 token 额度同一立场；上游失败退还额度。
- 有成本的工具不在这里重复计费，而是**转调现有云函数并透传用户令牌**：`enrich` → `ai-api`（`consume_ai_access` / PRO 日月次数），`check_link` → `check-link`（`linkcheck.daily`）。这样 API 用户与 App 用户在同一个计数器里，无法通过换入口刷额度。
- 令牌层另有分钟级限流（`consume_rate_limit`，按 token id 计），防止单个泄露令牌打满全局桶；`tier-gate` 与 `daily-budget` 照常在外层。

### 4.3 本地轨的诚实边界

本地进程里的任何「权益判断」都可以被改二进制绕过，所以：

- **本地检索（对已经在本机的数据做 search/get）不设收费门槛**——这是用户自己的数据，App 已经提供导出，门槛既执行不了也不该有。按「没有执行点就不展示」的原则，它**不进** `plans.features`。
- **真正收费的是数据出云与服务端算力**：L2 拉取经 `kb-api`（吃 `api.access` / `api.requests.daily`）；任何 AI / 检测 / 解析工具都转调云函数。所以免费用户可以装 `ulink-mcp` 走 L1 浏览器桥查本地数据，但不能用 L2 云拉取和云轨。
- `ulink-mcp` 启动时调 `my_entitlement`，只用于给出友好提示（「云同步需要 PRO」），**不是安全边界**，文档和代码注释里都要写明。

## 5. 安全清单

- **提示词注入**：书签备注、组笔记、网页标题全是不可信内容，会原样进入 MCP 客户端的大模型上下文。工具返回统一包一层 `{ source: 'user_data', untrusted: true }` 说明；写工具与 B/C 层工具一律要人工确认（云轨写工具靠 scope 授权，L1 靠页面内确认）。
- **令牌泄露**：PAT 只存哈希、默认 90 天到期、设置页可见最后使用时间与来源 IP 段；`secretFilter` 新增 `ulk_` 前缀规则，防止令牌被存进备注后又被 AI 外发；GitHub 推送保护的类密钥夹具按记忆规则运行时拼接。
- **CORS**：`/v1` 与 `/mcp` 不对浏览器开放跨域（只服务服务端 / 本机客户端），避免网页借用户浏览器里的令牌发请求。
- **审计**：`kb-api` 每次调用写 `api_audit(uid, token_id, tool, ok, ts)`，不记参数正文；用户在设置页能看到最近调用。
- **隐私合规**：远程 MCP 意味着书签内容会进入第三方大模型（用户自己的 Claude / Cursor 账号）。隐私政策与 `LEGAL_DOC_LINKS` 要加「开放接口与第三方客户端」一节，创建令牌时明示。
- **CSP**：云轨与 L1 都不需要改 `src/config/cspSources.ts`（浏览器不新增直连主机）；若未来让页面直连本地服务，必须先改白名单。

## 6. 分期

| 期 | 内容 | 依赖与验证 |
|---|---|---|
| **P0 验证**（1～2 天） | ① ✅ `searchCore` 能否零改动打进云函数 / Node（2026-12-09 完成，结论见 §6.1，**修订了 §2.1 的内存方案**）；② Edge 上 Native Messaging + 扩展 → iframe 往返；③ offscreen 文档内嵌 `/app?mode=panel` 是否与普通标签页共享 IDB 与登录态（侧边栏已于 2026-11-23 实测成立，offscreen 未测）；④ 现有 `user_security` 行是否全为非 vault 数据 | 任一不成立就调整对应期 |
| **P1 云轨只读** | `api_tokens` 表与迁移、`consume_api_access`、权益键、`kb-api` 只读工具、REST + `/mcp`、设置页令牌管理、`test:db` 断言（越权读、B 层不出、过期回落） | **已上线（2026-12-09）**；使用与上线顺序见 `docs/OPEN_API.md`。2026-12-29：线上 0 个令牌、1 个付费账号，还没有人用过，先降低接入门槛（一键配置、测试连接、新协议），有真实用量前不做 P2、P3 与 OAuth |
| **P2 本地 L2** | `ulink-mcp` npm 包（stdio），PAT 拉取 + 本地索引 | 分发渠道要先想清楚：`cli/` 当年就是因无分发渠道归档的（`docs/ARCHIVED_CLI.md`） |
| **P3 本地 L1** | 扩展 `nativeMessaging`、extPanel 协议 v2、实例路由、HITL | 扩展需重新提交商店审核（新增权限），与扩展 2.1 保存网站密码方案的排期协调 |
| **P4 写工具 + OAuth** | `kb:write`：新增书签与追加备注**已实现（2026-12-30，产品决定提前做）**，刻意不含改写与删除，约束见 `docs/OPEN_API.md`；`enrich` / `check_link` 未做；OAuth 2.1 授权页（2026-12-29 降级：Claude 网页版 / 桌面版自定义连接器已支持直接填 API key，不再是接入前提） | 写工具的冲突与墓地语义需加 E2E 用例（`cloudbaseMock` 多设备） |

### 6.1 P0① 结论：searchCore 在纯 Node 下的实测（2026-12-09）

脚本 `scripts/bench-searchcore-node.ts`（用法见文件头）。esbuild 打包为单文件后用**纯 node**（无 vite、无 jsdom）运行，Node 24 本机；云函数运行时为 Nodejs 20.19。合成数据为中英混合标题 / 网址 / 备注，组数 = 书签数 / 10，组笔记为多段 HTML。

**可移植性：✅ 零改动可用。**打包产物 648 KB（大头是 `pinyin-pro` 词典），全文无 `document` / `window` / `localStorage` 引用；`slim.ts` 引用的 `crypto.ts` 只用到纯函数 `isThreePartCipher`。

**延迟（完整索引，含拼音 + RAG）：**

| 规模（书签 + 组） | 建索引（冷启动） | 搜索 p50 / p95 | RAG 查询 p50 | 改 100 条增量 |
|---|---|---|---|---|
| 2,200 | 0.2 s | 1.2 / 2.7 ms | 3.8 ms | 23 ms |
| 22,000 | 2.2 s | 12 / 19 ms | 36 ms | 55 ms |
| 55,000 | 5.7 s | 35 / 66 ms | 88 ms | 68 ms |

**内存：真正的约束。**

| 2.2 万文档 | 索引堆占用 | 建索引耗时 |
|---|---|---|
| 完整（拼音 + RAG） | 347 MB | 1.7 s |
| 去 RAG | 237 MB | 1.7 s |
| 去 RAG、去拼音 | 139 MB | 0.8 s |

- 堆上限 100 MB 时，可承载规模：完整 ≈ 3000，去 RAG ≈ 5000，去 RAG 去拼音 ≈ 8000。
- **进程 RSS 远高于堆**：默认参数下 3000 条完整索引堆 69 MB，但 RSS 240 MB（建索引期间的临时对象）。收紧 V8 参数（`--max-old-space-size=60 --max-semi-space-size=4`）后，2000 条完整索引 RSS 96 MB、2000 条去拼音去 RAG 79 MB；空进程加载词典基线约 57 MB。
- 结论：128 MB 云函数只能稳妥承载 ≈ 2000 条；按 §2.1 修订后的方案（256 MB + V8 参数 + 去拼音去 RAG + 5000 条阈值 + 大库降级 PG）留有约一倍余量。资源点按「内存 × 时长」计费，256 MB 只给 `kb-api` 单独配置，不影响其他函数。

**对 L2 本地模式的影响**：用户本机没有 128 MB 限制，可以用完整索引（含拼音），5 万条也只需约 1 GB 内存、6 秒建索引——大库用户应引导用本地模式。

**仍未验证**：② Edge 上 Native Messaging 往返、③ offscreen 文档是否与标签页共享 IDB 与登录态——都需要装开发版扩展实测，放到 P3 开工前做（P1 云轨、P2 本地 L2 不依赖它们）。④ 已不需要单独验证：`user_security` 只存校验串，2026-12-09 补建了 `vault_canary` 列，结构已在 `cloudbase/tests/privileges.test.ts` 锁定。

## 7. 远期：如果将来要让「无浏览器」的 Agent 也能读凭证

正确做法是改成信封加密：随机 DEK 加密 B 层，主密码派生的 KEK 包装 DEK；每台受信设备（含 `ulink-mcp`）生成自己的密钥对，由已解锁的端把 DEK 用设备公钥包装后写云端，设备私钥放 OS 密钥库（Windows DPAPI）。改主密码只重包 DEK，不再全量重加密；吊销设备即删其包装行并轮换 DEK。这是密钥体系层面的改造，应单独立项评审，**不应为了 MCP 顺手做**。

## 8. 产品决定（2026-12-09 按推荐确定）

1. 免费档**不**开放云轨 API（`api.access` 仅 PRO）；以后需要再加 `api.trial.*`。
2. 本地检索（L1 / L2 对本机已有数据）不收费、不进 `plans.features`。
3. B 层（账号密码）**永远不进** MCP；P3 只开放私密空间（C 层）的检索。

<details><summary>原待决问题</summary>


1. 免费档是否给云轨少量试用（如 `api.trial.total`）？
2. 是否接受「本地检索不收费」——即免费用户也能用 L1 浏览器桥？
3. B 层（账号密码）是否永远不进 MCP，还是 P3 后以「默认关闭 + 逐次确认」开放？本设计倾向前者，P3 只开放 vault（C 层）的检索。

</details>
