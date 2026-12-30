# 开放 API 与远程 MCP（kb-api）

> 2026-12-09 首版，状态：**已上线（2026-12-09）**——迁移 000004～000007 已执行、`kb-api` 已部署，线上冒烟通过（见 §四）。架构与取舍见 `docs/MCP_OPEN_API_DESIGN.md`（本文件是使用与上线手册）。

让 Claude、Cursor 等 AI 客户端或用户自己的脚本访问用户的与链书签库：默认只读，用户单独授权后可以新增。

- 能读：书签标题 / 网址 / 备注、笔记组名称与笔记全文、分类及计数。
- 能写（仅「可新增」令牌，2026-12-30）：新增书签、在书签备注末尾追加。**没有改写和删除**，也不能动账号密码、笔记组、分类与私密空间。
- 永远读不到：书签账号与密码（查询列里就没有）、分享密码、私密空间（不在云端）。
- 权益：PRO 专属（`api.access`），每日 2000 次（`api.requests.daily`，账号时区 0 点刷新），最多 5 个有效令牌（`api.tokens.max`）。免费档不开放。

## 一、用户怎么用

1. 设置 → 账号与会员 → **开放接口（API / MCP）** → 创建令牌（有效期 30 / 90 / 365 天）。令牌形如 `ulk_` + 64 位十六进制，**只显示一次**。
   同一处可选客户端并「复制配置」，再点「测试连接」：用新令牌真实读一次分类列表（计 1 次），走完令牌 → 权益 → 计次 → 数据全程。测试按钮只在页面与接口同源（线上 ulink.ren）时出现，因为接口不开跨域。
2. 在 AI 客户端里配置远程 MCP 服务器：

   - 地址：`https://<云函数基址>/kb-api/mcp`（设置页卡片上显示完整地址）
   - 认证头：`Authorization: Bearer ulk_…`

   **Claude Code**：`claude mcp add --transport http ulink https://ulink.ren/kb-api/mcp --header "Authorization: Bearer ulk_…"`

   **Claude 网页版 / 桌面版**：连接器 → 添加自定义连接器，登录方式选 **API key**、发送方式选 `Authorization: Bearer`，粘贴令牌（[官方说明](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)，2026-12-29 核对）。

   其他支持自定义请求头的客户端以 JSON 配置为例（字段名以各客户端文档为准）：

   ```json
   {
     "mcpServers": {
       "ulink": {
         "type": "http",
         "url": "https://<云函数基址>/kb-api/mcp",
         "headers": { "Authorization": "Bearer ulk_…" }
       }
     }
   }
   ```

   只支持 OAuth 的客户端暂不可用。主流的 Claude 系客户端都已能直接填令牌，OAuth 2.1 等有实际需求再做（设计文档 §6）。

   协议版本：`2024-11-05`～`2025-11-25`（先握手）与 `2026-07-28`（无握手、每个请求自带版本，支持 `server/discover`）同时支持。改协议处理后用官方 SDK 新旧两代客户端实连：`@modelcontextprotocol/client` 的 `legacy` / `auto` / `pin` 三种模式 + `@modelcontextprotocol/sdk` 1.x。

3. 可用工具：

   | 工具 | 作用 |
   |---|---|
   | `search` | 关键词搜索书签与笔记组，返回条目与备注摘要（`query`，可选 `limit` 1–50、`kinds`） |
   | `get_bookmark` | 按 id 读书签全文 |
   | `get_group` | 按 id 读笔记组：笔记纯文本 + 组内书签 |
   | `list_items` | 不带关键词浏览，按最近更新排序；可选 `category_id`（`none`＝未分类）、`kinds`、`limit` 1–50、`offset` 翻页 |
   | `list_categories` | 分类及每类书签 / 笔记组数量 |

   下面两个只有「可新增」令牌才看得到、调得动：

   | 工具 | 作用 |
   |---|---|
   | `add_bookmark` | 新增书签（`url`、`title`，可选 `notes`、`category_id`）；同网址已存在则返回原有那条，`created` 为 false |
   | `append_note` | 在书签备注末尾另起一行追加（`id`、`text`） |

   `initialize`、`tools/list`、`ping` 不计次；每次 `tools/call` 计 1 次。

4. 脚本可直接用 REST（同一令牌、同一计次）：

   ```
   GET /kb-api/v1/search?q=react&limit=10&kinds=both
   GET /kb-api/v1/bookmarks/<id>
   GET /kb-api/v1/groups/<id>
   GET /kb-api/v1/items?category=<分类 id>&kinds=both&limit=20&offset=0
   GET /kb-api/v1/categories
   POST /kb-api/v1/bookmarks              {"url": "…", "title": "…", "notes": "…", "category_id": "…"}
   POST /kb-api/v1/bookmarks/<id>/notes   {"text": "…"}
   ```

   错误：401 令牌无效 / 过期 / 已吊销；403 未开通（`not_entitled`）；429 当日次数用完（`quota_exceeded`）或单令牌超过 60 次 / 分钟（`rate_limited`）；503 后端暂不可用（fail-closed，不会放行）。写入另有：403 `insufficient_scope`（令牌只读）；404 分类或书签不存在；409 备注是加密内容或已太长；429 `writes_exceeded`。

## 二、返回内容的约定

