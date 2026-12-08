# AI 双后端架构与切解析必做项

> **2026-12-01 更新（CSP 收窄 × 死链服务端化，见 `docs/CSP_ANTIABUSE_DESIGN.md`）**：
> 前端 `CF_FN_BASE` 与 `VITE_OVERSEAS_PROBE_URL` 已删除；海外探针 `ulink-probe.pages.dev`
> 不再接受浏览器直连与 Origin 放行，改为由 CloudBase 云函数 `check-link` 在境内探测失败时
> 经 HMAC 签名服务端调用（`OVERSEAS_PROBE_URL` + `PROBE_SHARED_SECRET`）。
>
> **2026-11-09 二次更新**：两条真正需要出海的端点已**迁到 CloudBase 云函数 `ai-api`**
> （`/ai-api?action=candidates|extract`），handler 仍复用 `functions/api/*.ts` 真源、
> 由 `scripts/build-fn-assets.mjs` 派生到 `cloudbase/functions/ai-api/`，Node 适配层手写。
> 前端改用 `aiApiUrl(action)`：dev 仍走 Vite 中间件模拟的 `/api/*`，生产走同域 `/ai-api`。
> CF Pages 侧 `functions/api/*` 仅作历史归档，不再承载生产流量。
>
> **状态（2026-11-09 更新）**：Cloudflare 部署已迁到国内 CloudBase，
> `ulink.pages.dev` 不再是本站端点，方案 B 的「出海跳板」**已退役**。
> `src/config/urls.ts` 改为「未配置 VITE_CF_FN_BASE 即禁用」：三条 /api/* 与海外探针
> 在端点缺失时直接走本地兜底，不再请求失效域名；`functions/_routes.json` 移除 `/s/*`，
> 历史 CF 分享 SSR 改为 302 到主站验密网关。若日后恢复出海跳板，配 `VITE_CF_FN_BASE`
> 与 `VITE_OVERSEAS_PROBE_URL` 即可重新启用。下文 §2/§3 保留为历史决策记录。
>
> **状态（2026-10-31 核实，历史）**：本文写于 2026-10-26 的方案阶段；文中 §2 的「阻断性问题」（相对路径 `/api/*` 在非 CF 域名下 404）**已在同日 `24c7c206` 按方案 B 修复并上线**：`src/config/urls.ts` 的 `cfApiUrl()` 在生产构建返回绝对地址（`CF_FN_BASE` 默认 `https://ulink.pages.dev`），`OVERSEAS_PROBE_URL` 也是绝对地址。阅读时把 §2/§3 当作「已解决的历史问题」，现行事实见 `AGENTS.md`。
> 记录 2026-10-26 全面转向「真智能」后的后端分布现状。
> **切解析（`ulink.ren` 指向哪个平台）之前必须读完本文。**

---

## 1. 现状：AI 能力分布在三个地方

| 能力 | 运行位置 | 调用方 | 成本归属 |
|---|---|---|---|
| 语义搜索、URL 预填、去重、分类建议、平替兜底 | **浏览器本地**（概念本体 + 演化图谱 + 规则引擎） | 每次交互 | **¥0** |
| AI 对话、AI 补齐（标题/备注/分类建议） | CloudBase 云函数 `mimo-chat` | 用户主动 | CloudBase 资源点 + MiMo API |
| 意图寻站、类似平替（真模型） | **Cloudflare Pages Functions** `/api/ai-candidates` | 用户主动 | CF 函数调用 + CF 出网 + MiMo API |
| 网页元数据抓取 | **Cloudflare Pages Functions** `/api/extract-metadata` | 用户主动 | 同上 |
| 死链二次判定（海外探针） | **Cloudflare Pages**（`probe-pages/`，2026-11-13 起） | CloudBase `check-link` 服务端 HMAC 签名直连（2026-12-01 P3 起） | CF 免费额度 + CF 出网 |

> **海外探针现状（2026-11-13 更新）**：原实现是 CF Pages Functions `/api/check-link`。
> **`ulink.pages.dev` 已不属于本项目**，机制值得记住：`*.pages.dev` 是全局命名空间
> （同账号内项目名唯一、跨账号不唯一），未分配的子域直接 NXDOMAIN；本项目释放该
> 子域后，另一个账号注册了同名 Pages 项目并占用。证据：该域有 A 记录（172.66.x）、
> 响应头 `Server: cloudflare` + `CF-RAY: …-LAX`、页面是第三方 link-in-bio 模板站
> （`config/config.json` 仍是模板默认值 `"Proud Ulink User"`）。
> 探针端点随之失效，前端 `OVERSEAS_PROBE_URL` 置空、`probeOverseas` 直接跳过。
> 探测逻辑已抽到 `functions/_lib/probe-core.ts`，现部署为**独立 Pages 项目
> `ulink-probe`**（`probe-pages/`，端点
> `https://ulink-probe.pages.dev/api/check-link`），`.env.production` 已指向它。
>
> 本账号现存 Pages 项目（`wrangler pages project list`）：`ulink`（默认域
> `herrhel.pages.dev`，绑自定义域 `ulink.ren` / `www.ulink.ren`）与 `ulink-probe`。
> 前者 DNS 已指 CloudBase、不承载流量，但自定义域绑定仍在，若 DNS 被误改会回退到旧站。
>
> 曾尝试 Worker 形态（`probe-worker/`，代码保留作绑自有域名时的备选）：
> `*.workers.dev` 在国内**直连超时**（DNS 通、TCP 20s 不通），同一时刻
> `*.pages.dev` 直连 200 / 0.43s 建连，故最终仍用 Pages。
> 部署与安全边界见 `probe-pages/README.md`。

**关键设计事实**：最高频的"智能"（预填、语义搜索、去重、分类）是**纯本地算法**，
不调模型、不产生 token 成本。这让"AI 融入日常使用"的成本影响远小于直觉——
见 `PRICING.md` §7。

---

## 2. ⚠️ 阻断性问题：三条 `/api/*` 在非 CF 域名下 404

前端有两处用**相对路径** fetch：

- `src/lib/ai/cloudCandidates.ts` → `fetch('/api/ai-candidates', ...)`
- `src/lib/ai/smartIntake.ts` → `fetch('/api/extract-metadata', ...)`

相对路径会打到**当前站点域名**。实测：

| 域名 | `/api/ai-candidates` | `/api/extract-metadata` | `/api/check-link` |
|---|---|---|---|
| `ulink-d1g5srvjo54b1886a-1436146693.tcloudbaseapp.com`（CloudBase 静态托管） | **404** | **404** | **404** |
| `ulink.pages.dev`（Cloudflare Pages） | 200 | 200 | 200 |

（`OVERSEAS_PROBE_URL` 历史上用绝对地址 `https://ulink.pages.dev/api/check-link`；
该子域已于 2026-11 被其他账号的同名 Pages 项目占用，现由 `probe-pages/` 承接。）

**后果**：站点当前挂在 CloudBase 域名上 → 意图寻站与网页抓取**一直在走本地兜底降级**，
用户拿到的是预置映射库的候选，不是真模型动态生成的结果。

---

## 3. 切解析时的三个选项

| 方案 | `ulink.ren` 指向 | `/api/*` 可用 | 分享页 SSR | 改动量 | 代价 |
|---|---|---|---|---|---|
| **A. 主站回 CF Pages** | Cloudflare | ✓ 天然可用 | 用 CF 版 `functions/s/`（仍在） | 小 | 与"分享 SSR 迁 CloudBase 是终态"的既有结论相反，要回退 |
| **B. 主站留 CloudBase + CF 作出海跳板**（**建议**） | CloudBase | 需把 2 处相对路径改成绝对地址 | CloudBase 版 ✓（已完成） | **最小**（2 处 fetch + 1 个环境变量） | CF Pages 不能退役，需长期保留（只做跳板，不承载主站） |
| C. 全部迁 CloudBase | CloudBase | 需把 3 条路径重写为云函数 | CloudBase 版 ✓ | 大 | **出海能力受损**：`r.jina.ai` 在国内机房不通（当初把探针放 CF 的原因），抓取与探针要重新设计 |

**建议 B**：主站与分享页都留在 CloudBase（刚部署完的 `share-ssr` 带密码门、noindex、
`X-Robots-Tag`），只把**需要出海的**三条路径用绝对地址指向 `ulink.pages.dev`，
CF Pages 从"主站"降级为"出海跳板"。

实施要点：

1. 新增环境变量 `VITE_CF_FN_BASE`（默认 `https://ulink.pages.dev`）
2. `cloudCandidates.ts` / `smartIntake.ts` 改用 `${VITE_CF_FN_BASE}/api/...`，
   **并保留失败降级**（现在就有兜底，别删）
3. `ALLOWED_ORIGINS` 的 CF 侧要放行 `https://ulink.ren`（CF Functions 的 CORS）
4. `OVERSEAS_PROBE_URL` 已有绝对地址，无需改

---

## 4. 上线前自检

- [ ] 在**最终域名**下逐个验证三条 `/api/*`（不是 pages.dev）
- [ ] 意图寻站在 CloudBase 域名下确实走真模型（看候选是否动态生成，而非预置映射）
- [ ] 死链的海外探针能命中（造一个境内不可达但海外可达的 URL，确认判为「被墙」而非「死链」）
- [ ] CF 侧 `MIMO_API_KEY` 未泄漏到前端产物（`functions/api/*.ts` 用 `Env` 绑定，不是 `VITE_` 前缀）
- [ ] CF Pages 的部署仍可用（退役计划推迟到 `/api/*` 全部迁走之后）
