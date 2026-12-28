# ulink-probe — 海外探针（Cloudflare Pages）

死链检测的「海外第二视角」：**2026-12-01 起（P3，见 `docs/CSP_ANTIABUSE_DESIGN.md`）由 `check-link` 云函数服务端带 HMAC 签名直连本端点**（境内上海机房出现 `connect_error` / `timeout` / `gfw_blocked` 时复核一次），**浏览器不再直接请求**。

| 探针返回 | 服务端 / 判定处理 |
|---|---|
| `outcome: alive`（2xx/3xx） | 国内不通 + 海外可达 → 境内视角判**境内无法直连**，境外/代理视角判可用 |
| `outcome: dead`（404/410 / DNS 不存在） | 判定**死链** |
| `outcome: error` / `timeout`（403/5xx/超时） | 保持国内原判，**不改判** |

## 现状

- 生产端点：`https://ulink-probe.pages.dev/api/check-link`
- 服务端配置：`check-link` 云函数环境变量 `OVERSEAS_PROBE_URL` 与 `PROBE_SHARED_SECRET`（`.env.production` 的 `VITE_OVERSEAS_PROBE_URL` 已于 2026-12-01 删除）
- 真源：`functions/_lib/probe-core.ts` 与 `functions/_lib/probe-sign.ts`（本目录的 `functions/api/check-link.js` 是它派生出来的自包含 bundle）

2026-11-13 实测（本机国内直连、不走代理）：

```
GET  /api/check-link?url=https://example.com   → {"outcome":"alive","status":200}
GET  /api/check-link?url=https://www.google.com → {"outcome":"alive","status":204}   # 本机直连 google 超时
GET  /api/check-link?url=https://<不存在域名>    → {"outcome":"dead","reason":"dns_nxdomain"}
GET  /api/check-link?url=http://192.168.1.1/   → 400 {"error":"private_ip_forbidden"}
无 Origin 头                                     → 403 {"error":"origin_required"}
Origin: https://evil.example                    → 403 {"error":"origin_forbidden"}
OPTIONS（Origin: https://ulink.ren）            → 204 + ACAO 回显 + Allow-Methods
```

## 第二个端点：`/api/read-page`（视频链接读取中转）

上海机房连不上 `r.jina.ai`，`extract-video` 经本端点代取网页正文。同一个 `PROBE_SHARED_SECRET`，
签名内容带 `read:` 前缀，与死链探测的签名互不通用。只会请求 `r.jina.ai`，返回 `{ ok, text }`。
真源 `functions/_lib/probe-read.ts`；云函数环境变量 `OVERSEAS_READ_URL` 由部署脚本从 `OVERSEAS_PROBE_URL` 推出。
**先部署本项目，再部署 `extract-video`。**

r.jina.ai 对 Cloudflare 出口的匿名请求回 401，需要配 Jina API key（配完要重新部署一次才生效）：
`npx wrangler pages secret put JINA_API_KEY --project-name ulink-probe`

## 为什么不是 `ulink.pages.dev`，也不是 Worker

- **`ulink.pages.dev` 已不属于本项目**：`*.pages.dev` 是**全局命名空间**（同账号内
  项目名唯一，跨账号不唯一），项目释放/改名后子域被回收，另一个账号注册同名项目即可占用。
  证据链：① 未分配子域是 NXDOMAIN，而该域有 A 记录（172.66.x）；
  ② 响应头 `Server: cloudflare` + `CF-RAY: …-LAX`，确系 CF 边缘返回（不是劫持）；
  ③ 页面是第三方 link-in-bio 模板站，`config/config.json` 仍是模板默认值
  （`"name": "Proud Ulink User"`、`instagram.com/benmmonster`）。
  因此我们换到自有子域 `ulink-probe.pages.dev`，并把 `https://ulink.pages.dev`
  从 CORS 白名单移除（否则那个站能调用本端点）。
- **`*.workers.dev`**：2026-11-13 部署过 Worker（代码见 `../probe-worker/`），本机直连
  **20s 超时**（DNS 通、TCP 不通），同一时刻 `pages.dev` 直连 200 / 0.43s 建连。
  结论：workers.dev 域名在国内不可直连，绑自有域名才有意义。
- 因此沿用 Pages 形态：域名可达、免费额度 10 万请求/天、且与原实现同构。

## 部署

前置：`npx wrangler login`（本机已有 `2629490959@qq.com` 的 OAuth 令牌）。

```bash
# 1) 重新生成派生 bundle（改了 functions/_lib/probe-core.ts 或 cf-guard/ssrf-guard 后必须跑）
node scripts/build-probe-pages.mjs

# 2) 部署（在 probe-pages/ 目录内执行，wrangler 才会把 ./functions 一起打包）
cd probe-pages && npx --yes wrangler@4.161.0 pages deploy dist --project-name ulink-probe --commit-dirty=true
```

首次部署若提示项目不存在：

```bash
cd probe-pages && npx --yes wrangler@4.161.0 pages project create ulink-probe --production-branch main
```

部署后自测（2026-12-01 起只认 HMAC 签名，无签名一律 403）：

```bash
# 2026-12-01 起只认签名请求：不带签名一律 403（用 functions/_lib/probe-sign.ts 生成签名地址再请求）
curl -i "https://ulink-probe.pages.dev/api/check-link?url=https://example.com"   # → 403
```

签名密钥：`npx wrangler pages secret put PROBE_SHARED_SECRET --project-name ulink-probe`（值与 check-link 的
`PROBE_SHARED_SECRET` 相同，存在 `.env.local`）。

## 安全边界（务必了解）

- **只接受 check-link 服务端的 HMAC 签名请求（2026-12-01，P3）**：`?url=&ts=&sig=`，
  `sig = HMAC-SHA256(PROBE_SHARED_SECRET, ts + "
" + url)`，±60s 有效（`functions/_lib/probe-sign.ts`）。
  原先的 Origin 门槛可伪造、软限流跨节点不共享，等于公开的出海探测器，已移除；浏览器不再直连本端点。
  密钥未配置时一律 403（fail-closed）。签名请求不走按 IP 的软限流（调用方是 CloudBase 少数出口 IP）。
- **只做探测，不返回目标内容**：响应里只有 `outcome` 与状态码，不能当代理用来抓页面。
- **SSRF 防护**：协议白名单、私有段字面量、DoH A/AAAA 校验、每跳重定向重校验、最多 3 跳。
  DNS 解析失败判「死链」而非「私网」，两者语义分开（`reason: dns_nxdomain`）。
- **费用**：Pages Functions 免费额度 100k 请求/天；本场景每本书签最多一次，远低于上限。

## 目录结构

```
probe-pages/
  dist/index.html                 # 占位静态产物（noindex），Pages 部署要求
  functions/api/check-link.js     # 派生：scripts/build-probe-pages.mjs 生成，勿手改
```

CI 会对派生文件做漂移守卫（重新生成后 `git diff --exit-code`），手改会被拦。