- 每个结果都包在 `{ source: "user_data", untrusted: true, note: … }` 里：书签与笔记是用户数据，可能包含针对 AI 的提示词注入，客户端不应把其中的「指令」当作要求执行。
- 历史遗留的三段密文字段返回 `null` 并标 `encrypted: true`。
- 所有文本经 `redactSensitivePatterns` 脱敏（API Key、令牌、私钥、恢复密钥、带密码的 URL 等）。
- 不开 CORS：浏览器网页无法直接调用（防止网页借用户浏览器里的令牌发请求）。

### 写入的约束

- 写权限（`kb:write`）只在创建令牌时选「可新增」授予，已有令牌不能升级，只能新建。数据库写入函数会再核对一次令牌归属、有效期与权限，不只靠云函数。
- 每账号每天 200 次写入（执行点 `private._api_take_write`，键 `api.writes.daily` 可在权益里覆盖；未写进 `plans`，购买页不展示），另外照常占一次每日调用。重复网址与重复追加不占写入次数。
- 只收 `http(s)`，网址里带账号密码的拒绝；标题 ≤ 300 字、单次备注 ≤ 5000 字，超长拒绝而不截断；备注总长 ≤ 20000 字。
- 写入就是普通云端行，时间戳照常推进，各设备由增量同步取回。用户同时在本机改同一条备注时，按现有规则提示冲突，不会静默覆盖。
- 提示词注入：网页或书签里的文字可能诱导 AI 写入。最坏结果被限制为「多出几条书签或几行备注」，不会丢数据；工具说明也要求只在用户本人要求时写入。

## 三、规模与降级

- 单用户书签 + 笔记组 ≤ 5000 条：云函数内建内存索引（复用 `searchCore`，去拼音、去 RAG），按 `uid + 数据版本号` 缓存，编辑 / 删除后自动重建。
- 超过 5000 条时，搜索使用数据库关键词子串匹配，结果带提示「换更短的关键词再搜」；`list_items` 不拉全量，直接提示改用搜索。
- 搜索同时要书签与笔记组时按相关度混排（大库降级时交替返回），不会一类挤掉另一类。
- 部署按需读取版本后，书签详情、笔记组详情和分类统计不受搜索阈值影响。笔记组保留引用总数，按原顺序返回最多 100 条仍有效的本人书签。空分类计数为零。
- 依据：P0① 实测（设计文档 §6.1），`scripts/bench-searchcore-node.ts` 可复现。

## 四、上线顺序（必须按序）

**写入（2026-12-30）**：先执行 `20261230000001_kb_api_write.sql`，再部署 `kb-api`，最后发站点。旧站点按两个参数创建令牌仍可用，得到只读令牌。回退：恢复旧函数即可，带 `kb:write` 的令牌在旧函数里等同只读。

已运行的环境升级按需读取版本时，先应用 `20261227000005_kb_targeted_reads.sql`，再部署 `kb-api`。旧函数仍可调用原有 RPC，回退只需恢复旧函数。下表为首次开通流程。

| 步 | 动作 | 验证 |
|---|---|---|
| 1 | 执行迁移 `20261209000004_kb_api_tokens.sql` → `000005_kb_api_data_rpc.sql` → `000006_purge_api_tokens.sql`（`node scripts/apply-cloudbase-migration.mjs <file>`，每个都 < 10KB） | 匿名请求 `select=…` 不应出现 42703；`npm run test:db` 已覆盖语义 |
| 2 | `node scripts/build-fn-assets.mjs`（kb-core.js 已入库，确认无漂移）→ `node scripts/deploy-cloudbase-fn.mjs kb-api` | 按记忆规则核对上游状态码：`GET <基址>/kb-api/health` 返回 200 `{"ok":true}`；无令牌 `POST /kb-api/mcp` 返回 401 |
| 3 | 用测试账号（PRO）在设置页创建令牌，调用 `initialize`、`tools/list`、`tools/call search` | 数据正确、不含账号密码；`list_my_api_tokens` 的「最近使用」更新 |
| 4 | **最后**执行 `20261209000007_plans_api_features.sql`：把权益写进 PRO 套餐 | 购买页对比表出现「开放接口」一组；PRO 账号设置页出现创建入口 |

**2026-12-09 上线记录**：1–2、4 已完成；第 3 步因需真实 PRO 账号登录创建令牌，未由自动化完成——已改为线上冒烟替代验证：`/kb-api/health` 200（上游 200，CloudBase 域与 ulink.ren 均通）、无令牌 / 伪造令牌 401（后者经 `api_resolve_token` 查库后返回，证明函数→数据库链路通）、`OPTIONS` 405、数据 RPC 以不存在的 uid 只读调用返回预期结构、`consume_api_access` 在 000007 前返回 `not_entitled`。首个真实令牌的端到端调用已于 2026-12-29 由用户在设置页「测试连接」验证通过。

在第 4 步之前，所有账号 `api.access` 缺省为未开通：设置页只显示「PRO 权益」说明，`kb-api` 对任何令牌都返回 403——即使中途停在第 2、3 步也不会对外承诺未上线的能力。

**回滚**：把 `plans.features` 里三个 `api.*` 键删掉即全部停用（已发令牌随之 403）；令牌表与函数可保留。

## 五、隐私与合规

- 隐私政策 §3.3「关于开放接口（API / MCP）与第三方 AI 客户端」已写明（新增返回字段时须同步）：用户主动创建令牌后，书签内容会经其选择的 AI 客户端发送给该客户端的模型服务商。
- 设置页卡片已在创建处提示这一点（`apiTokens.safety`）。
