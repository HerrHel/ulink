# CSP connect-src 收窄 × 「无可信 IP」防刷体系 统一设计（SEC-05 / D9）

> **状态**（2026-12-01 更新）：P0–P2 已上线（PR #105–#107、#113–#115：死链与 AI 只对登录用户开放）。**P3（死链服务端化 + 海外探针签名直连）、P4/P5（CSP connect-src 收窄 + 违规遥测）、`clientIp()` 收口与全局日预算**代码完成，见 §7.6。网关 Report-Only 未做（meta CSP 不支持，改为白名单直接收紧 + 页内遥测兜底，理由见 §7.6）。
> **取代**：`vite.config.ts` SEC-05 注释里「死链改走 Edge 后收窄 connect-src」的 L1 待办；
> `docs/VIDEO_GO_LIVE_CHECKLIST.md` D9-1「其它函数 XFF 加固」；`docs/AI_BACKEND_SPLIT.md` 中海外探针「浏览器直连」的形态。
> **相关**：`docs/QUOTA_ENFORCEMENT.md`（额度口径）、`docs/VIDEO_DEEP_EXTRACT.md` §8（XFF 实测）、`probe-pages/README.md`（海外探针安全边界）。

---

## 0. 一页结论

三件事其实是一件事：**浏览器之所以要 `connect-src https:`，是因为死链检测在浏览器里直连任意 URL；而浏览器直连之所以「省事」，是因为服务端没有可靠的防刷手段来承接全部流量。**
所以顺序必须是：先把服务端准入体系做扎实（B），再把死链检测全部收回服务端（A），最后才收窄 CSP（C）。

| 块 | 做什么 | 关键决定 |
|---|---|---|
| **A 死链全量服务端化** | 删掉 `checkDirect` / 基线探针 / 境外探测；海外复核改由 `check-link` 服务端调用 `ulink-probe` | 结论以**两地服务端证据**为主，但按用户的**检测视角**（境内 / 境外·代理）取舍，海外用户与开代理者以海外视角为准；本机只保留一个不占 connect-src 的「能打开」正面证据（`<img>` 加载 favicon）；内网书签改为「不检测」 |
| **B 无可信 IP 防刷** | 统一 `abuse-guard` 真源：身份分层 → 全局桶**按身份分池** → 匿名用 **PoW 换短期通行证** → 全局日预算熔断 | IP 降级为只记日志的弱信号，**任何配额都不再以 IP 为唯一键**；匿名刷量最多耗尽匿名池，**打不到登录用户** |
| **C CSP 收窄** | `connect-src 'self' https://ulink.ren <CloudBase SDK 实测主机>`，先网关 Report-Only 跑一周再切 | meta CSP 不支持 Report-Only/report-uri，灰度必须用网关头 + 页内 `securitypolicyviolation` 监听 |

收益边界要说清楚：只收窄 connect-src，XSS 失陷后仍可经 `img-src https:`（`new Image().src`）和顶层导航外泄。C 是**纵深防御**，抬高外泄成本、消除「任意 fetch 读响应」这一最方便的通道，不是根治；`img-src` 的收窄列为 §5.5 后续项。

---

## 1. 现状核对（2026-11-30，代码实读）

### 1.1 浏览器的跨域连接清单（connect-src 的真实消费者）

| 调用点 | 目标 | 是否同源 `ulink.ren` | 收窄后去向 |
|---|---|---|---|
| `src/lib/cloudbase.ts` `invokeCbFunction` 及 `usePayment` / `useRedeem` / `mimoStream` / `jinaReader` / `videoExtract` 等十余处 `fetch(endpoint)` | `VITE_CLOUDBASE_FN_BASE=https://ulink.ren` 下的云函数路由 | ✅ 同源 | `'self'` 覆盖 |
| CloudBase JS SDK（auth / rdb / storage） | `https://<envId>.api.tcloudbasegateway.com` 等（**需实测完整列表**，见 §5.2） | ❌ | 显式列入白名单 |
| `src/lib/imageStorage.ts` 组图片公开读 | `<envId>.api.tcloudbasegateway.com/v1/storages/...` | ❌（走 img-src） | 不受 connect-src 影响 |
| `useDeadLinkChecker.ts:304` `checkDirect` | **任意书签 URL**（no-cors） | ❌ | **删除**（A） |
| `useDeadLinkChecker.ts:316` 基线探针 | `NETWORK_PROBE_URLS`：baidu / gstatic / cloudflare | ❌ | **删除**（A） |
| `useDeadLinkChecker.ts:271` 受限网络探测 | `www.gstatic.com/generate_204` | ❌ | **删除**（A） |
| `useDeadLinkChecker.ts:381` `probeOverseas` | `https://ulink-probe.pages.dev/api/check-link` | ❌ | **移到服务端**（A，§3.3） |
| SW `runtimeCaching` favicon | `api.xinac.net`（Service Worker 发起） | ❌ | SW 脚本无 CSP 头，不受页面 CSP 约束；不变 |

结论：除死链四处与 CloudBase SDK 外，前端**已经没有**需要任意 https 的 fetch。死链收回服务端后，connect-src 可以收到「同源 + CloudBase SDK 若干主机」。

### 1.2 本机直连信号目前在决策里起什么作用

`decideWithRule`（`src/lib/deadLinkDecision.ts:391`）用到三个本地信号：

| 信号 | 来源 | 用途 | 去掉后的替代 |
|---|---|---|---|
| `localReachable` | `checkDirect`（no-cors，读不到状态码，RE-10 已注明只是弱信号） | ① 内网书签可达性 ② Edge 判死时「本机能通」→ 降为不确定 ③ Edge 通而本机不通 → 被墙 | ① 内网改「不检测」（§3.4）② 由 **`<img>` favicon 正面证据**（§3.5.2）+ 重试 + 历史软化承担 ③ 由**海外探针**承担（§3.3），且只在「境内视角」下才判被墙 |
| `localNetwork`（offline/slow/ok） | 基线探针耗时 | 本机离线时一切判 inconclusive | `navigator.onLine` + **云函数调用本身失败**即视为离线（调用 check-link 都失败，说明不是目标站的问题） |
| `restrictedNetwork` | 能否直连 gstatic | 「被墙名单」只在墙内启用 | 由用户可改的**检测视角**设置取代（默认按时区 + 语言推断，§3.5.1）；被墙改为两地服务端证据，名单只在海外探针不可用且为境内视角时作为降级先验 |

### 1.3 核对中发现的现存问题（不论本设计是否实施都应知悉）

| 编号 | 问题 | 证据 | 本设计中的处理 |
|---|---|---|---|
| **P-1** | **生产环境所有 `http://` 内网书签必被判死**。页面是 https，`fetch('http://192.168.x.x')` 先被 CSP `connect-src 'self' https:` 拦（不含 `http:`），即便放行也会被混合内容策略拦；拦截表现为 fetch reject → `checkDirect` 不可达 → `checkUrl` 直接返回 `dead/connect_err`（`useDeadLinkChecker.ts:458-467`）。路由器、NAS 等书签会被误标死链 | 代码路径 + CSP 文本 | §3.4：内网改为「不检测」，**可作为独立小修先上** |
| **P-2** | **check-link 的全局桶在鉴权之前**（`index.js:353` 先扣 `check-link:global`，`:395` 才验 token）。匿名脚本刷满 2400/分钟，**付费用户的死链检测同样 429**。ai-api 同构（`checkGlobalQuota` 在 `requireAuth` 之前） | 代码顺序 | §4.4：全局桶按身份分池，匿名池耗尽不影响登录池 |
| **P-3** | **海外探针是公开的免费「出海探测器」**：只校验 Origin（可伪造），限流是单 isolate 软闸、跨节点不共享（`probe-pages/README.md`「安全边界」自述） | README | §3.3：改为服务端 HMAC 调用，浏览器不再直连 |
| **P-4** | **share-ssr 的分享级全局桶可被用来锁死某个分享**：`share-pass-gid:<gid>` 30 次/10 分钟与 IP 无关，攻击者用错误密码刷满后，真实访客 10 分钟内全部 429 | `share-ssr/index.js:433-460` | §4.8：gid 桶耗尽后转「PoW 门槛 + 递增难度」而非硬 429 |
| **P-5** | **当前没有任何 CSP 违规遥测**：生产 CSP 由 `<meta>` 注入，meta 不支持 `report-uri` / `report-to`，也不支持 `Content-Security-Policy-Report-Only` | `securityMetaPlugin` | §5.3：页内监听 `securitypolicyviolation` + 网关 Report-Only 头 |
| **P-6** | `img-src 'self' data: https:` 是独立外泄通道，收窄 connect-src 不能单独封死外泄 | CSP 文本 | §5.5：favicon 同源代理后再议 |
| **P-7** | `pay` / `redeem` / `send-feedback` / `share-ssr` / `mimo-chat` / `check-link` / `extract-video` 各自复制了一份 `clientIp()`，口径一致但都不可信；`report-error` 已彻底不用 IP | grep `clientIp` | §4.6：收口到 `abuse-guard`，只产出 `weakIpHash` 用于日志 |

---

## 2. 目标与非目标

**目标**
1. 生产 CSP `connect-src` 去掉 `https:` 通配，只留同源与 CloudBase 必需主机。
2. 死链检测**不再需要浏览器直连任意 URL**：结论以服务端证据为主，浏览器只贡献一个走 `img-src` 的「本机能打开」正面证据，并按用户的检测视角取舍证据。
3. **海外用户与开代理的用户不能比现在更不准**（2026-11-30 评审补充，见 §3.5）。
4. 所有云函数的配额/限流在「客户端 IP 完全可伪造」前提下仍然成立：**伪造任意请求头都拿不到新额度**；匿名滥用的爆炸半径只限于匿名池。
5. 一套真源（`cloudbase/_shared/abuse-guard.ts` + `src/lib/abuseGate.ts`），新函数接入只需一行配置。

**非目标**
- 不引入第三方 WAF / 人机验证服务（成本、合规与「无第三方」承诺；`docs/compliance/*` 已对外写明「无感工作量证明 + 图形验证码兜底」）。
- 不追求挡住「有算力的定向攻击者」：PoW 是**把成本对称化**，不是不可逾越；最后一道永远是全局预算熔断。
- 不改额度数值（`plans.features` 仍是唯一来源），只改**计量键与准入顺序**。

---

## 3. 方案 A：死链检测全量服务端化

### 3.1 新链路

```
浏览器 checkUrl(url)
  ├─ 白名单 / 非 http(s) / 内网主机 ──→ 本地直接给结论（不发请求，见 §3.4）
  └─ invokeCbFunction('check-link', { url, bookmark_id, mode })   ← 唯一网络请求，同源
        │   （abuseGate：401/428/429 统一处理，见 §4.7）
        ▼
   check-link（上海）
     ① admit()：身份 → 分池全局桶 → 个人桶 → 日额度（§4.4）
     ② SSRF 校验 + 逐跳重定向（不变）
     ③ 上海视角探测 → fetch_outcome / http_status（不变）
     ④ 若 ③ ∈ {connect_error, timeout, gfw_blocked} 且 OVERSEAS_PROBE 已配置：
          服务端 → ulink-probe（HMAC 签名请求，§3.3）→ overseas_outcome / overseas_status
     ⑤ 返回 { fetch_outcome, http_status, overseas?: {outcome, status}, details }
        ▼
浏览器（并行）<img> 加载 <origin>/favicon.ico → localAlive?（只认成功，§3.5.2）
        ▼
浏览器 decide(evidence, localAlive, perspective, online)  → verdict（纯函数，规则表见 §3.6）
```

客户端 `Promise.all([measureNetworkBaseline, checkDirect, callEdgeFunction])` 收敛为单次调用；`detectRestrictedNetwork`、`measureNetworkBaseline`、`fetchNoCorsWithTimeout`、`probeOverseas`、`NETWORK_PROBE_URLS`、`OVERSEAS_ONLY_PROBE`、`lv_deadLinkBaseline` 本地键全部删除（`lv_deadLinkBaseline` 加入迁移清理）。

### 3.2 「离线」判定的替代

- `navigator.onLine === false` → 直接 inconclusive/offline（已有）。
- 调用 check-link 本身网络失败（非 HTTP 错误、`TypeError: Failed to fetch`）→ 本条 inconclusive/offline，**且本批次熔断**：连续 3 条网络失败即中止 `checkAll`，toast「网络不可用，已暂停检测」。这比基线探针更准——基线探针测的是 baidu/gstatic，用户真正依赖的是能否连到我们的服务。
- 服务端 503 `quota_unavailable` / 429 → inconclusive/`service_busy`（新增 reason，不进重试队列，不落标）。

### 3.3 海外复核移到服务端

**为什么可行**：`probe-pages/README.md` 2026-11-13 实测 `*.pages.dev` 自国内直连 200 / 0.43s 建连；云函数出网同属境内网络。**P0 必须先在 check-link 内实测**（上海机房 → `ulink-probe.pages.dev` 的成功率与 P95），不达标则走下方降级。

**协议**（替换 Origin 门槛）：

```
GET https://ulink-probe.pages.dev/api/check-link?url=<enc>&ts=<ms>&sig=<hex>
sig = HMAC-SHA256(PROBE_SHARED_SECRET, `${ts}\n${url}`)
探针校验：|now - ts| ≤ 60s；sig timing-safe 相等；（可选）KV 记 sig 防 60s 内重放
```

- `PROBE_SHARED_SECRET` 只存在 check-link 环境变量与 CF Pages secret，**不进前端**。
- 探针侧保留 Origin 白名单作为过渡期兼容（旧前端缓存仍在直连），P3 阶段删掉 Origin 通道，只认签名。
- check-link 每次最多一次海外调用，超时 4.5s；海外结果只在国内为 `connect_error/timeout/gfw_blocked` 时请求，与现在前端条件一致，量级不变（CF 免费额度 100k/天足够）。
- 海外调用计入同一次 admit 的成本（`cost = 2`，§4.5），不单独再扣用户额度。

**降级（实测不达标时）**：check-link 签发一张 60s 有效、绑定 `url` 的探针票据 `{ url, ts, sig }` 随响应下发，浏览器拿票据直连探针。代价是 connect-src 需额外放行**一个**主机 `https://ulink-probe.pages.dev`——仍远好于 `https:` 通配，且探针不再是公开端点。

### 3.4 内网书签：从「直连判活」改为「不检测」

- 浏览器在 https 页面里**原理上无法**探测 `http://` 内网地址（CSP + 混合内容 + Chrome 私有网络访问策略三重限制），服务端更不该探测（SSRF）。现行逻辑把「探测不了」当成「死了」，即 P-1。
- 新 verdict：沿用 `inconclusive`，新增 `reason: 'intranet'`；UI 在死链面板显示为「内网地址，不参与检测」，**不落标、不抹标、不进重试、不计额度**。
- `checkAll` 过滤阶段直接排除内网书签（与白名单同等对待），进度总数不含它们。
- 这一项不依赖 B/C，**可作为 P0 独立修复先上**。

### 3.5 检测视角与本机正面证据（2026-11-30 评审补充）

**问题**：初版把检测视角默认成「境内」——删掉浏览器直连后只看「上海 + 海外探针」。对海外用户和在境内开代理的用户，这会带来两类退化：

1. **标签对他们没意义**：google.com 这类站会被标成「境内无法直连」，而他们关心的是自己能不能打开，不是大陆网络能不能打开。
2. **会出现误判**：现行规则里，上海探测失败时，只要本机能连上就救回「可用」；删掉直连后只剩海外探针一路补救。探针跑在 Cloudflare 边缘，不少站点会对 Cloudflare 出口的请求做挑战、拒绝或超时，此时会落到「连接失败 → 死链」（虽有重试与 7 天历史软化兜底，但仍比现在差）。

根子在于：对海外与代理用户来说，**真正该参考的是他们自己的网络**。修正如下两条，都不需要 `connect-src` 放行任意主机。

#### 3.5.1 检测视角设置（`perspective: 'cn' | 'global'`）

- 设置 → 死链检测里新增「检测视角」：**境内**（默认用于大陆网络）/ **境外或使用代理**。
- 默认值自动推断：`Intl.DateTimeFormat().resolvedOptions().timeZone` 属于 `Asia/Shanghai`、`Asia/Urumqi`（大陆时区）**且** `navigator.language` 以 `zh` 开头 → `cn`；否则 `global`。推断只是默认，用户可手动覆盖（例如在境内开全局代理的人选「境外」）。
- **设备级**设置（取决于这台设备当前的网络），存 localStorage `lv_deadLinkPerspective`，**不进** `ACCOUNT_SCOPED_KEYS`、不同步。
- 取代原 `detectRestrictedNetwork()`（直连 gstatic 推断墙内墙外）——那个探测本身就是一次浏览器直连第三方，且代理配置 / 抖动都会让它判错。
- 视角只影响「上海失败时怎么取舍证据」，上海已拿到明确状态码的情况两种视角结论一致（见 §3.6）。

#### 3.5.2 本机「能打开」正面证据：`<img>` 加载 favicon

- 与 check-link 调用并行，浏览器 `new Image()` 加载 `<书签 origin>/favicon.ico`（`referrerPolicy = 'no-referrer'`，超时 4s，只对上海失败 / 判死的结果才等它）。
- **只采信成功**：`onload` → `localAlive = true`（本机网络确实能连上该站点并拿到一张图）。`onerror` / 超时**不当作证据**——很多站点没有 `/favicon.ico` 或返回 HTML，失败什么也说明不了。
- 走的是 `img-src https:`（本来就放行，用于 favicon 与组图），**不占 `connect-src`**，不影响 C 的收窄目标。
- 它只能把「死链 / 不确定」救回「可用」，永远不能把任何结论推向「死链」，因此即使信号稀疏也不会引入新的误判。
- 隐私口径与现在的 `checkDirect` 相同（目标站能看到用户 IP；不带 Referer）。
- ⚠️ 约束：§5.5 将来若收窄 `img-src`，这条信号会随之失效，届时必须先有替代方案再动 `img-src`。

### 3.6 决策规则表改造

`DecisionContext` 去掉 `localReachable` / `localNetwork` / `restrictedNetwork`，加入 `overseas`、`localAlive`（只可能为 true / 未知）、`perspective`。规则（自上而下首个命中）：

| id | 条件 | 结论 |
|---|---|---|
| `client.offline` | 本机离线 / 调用失败 | inconclusive · offline |
| `service.busy` | 429 / 503 | inconclusive · service_busy |
| `intranet` | 内网主机 | inconclusive · intranet |
| `edge.dns_not_found` | 上海 NXDOMAIN | dead · dns_not_found（不变） |
| `edge.ok.alive` | 上海 ok + 2xx/3xx | alive |
| `edge.ok.dead` | 上海 ok + 404/410 | dead（不变，仍过历史软化） |
| `edge.ok.unknown` | 上海 ok + 401/403/429/5xx | inconclusive · edge_unknown |
| `edge.fail.local_alive` | 上海失败 + 本机 favicon 加载成功 | **alive**（两种视角都成立：用户自己能打开） |
| `edge.fail.global.overseas_alive` | 上海失败 + **境外视角** + 海外 2xx/3xx | **alive** |
| `edge.fail.cn.overseas_alive` | 上海失败 + **境内视角** + 海外 2xx/3xx | **gfw**（境内无法直连） |
| `edge.fail.overseas_dead` | 上海失败 + 海外 dns_nxdomain | dead · dns_not_found |
| `edge.fail.global.unknown` | 上海失败 + **境外视角** + 海外 error/timeout/403/5xx | inconclusive · no_overseas（**不落死链标**：境外用户的主视角缺失时，上海失败不足以判死） |
| `edge.fail.cn.gfw_list` | 上海失败 + **境内视角** + 海外不可用 + 命中被墙名单 | gfw（降级先验） |
| `edge.fail` | 其余上海失败（境内视角） | dead · connect_err / timeout（进重试，过历史软化） |
| `ssrf` | ssrf_reject / redirect_denied | inconclusive · ssrf（不变） |

注意 `edge.fail.overseas_dead` 只认海外 **NXDOMAIN**，海外 404 仍不改判（沿用 `useDeadLinkChecker.ts:510` 的既有结论）。

**行为与现状对照**（目标：海外 / 代理用户不比现在差）：

| 场景 | 现在 | 境外视角（新） | 境内视角（新） |
|---|---|---|---|
| 被墙站（google.com），用户开代理 / 在海外 | alive（本机直连通） | alive（海外通，或 favicon 通） | gfw「境内无法直连」——此时用户应切到境外视角 |
| 站点屏蔽 Cloudflare 出口，上海也连不上，用户能打开 | alive（本机直连通） | alive（favicon 通时）/ 否则 inconclusive，不落标 | alive（favicon 通时）/ 否则 dead 并进重试与软化 |
| 站点真的没了（NXDOMAIN） | dead | dead | dead |
| 站点 404 | dead（两端确认） | dead | dead |

「境外视角 + 海外探针不可用」这一格刻意保守成 inconclusive：对境外用户，上海视角失败本就不说明问题。「被墙」标签文案改为「境内无法直连」，以免被理解为「打不开」。

### 3.7 成本

- 服务端外呼次数**不变**（现在每条也都调 check-link）；海外复核从浏览器挪到服务端，每次多一次云函数出网（约 1 KB），按现有 5~15% 触发率可忽略。
- 云函数平均执行时长上升（串行等海外 ≤ 4.5s）：仅对上海失败那部分请求生效；若资源点吃紧，可把海外复核拆成 `check-link?action=overseas` 二次调用（仍是同源，不影响 CSP）。

---

## 4. 方案 B：无可信 IP 下的准入与配额体系

### 4.1 原则

1. **IP 不是身份**。CloudBase 网关不回填可信客户端 IP（2026-10-30 实测），`x-real-ip` / `X-Forwarded-For` 全部可伪造。IP **不得作为任何桶的唯一键**。
   但它对「不伪造请求头的正常用户」仍是有效的产品限额（如匿名每天 1 次视频解析）。所以匿名请求是**通行证与 IP 层叠加**，不是二选一（2026-11-30 实施中修正）：正常用户照常被 IP 日额度限住；伪造 IP 的人绕得过 IP 层，绕不过每张通行证的算力成本。若改成「有通行证就跳过 IP 层」，前端又会在通行证用完时自动续领，正常匿名用户的额度就会悄悄变成无限。
2. **身份必须有获取成本**。能拿到新额度的只有三种身份，各自有成本：登录 uid（邮箱验证码注册）、匿名通行证（PoW 算力）、无（只能用匿名共享池）。
3. **全局桶按身份分池**。匿名池、登录池、PRO 池互不挤占；匿名刷量的爆炸半径 = 匿名池。
4. **fail-closed 不变**。任何 RPC 错误 → 503，不放行（沿用 `consume_rate_limit` 只认显式 `true` 的约定）。
5. **最后一道是钱**。每个会产生外呼/模型成本的函数有全局日预算，触顶熔断并告警，与身份无关。

### 4.2 身份分层

| 层 | 识别方式 | 获取成本 | 计量主键 |
|---|---|---|---|
| **T2 PRO** | Bearer token 验签 + `resolve_entitlement` | 付费 | `uid` |
| **T1 登录免费** | Bearer token 验签 | 邮箱验证码注册（CloudBase `signUp` 强制 OTP） | `uid` |
| **T0+ 匿名通行证** | `X-Ulink-Pass` 头，HMAC 签名 | 一次 PoW（动态难度） | `pass.sid` |
| **T0 裸匿名** | 无 | 无 | 只进「裸匿名共享池」（极小，或直接要求 PoW） |

**带了 Bearer 但验签失败 → 401**，绝不静默降级为匿名（各函数已统一此口径，保留）。

### 4.3 PoW 通行证协议

复用 `send-feedback/pow.js` 与 `src/lib/pow.ts` 的挑战/解题实现（已对拍单测），在其上加一层「通行证」，把「每次提交都解题」变成「解一次题换一段时间的额度」：

```
1) GET  /account?action=pass_challenge&scope=<check-link|extract-video|...>
   ← { challenge, difficulty, exp, jti, signature }        # 难度由服务端按负载决定（§4.3.1）

2) 浏览器在 Web Worker 里解题（pow.ts，Worker 同源打包，worker-src 'self' 已允许）

3) POST /account?action=pass_redeem  { ...challenge, nonce }
   服务端：verifyPowSolution → consume_rate_limit('pow-jti:'+jti, 1, ttl)（一次性防重放）
   ← { pass: base64url(payload) + '.' + hmac }
      payload = { sid: rand128, scope, iat, exp: iat+30min, q: <本通行证额度> }

4) 之后请求带 X-Ulink-Pass；函数侧 verifyPass()：签名 → 未过期 → scope 匹配
   → consume_rate_limit(`pass:${scope}:${sid}`, q, 1800)
```

- 签名密钥 `ABUSE_PASS_SECRET`：**所有函数共享同一密钥**（通行证要跨函数验），只放云函数环境变量；轮换时支持 `ABUSE_PASS_SECRET_PREV` 双密钥验签 30 分钟。
- 通行证不落 localStorage（防跨账号串用、也无需加入 `ACCOUNT_SCOPED_KEYS`），只存内存 + sessionStorage；登录后立即弃用。
- `scope` 防止「为便宜接口解的题」拿去刷昂贵接口；每个 scope 的 `q` 与 TTL 在 `abuse-guard` 配置表里集中定义。

#### 4.3.1 动态难度

难度 = `base + f(匿名池当前分钟使用率)`：

| 匿名池使用率 | 难度（bit） | 浏览器期望耗时 |
|---|---|---|
| < 30% | 14 | ~0.1s |
| 30–70% | 17 | ~0.6s |
| 70–90% | 19 | ~2.5s |
| > 90% | 21 | ~10s（并提示「当前访问量较大」） |

使用率读 `rate_limit_counters` 的匿名池键（一次额外 RPC，只在签发挑战时）。上限 22 与 `pow.js` 的 `MAX_DIFFICULTY` 一致。

### 4.4 准入管线（`admit()`，所有函数同一顺序）

```
admit(req, { fn, cost = 1, allowAnon, anonPassRequired }):
  0. Origin 白名单（浏览器请求；无 Origin 的服务端调用另走签名，如 §3.3）
  1. 身份解析：Bearer → uid（失败即 401）｜ X-Ulink-Pass → sid（失败即 428+新挑战）｜ 无
  2. 若无身份：
       allowAnon=false            → 401 login_required
       anonPassRequired=true      → 428 pow_required + challenge
       否则                        → 进裸匿名共享池（极小）
  3. 分池全局桶（按身份层）：  `${fn}:global:${tier}`        ← 匿名池耗尽只影响匿名
  4. 个人分钟桶：            `${fn}:${tier}:${uid|sid}`
  5. 业务额度（日/月）：      consume_daily_feature_quota 等（仅 uid；sid 用通行证 q）
  6. 全局日预算（与身份无关）：`${fn}:budget:${yyyy-mm-dd}`  按 cost 扣，触顶 503 busy + 告警
  → { ok, tier, key, weakIpHash }  或  { status, error, challenge? }
```

与现状的关键差异：**第 3 步按 tier 分池且在第 1 步鉴权之后**（修 P-2）；第 6 步是唯一与身份无关的桶，它的阈值按「愿意为这个函数一天最多花多少钱」设，远高于正常峰值，只防灾难。

`consume_rate_limit` 只支持 `+1`，`cost > 1` 的预算扣减需要新 RPC `consume_rate_limit_n(p_key, p_n, p_limit, p_window_secs)`（迁移新增，`service_role` only，语义同原函数）。

### 4.5 统一错误契约

| HTTP | `error` | 前端行为（abuseGate） |
|---|---|---|
| 401 | `login_required` / `invalid_token` | 弹登录（invalid_token 先刷新会话重试一次） |
| 428 | `pow_required`（附 `pow` 挑战） | Worker 解题 → 换通行证 → 原请求重试一次 |
| 429 | `rate_limited` / `*_daily_exceeded` | 带 `Retry-After`；批量任务降速/暂停；日额度类展示升级引导 |
| 503 | `quota_unavailable` / `budget_exhausted` | 不重试，toast「服务繁忙」 |

现有各函数的 429 body 字段（`limit`、`message`）保留，前端已有的提示文案不受影响。

### 4.6 共享真源与派生

- 新增 `cloudbase/_shared/abuse-guard.ts`：`admit()`、`issuePassChallenge()`、`redeemPass()`、`verifyPass()`、`weakIpHash()`、函数配置表 `ABUSE_POLICY`；PoW 原语从 `send-feedback/pow.js` 上移为 `cloudbase/_shared/pow.ts`（send-feedback 改为引用派生件）。
- `scripts/build-fn-assets.mjs` 增加派生项：`abuse-guard.ts` → 各接入函数目录 `abuse-guard.js`（与 `ssrf-guard` / `cb-auth` 同模式），CI 校验派生件与真源一致。
- 删除各函数内的 `clientIp()` 副本（P-7）。
- 单测放 `src/__tests__/` 下对真源测试（与 ssrf-guard 53 个用例同模式）：分池隔离、bearer 失败不降级、通行证 scope 越权、jti 重放、过期、双密钥轮换、RPC 错误 fail-closed、`cost` 预算。

### 4.7 前端 `src/lib/abuseGate.ts`

- 包住 `invokeCbFunction` 与各处直接 `fetch(endpoint)`：统一注入 Bearer / `X-Ulink-Pass`，统一处理 §4.5 契约。
- 通行证按 scope 缓存在内存；同一 scope 的并发 428 合并为一次解题（in-flight 去重，参考 `_baselineInflight` 模式）。
- 解题放 Web Worker（`src/workers/pow.worker.ts`，Vite `new Worker(new URL(...), { type: 'module' })` 同源打包），主线程不卡；Worker 不可用时回退主线程分片计算（`requestIdleCallback`）。
- `send-feedback` 现有「每次提交解题」流程迁到 abuseGate 后语义不变（scope=`feedback`，`q=1`，即一次一题）。

### 4.8 各函数目标策略

| 函数 | 现状（身份 / 桶） | 目标 |
|---|---|---|
| **check-link** | 匿名可用；全局桶在鉴权前（P-2）；匿名日额度按伪 IP | manual：T1/T2 按 uid 日额度；T0 必须通行证（scope `check-link`，q=20/30min）；auto：仅 T2；海外复核内聚（§3.3）；预算 cost=1/2 |
| **extract-video** | 匿名可用；已有与 IP 无关的全局与匿名日额度 | 匿名改通行证；保留 `EXTRACT_VIDEO_ANON_GLOBAL_DAILY` 作为匿名池日上限；deep 仅 uid（不变） |
| **mimo-chat** | 匿名走 IP 桶 + 匿名全局 120/min | **待决策 D-3**：AI 已是 PRO 专属 + uid 试用额度，建议匿名直接 401（`allowAnon=false`），消除整条匿名通道 |
| **ai-api** | 全局桶在鉴权前；匿名共享 10/min | 同 mimo-chat 口径（D-3）；若保留匿名则改通行证 |
| **jina-proxy** | 已强制登录 + uid + 全局 | 全局桶改为 `global:authed`；加预算 |
| **send-feedback** | 每次提交 PoW；全局小时上限 | 迁到 abuse-guard（scope `feedback`，q=1），行为不变 |
| **report-error** | 只用全局固定桶 + DB 熔断 | **不加 PoW**（错误上报必须零摩擦）；拆 `global:authed` / `global:anon` 两池，登录用户的报错不被匿名噪音挤掉 |
| **share-ssr 验密** | (gid, 伪IP) + gid 全局 30/10min（P-4） | (gid, 通行证 sid) 10 次；gid 全局桶耗尽后**不再硬 429**，改为要求更高难度 PoW（每次尝试一题，难度随失败次数递增，上限 22）——真实访客多等几秒，爆破成本指数上升；share-ssr 页内脚本 `share-render-client` 加解题逻辑 |
| **pay / redeem / account / share-admin** | 已强制登录，按 uid（pay 已去 IP） | 接入 admit 统一分池与契约；redeem 兑换码爆破加 `redeem:global:authed` 与 uid 失败计数（失败 5 次锁 30 分钟） |
| **share-ssr 页面渲染 / 统计** | 公开 | 不设门槛（SEO 与社交爬虫）；统计已不存 IP，不变 |

### 4.9 攻击模型与残余风险

| 攻击 | 现状结果 | 新体系结果 | 残余 |
|---|---|---|---|
| 换 XFF 刷匿名额度 | 每个伪 IP 一个新桶，直到撞上全局桶 | XFF 无效；新额度只能靠解题，每张通行证需 ~0.1–10s CPU | 有算力者可批量解题 → 被匿名池全局上限 + 动态难度兜住 |
| 刷满全局桶 DoS 全站 | check-link / ai-api 登录用户一起 429 | 只能耗尽匿名池 | 匿名用户受影响（可接受，且难度会升高） |
| 批量注册账号 | 每号拿完整免费额度 | 同左，但 `global:authed` 与日预算封顶 | 依赖 CloudBase 注册的邮箱 OTP 成本；必要时开注册图形验证码 |
| 通行证复用/转售 | — | scope + 30min TTL + sid 额度 q；可多端并发用但总额不变 | 可接受 |
| 公开调用海外探针 | 只需伪造 Origin | 必须有 HMAC 签名 | 密钥泄露 → 轮换 |
| 分享密码在线爆破 | gid 30 次/10 分钟上限，但可锁死分享 | 爆破成本指数上升，不锁死真实访客 | 弱密码仍可被慢速猜中 → 分享设密时提示强度 |
| 预算耗尽式攻击 | 无此层 | 触顶 503 + 告警 | 攻击期间该函数对所有人不可用（有意：钱比可用性更硬） |

---

## 5. 方案 C：CSP 收窄

### 5.1 目标策略

```
connect-src 'self' https://ulink.ren <CloudBase SDK 主机清单，§5.2 实测>
            [降级时加：https://ulink-probe.pages.dev]
```

`'self'` 已覆盖 `https://ulink.ren`（入口即该域）；扩展侧栏 iframe 内页面同样是 `ulink.ren` 源，不受影响。dev CSP（`headersPlugin` 里的 `devCSP`）保留 `ws: wss:` 给 HMR，但同样去掉 `https:`，让本地开发尽早暴露漏网的直连。

### 5.2 CloudBase SDK 主机必须实测，不能猜

SDK v3 的 auth / rdb / storage / 验证码图片 / token 刷新可能各走不同主机（已知 `<envId>.api.tcloudbasegateway.com`，可能还有 `*.tcloudbaseapp.com`、`tcb-api.tencentcloudapi.com` 等）。方法：

1. Playwright 跑 `e2e/` 中的真实登录 + 同步 + 上传 + 支付流程（prod 模式 `LV_E2E_PROD=1` 打真环境的只读冒烟），`page.on('request')` 收集所有非同源 host。
2. 结果写进 `src/config/urls.ts` 的 `CSP_CONNECT_HOSTS` 常量，`vite.config.ts` 从这里生成 CSP（单一真源，替代四处手抄）。
3. 新增单测：扫描 `src/` 中所有 `fetch(`/SDK 调用点的目标 host，断言属于 `CSP_CONNECT_HOSTS ∪ 同源`（防回归：以后谁再加浏览器直连第三方，CI 直接红）。

### 5.3 灰度：Report-Only + 页内遥测

meta CSP 不支持 Report-Only 与 report-uri（P-5），灰度分两条腿：

- **网关头**：CloudBase「自定义域名 → Headers 设置」添加 `Content-Security-Policy-Report-Only: <目标策略>; report-uri https://ulink.ren/report-error?kind=csp`，动作**「仅不存在时添加」**（同 frame-ancestors 的教训：「覆盖」会抹掉 share-ssr 自带的严格 CSP）。
- **页内监听**：`main.ts` 注册 `document.addEventListener('securitypolicyviolation', …)`，把 `violatedDirective / blockedURI(只取 origin) / sourceFile` 经 `errorReporter` 上报（复用 5s 节流与含密过滤；blockedURI 只留 origin，**不得上报完整书签 URL**——那是用户隐私）。这条在正式切换后也保留，长期充当回归报警。
- `report-error` 增加 `kind=csp` 分支：只接受 CSP 报告 JSON 形状，落 `error_logs` 的 `component='csp'`。

观察期 7 天，`blockedURI` 只出现已知可忽略项后才切 enforce。

### 5.4 切换时必须同步修改的位置

| 位置 | 改动 |
|---|---|
| `vite.config.ts` `securityHeaders` + `devCSP` | 生成自 `CSP_CONNECT_HOSTS`；删 SEC-05 「勿收紧」注释，改为指向本文 |
| `public/privacy.html` / `terms.html` / `extension-guide.html` | 这三页手写 meta CSP（不经 `securityMetaPlugin`），同步收窄；**建议改为构建期注入**消除手抄 |
| `public/_headers`（已退役的 CF 配置） | 同步或删除，避免误导 |
| `cloudbase/functions/edge-headers` | 源码同步（不在入口路径，不部署） |
| `scripts/check-prod-version.mjs`（`npm run check:prod`） | 增加断言：线上 `/app` meta CSP 的 connect-src **不含** `https:` 通配 |
| `CLAUDE.md` / `AGENTS.md`「CSP / 安全头」段 | 改写「有意放宽、勿私自收紧」为新口径 |
| `docs/compliance/*` | 若对外文件描述了 CSP 细节则同步 |

### 5.5 后续：img-src

`img-src https:` 的消费者是第三方 favicon（`api.xinac.net`）、组图片（CloudBase 存储）与笔记里的外链图片。若要再收：favicon 走同源代理（云函数 + 长缓存，同时消除「每个书签域名都发给第三方」的隐私问题，见 `urls.ts` 注释），笔记外链图片改为「点击加载」。工作量与本设计相当，**单独立项**，不在本次范围。

**2026-12-08 收益 / 成本建模见 `docs/CSP_IMG_SRC_MODEL_20261208.md`**，结论是暂不收窄，理由有三：
- 收窄后 WebRTC / DNS 预解析两条静默外泄通道仍不受 CSP 约束；
- 收窄会让 §3.5.2 的 favicon 正面证据失效，与 D-2 冲突；
- 自填图标 URL 无法白名单。

favicon 同源代理改按隐私理由单独评估；先上「Report-Only + 按类别聚合」的测量。同文第七节记录的 `media-src` 缺口（`blob:` 视频被拦）已于同日修复：生产与 dev CSP 都加了 `media-src 'self' blob:`。

---

## 6. 不做什么、为什么

- **不把 IP 换成「设备指纹」**：可伪造程度与 IP 相同，还引入隐私合规负担。
- **不对 report-error 加 PoW**：错误上报失败无人知晓，摩擦的代价大于收益；它的成本已被 DB 熔断兜住。
- **不保留 `fetch` 形式的「本机直连」**：只要浏览器里还有一处 `fetch` 任意 URL，connect-src 就收不了；P-1 也说明它在生产里本就几乎不可用于内网。它对公网的价值（证明「用户自己能打开」）**并没有被海外复核完全覆盖**——海外用户、代理用户、屏蔽 Cloudflare 出口的站点都依赖它——所以改由不占 connect-src 的 `<img>` favicon 正面证据加检测视角设置承接（§3.5），而不是直接删掉。

---

## 7. 实施路线（每阶段可独立上线/回滚）

| 阶段 | 内容 | 验证 | 回滚 |
|---|---|---|---|
| **P0 独立修复** | ① 内网书签改「不检测」（P-1）② check-link / ai-api 全局桶挪到鉴权后并按 authed/anon 分池（P-2 最小修）③ 实测上海云函数 → `ulink-probe.pages.dev` 成功率/P95 | 单测（deadLinkChecker、check-link 分池）；云函数日志统计 1 天 | 单文件 revert；函数回滚上一版本 |
| **P1 abuse-guard 真源** | `_shared/abuse-guard.ts` + `_shared/pow.ts` + `consume_rate_limit_n` 迁移 + `account` 的 `pass_challenge/pass_redeem` + 前端 `abuseGate` + PoW Worker；先接 send-feedback（行为不变）验证管线 | 真源单测；e2e 反馈提交；`cloudbaseSession` 登录用例不受影响 | 函数未接入即无影响 |
| **P2 函数逐个接入** | 顺序：check-link → extract-video → share-ssr 验密 → ai-api/mimo-chat（按 D-3）→ jina-proxy / report-error / pay / redeem；每接一个删一个 `clientIp()` | 每个函数：伪造 XFF 不得到新额度（脚本化复测 VIDEO_DEEP_EXTRACT §8 的实测步骤）；匿名刷满匿名池时登录用户仍 200 | 函数级回滚 |
| **P3 死链服务端化** | **上线前置条件**：P0 影子测量满足 §7.1 的两项阈值（可达率与探针失败率）。check-link 内聚海外复核（或票据降级）；探针改 HMAC 并保留 Origin 兼容 2 周；前端删除直连/基线/境外探测，**新增检测视角设置与 `<img>` favicon 正面证据（§3.5）**，新规则表 §3.6；「被墙」文案改「境内无法直连」 | `deadLinkDecision` 规则表单测全量重写，§3.6 对照表每一格一条用例；手测（境内直连 + 开代理 + 海外机器各一遍）：被墙站在境外视角判 alive、境内视角判 gfw；屏蔽 CF 的站 favicon 通时判 alive；NXDOMAIN 判死；离线判 offline | 前端 revert；check-link 的 `overseas` 字段前端忽略即兼容 |
| **P4 CSP Report-Only** | `CSP_CONNECT_HOSTS` 真源 + e2e 收集 + 单测防回归；网关 Report-Only 头；页内 `securitypolicyviolation` 上报；report-error `kind=csp` | 观察 7 天 csp 日志 | 删网关头 |
| **P5 CSP enforce** | 改 meta CSP + 三个静态页 + check:prod 断言 + 文档；探针删 Origin 通道 | `npm run check:prod`；e2e 全绿（CI `failOnFlakyTests`） | revert 一次构建 |

P0 的三项互不依赖、风险最低，建议立即排期；P1→P5 严格顺序。

### 7.1 P0 实施记录（2026-11-30，代码完成、未部署）

| 项 | 改动 | 测试 |
|---|---|---|
| ① 内网不检测（P-1） | `deadLinkDecision.ts`：`intranet.reachable` / `intranet.dead` 合并为 `intranet` 规则 → inconclusive · `intranet`（新 reason）；`useDeadLinkChecker.ts`：新增 `isIntranetUrl()`，`checkUrl` 对内网直接返回、不发任何请求；`checkAll` 排除内网书签并**清掉存量误标**（`dead-link` / `gfw-blocked`）；`checkOne` 对内网同样抹标；`intranet` 进 `NON_RETRYABLE` | `deadLinkRules` / `deadLinkChecker` 新增用例；`audit-fixes-batch-12` 旧断言（内网可达 → alive）按新语义改写 |
| ② 分池全局桶（P-2） | 新真源 `cloudbase/_shared/tier-gate.ts`（`resolveIdentity` / `consumeBuckets` / `rpcConsume`），派生到 check-link、ai-api。顺序改为：**离线验签**（不走 userinfo）→ 验不过的 Bearer 先扣 `<fn>:global:unverified` 再在线兜底 → 分池全局桶 `<fn>:global[:scope]:authed\|anon` → 个人桶（登录按 uid，匿名仍弱 IP / 共享键）。check-link 无效令牌仍 401；ai-api 无效令牌仍按匿名（D-3 待定） | `src/__tests__/lib/tierGate.test.ts` |
| ②附 JWKS 强刷节流 | `cb-auth.ts`：kid 未命中的强制刷新 60s 内最多一次（伪造 kid 原本能让每个请求都多打一次网关，挪到限流之前会放大）；派生到全部 9 个用 cb-auth 的函数 | `cb-auth.test.ts` 新增节流用例 |
| ③ 海外探针实测 | check-link 新增「影子测量」：`OVERSEAS_SHADOW_PROBE_URL` + `OVERSEAS_SHADOW_RATE`（默认 0 关闭）。上海视角失败的请求按比例调一次探针，只打 `[check-link] overseas_shadow {reached,http,outcome,ms,domestic}` 日志，不改返回、不记目标 URL | 需部署后开启采样，统计 1 天 |

**新增环境变量（均有默认值，不配也能跑）**

| 函数 | 变量 | 默认 | 含义 |
|---|---|---|---|
| check-link | `CHECK_LINK_GLOBAL_PER_MIN` | 2400 | **登录池**全局上限（原含义是全体共用） |
| check-link | `CHECK_LINK_ANON_GLOBAL_PER_MIN` | 600 | 匿名池全局上限 |
| check-link | `CHECK_LINK_UNVERIFIED_PER_MIN` | 300 | 离线验签失败的 Bearer 池 |
| check-link | `OVERSEAS_SHADOW_PROBE_URL` / `OVERSEAS_SHADOW_RATE` | 空 / 0 | 影子测量开关 |
| ai-api | `AIAPI_GLOBAL_PER_MIN` | 600 | **登录池**全局上限（按 action） |
| ai-api | `AIAPI_ANON_GLOBAL_PER_MIN` | 120 | 匿名池全局上限（按 action） |
| ai-api | `AIAPI_USER_DAILY` | 1000 | 每账号每天合计上限（2026-12-29 起；先于全局日预算扣） |
| ai-api | `AIAPI_UNVERIFIED_PER_MIN` | 120 | 离线验签失败的 Bearer 池 |

**部署与回滚**：`node scripts/deploy-cloudbase-fn.mjs check-link` / `ai-api`（cb-auth 节流随其他函数下次部署生效，无需专门发）；前端 ① 随 CI 发版。回滚 = 函数回滚上一版本 / revert 前端提交。部署后复测：伪造 XFF + 无 token 刷 check-link 到匿名池上限，同时带合法 token 的请求仍 200。

**测量结论如何用**（两项阈值，P3 上线前必须都满足）：

1. **可达性**：日志 `reached=true` 占比 ≥ 98% 且 `ms` P95 < 3000 → D-1 选服务端；否则走 §3.3 的票据降级。
2. **探针有效率**：在 `reached=true` 的记录里，`outcome` 为 `error` / `timeout` 的占比（即探针对目标站点给不出明确结论，典型原因是站点屏蔽 Cloudflare 出口）≤ 15%。超过则说明海外视角不足以替代本机直连，P3 前要先评估 §3.5.2 favicon 信号的命中率（可在 P3 前单独加影子统计），或换 / 增加海外探针出口。

测完把 `OVERSEAS_SHADOW_RATE` 置 0。

**怎么取数（2026-12-01 起）**：本环境函数日志进不了可检索的日志服务（`tcb logs search` 恒为 0 条），所以 check-link 同时把每条样本按天计入 `private.rate_limit_counters`，键为 `shadow:<上海日期>:<维度>:<值>`（`total` / `reached:0|1` / `outcome:<alive|dead|error|timeout|err-*>` / `ms:<lt1000|lt2000|lt3000|ge3000>` / `domestic:<上海侧结果>`），保留 8 天，不存 URL。汇总：

```sql
select split_part(key, ':', 2) as day, split_part(key, ':', 3) as dim, split_part(key, ':', 4) as val, count
  from private.rate_limit_counters where key like 'shadow:%' order by 1, 2, 3;
```

阈值 1 = `reached:1 / total`；阈值 2 = `(outcome:error + outcome:timeout) / reached:1`；耗时看 `ms:*` 分布（`ge3000` 占比即超过 3 秒的比例）。

---

### 7.2 P1 实施记录（2026-11-30，代码完成、未部署）

| 项 | 改动 |
|---|---|
| PoW 原语真源 | `cloudbase/_shared/pow.ts`（自 `send-feedback/pow.js` 原样上移，逻辑不变）；`send-feedback/pow.js` 改为派生件，send-feedback 行为不变 |
| 通行证真源 | `cloudbase/_shared/abuse-guard.ts`：`ABUSE_POLICY`（check-link q=20/30min、extract-video q=5/30min、share-pass q=10/10min）、动态难度 `pickDifficulty`（按每分钟签发量逐级 14→17→19→21，只用 `consume_rate_limit` 实现）、`issuePassChallenge` / `redeemPass`（jti 一次性）/ `mintPass` / `verifyPass` / `consumePass`。挑战与通行证用按 scope 派生的不同 HMAC 密钥，跨 scope 不可用 |
| 签发端点 | `account` 云函数新增 `pass_challenge` / `pass_redeem`（无需登录）；未配置 `ABUSE_PASS_SECRET`（≥32 字符）→ 503 `pass_unavailable` |
| 前端 | `src/lib/abuseGate.ts`：`acquirePass`（缓存 + 并发合并）、`withAbusePass`（428 / `pass_*` 时换新重试一次）、`clearAbusePasses`（auth store 在身份变化时调用）；`src/lib/pow.worker.ts` 解题 Worker（无 Worker 时回落主线程）；`invokeCbFunction` 新增 `headers` 选项 |
| 测试 | `abuseGuard.test.ts`（兑换、防重放、scope 隔离、篡改、过期、密钥轮换、动态难度、fail-closed）、`abuseGate.test.ts`（桩接真实服务端逻辑的端到端：取证、并发合并、428 重试、额度用完换新） |

**与原计划的差异**：
- **还没有任何业务函数接入**——P1 只交付「能签发、能验、前端能取」的底座，行为零变化；第一个接入方（check-link）放 P2，同时做匿名个人桶从 IP 哈希换成通行证 sid。
- send-feedback 仍是「每次提交解一题」，未改用通行证（scope `feedback` 推迟到 P2 评估，现状已足够）。
- `consume_rate_limit_n` 迁移推迟到 P2 做全局日预算时再加（P1 用不到 cost>1）。

**部署**：给 `account` 配环境变量 `ABUSE_PASS_SECRET`（随机 ≥32 字符，只放云函数环境变量），然后 `node scripts/deploy-cloudbase-fn.mjs account`；send-feedback 的 pow.js 内容未变，可随下次部署。P2 接入函数时，该函数也要配**同一个** `ABUSE_PASS_SECRET`，且 CORS 的 `Access-Control-Allow-Headers` 要加 `X-Ulink-Pass`（check-link 的 `buildCorsHeaders` 与 http-kit 默认头都还没有）。

### 7.3 P2 实施记录：check-link、extract-video 接入匿名通行证（2026-11-30，代码完成、未部署）

- `abuse-guard.ts` 新增 `readAnonPassMode` / `admitAnonPass`：函数侧匿名准入的纯函数，开关三档——
  `off`（忽略通行证）/ `optional`（**默认**：带了就验并扣通行证额度，没带也放行）/ `required`（没带一律 428）。
  带了无效通行证即使在 optional 下也回 428 `pass_invalid`，不静默降级。
- **叠加而非替代**（见 §4.1 第 1 条）：匿名请求依次过「匿名池全局桶 → 通行证（按 sid 计 q）→ 弱 IP 哈希分钟桶 → 原有匿名日额度」。
  通行证只额外加算力成本，原有的 IP 分钟桶与匿名日额度一个不少。
- **check-link**：新环境变量 `CHECK_LINK_ANON_PASS`（默认 optional）。
- **extract-video**：同时补上 P-2——全局分钟桶挪到验签之后并分池（`EXTRACT_VIDEO_RATE_LIMIT_GLOBAL_PER_MIN` 现为登录池；新增 `EXTRACT_VIDEO_ANON_GLOBAL_PER_MIN`=300、`EXTRACT_VIDEO_UNVERIFIED_PER_MIN`=120），登录用户分钟桶改按 uid；
  通行证只对同步解析计额（深度解析必须登录，不白扣）；新环境变量 `EXTRACT_VIDEO_ANON_PASS`（默认 optional）；匿名全局日额度 `EXTRACT_VIDEO_ANON_GLOBAL_DAILY` 保留。
- 两个函数都要配与 account **同一个** `ABUSE_PASS_SECRET`。
- 共享 CORS（`ssrf-guard.ts` 的 `buildCorsHeaders`）允许头加 `x-ulink-pass`，派生到 check-link / extract-video / jina-proxy。
- 前端：死链检测（`useDeadLinkChecker.callEdgeFunction`）与视频解析（`videoExtract.fetchVideoExtractServer`）未登录时走 `withAbusePass`，登录用户不变。
- 测试：`admitAnonPass` 三档与各拒绝分支；死链检测、视频解析各一条端到端（428 → 领证解题 → 带头重试成功；登录用户不带通行证）。

**上线顺序（必须按此执行）**：
1. 部署 account（配 `ABUSE_PASS_SECRET`）、check-link、extract-video（同一密钥，`*_ANON_PASS` 不配 = optional）；
2. 前端随 CI 发版，等旧缓存过期（PWA 自动更新，观察 1~2 天）；
3. 复测：未登录检测正常；伪造 `X-Forwarded-For` 不再能拿到新额度（optional 下无通行证仍可，属预期）；
4. 把 `CHECK_LINK_ANON_PASS`、`EXTRACT_VIDEO_ANON_PASS` 切到 `required`。回滚 = 切回 optional，无需重新部署。

P2 余下：ai-api/mimo-chat（按 D-3）→ 其余函数，以及全局日预算（届时加 `consume_rate_limit_n` 迁移）。

### 7.4 上线记录与事故（2026-11-30）

- 23:27 合并 #105→#106→#107（merge commit），CI 发布前端 `2e2ea0c`。
- 从 worktree 部署 account / ai-api / check-link / extract-video 后，**四个函数全部无法启动**（网关 `x-cloudbase-upstream-status-code: 443`），约半小时后修复。
  原因：Windows `core.autocrlf=true` 让 worktree 里的 `scf_bootstrap` 是 CRLF，Linux 读到 `#!/bin/bash` 起不来；部署脚本只看 CLI 返回码，照常判定成功。
  修复：转 LF 后重新部署；PR #108 加 `.gitattributes`（`scf_bootstrap` / `*.sh` 固定 LF）与部署脚本上传前自动转 LF。
- 恢复后线上复测通过：领题（难度 14）→ 换证（q=20）→ 重放 409；check-link 无通行证 200（optional）、有效通行证 200、伪造通行证 428、伪造 Bearer 401；extract-video 伪造通行证 428；两函数 CORS 预检放行 `x-ulink-pass`；ai-api 正常。
- **教训**：部署后必须检查响应头 `x-cloudbase-upstream-status-code`，CLI 成功 ≠ 函数能启动。

### 7.5 P2 实施记录：share-ssr 分享密码门（P-4，2026-12-01，代码完成、未部署）

- **之前**：同一分享 30 次 / 10 分钟（与 IP 无关）用完后直接 429——攻击者用错误密码刷满就能让该分享 10 分钟内谁都打不开。
- **之后**（三层，均 fail-closed）：
  1. (gid, IP) 10 次 / 10 分钟：管住不伪造请求头的普通访客（不变）；
  2. gid 免费额度 30 次 / 10 分钟：用完后**不锁门**，返回 428 + 带解题脚本的密码门，每次提交须附 `share-pass` 通行证（一张试 3 次，`ABUSE_POLICY` 由 10 改 3）；
  3. gid 硬上限 300 次 / 10 分钟：只在通行证路径计数，兜底验密计算成本，达到才 429。
  未配置 `ABUSE_PASS_SECRET` 时退回旧行为（第 2 层用完即 429）。
- **页面端**：`functions/_lib/share-render-client.ts` 新增 `POW_SOLVER_JS`（ES5 SHA-256 + 前导零判定 + 分片解题）与 `PASS_GATE_JS`（提交时向同源 `/account` 领题 → 解题 → 换证 → 写入隐藏字段 `pass` → 原生提交），只随 428 密码门下发；文案在 `data-*` 属性里。分享页 CSP（`script-src 'self' 'unsafe-inline'`、`script-src-attr 'none'`、`connect-src 'self' …`）无需改动。无 JS 的访客在第 2 层用完时无法继续，页面文案会说明。
- 顺带：密码门各响应改用 `Cache-Control`（原小写键与 sendHtml 默认值重复下发两份）。
- **测试**：`views/share-pass-gate.test.ts`（ES5 SHA-256 与 node:crypto 对拍含中文 / emoji / 填充边界；解真实服务端挑战换证可验；两种密码门渲染）；`share-ssr-pass-gate.test.ts`（子进程真实启动：伪造 IP 刷满 30 次后 428、带通行证解锁、错 scope / 伪造 / 用满 3 次均 428）。
- **部署**：share-ssr 需配与 account 相同的 `ABUSE_PASS_SECRET`（部署脚本已注入），`node scripts/deploy-cloudbase-fn.mjs share-ssr`，部署后核对 `x-cloudbase-upstream-status-code`。

### 7.6 P3–P5 实施记录（2026-12-01）

**海外探针签名直连（P-3 / D-1 定为服务端）**
- 新真源 `functions/_lib/probe-sign.ts`（Web Crypto，CF 与 Node 共用）：`sig = HMAC-SHA256(PROBE_SHARED_SECRET, ts + "
" + url)`，±60s。
- 探针 `probe-core` 新增签名模式：配置即启用、不再接受 Origin 通道、不走按 IP 软限流；密钥缺失一律 403。Pages 薄壳读 `env.PROBE_SHARED_SECRET`，去掉 CORS 预检。
- check-link：上海视角失败（connect_error / timeout / gfw_blocked）时带签名问一次探针，结果随响应 `overseas` 下发；样本照旧按天计入 `shadow:` 计数（§7.1 的 SQL 仍可用）。新环境变量 `OVERSEAS_PROBE_URL`、`PROBE_SHARED_SECRET`（与 CF secret 同值）。

**死链判定内核重写（§3.5 / §3.6）**
- `deadLinkDecision.ts`：输入改为 `{ url, edge（含 overseas / failure）, localAlive, perspective, online }`，规则表按 §3.6 重写并新增 `inferPerspective`；`service_busy`、`no_overseas` 两个新 reason。
- `useDeadLinkChecker.ts`：删除 `checkDirect` / 网络基线 / 墙内探测 / 浏览器直连探针（及 `lv_deadLinkBaseline` 本地键，启动时清理）；新增检测视角（`lv_deadLinkPerspective`，设备级、不同步）与 `<img>` favicon 正面证据（只在上海失败时等，4s 超时，只采信成功）；check-link 调用改 30s 超时、区分网络失败（offline）与 429/503（service_busy）。
- 设置页新增「检测视角」（自动 / 境内网络 / 境外或使用代理）；「被墙」文案改为「境内无法直连」。
- `urls.ts` 删 `NETWORK_PROBE_URLS` / `CF_FN_BASE` / `OVERSEAS_PROBE_URL`，`.env.production` 删 `VITE_OVERSEAS_PROBE_URL`。
- 测试：`deadLinkRules.test.ts` 全量重写（每条规则可达 + §3.6 对照表逐格断言，含「gfw 只在境内视角产出」）；checker / branches / gfw-host-list 改用假 Image 与视角桩，并断言浏览器不再 fetch 书签 URL。

**CSP 收窄（P4/P5）**
- 白名单唯一真源 `src/config/cspSources.ts`；`build/plugins/securityHeaders.ts` 的生产与开发 CSP 都由它生成（开发另放行 HMR 的 ws）；三个静态页（privacy / terms / extension-guide）收窄为 `'self'`。
- 主机清单来自 `@cloudbase/js-sdk` 构建产物静态分析：`*.api.tcloudbasegateway.com`（网关）、`*.tcb-api.tencentcloudapi.com`（认证 / CLOUD_API）、存储直传 `*.myqcloud.com` / `*.tcb.qcloud.la`；云函数基址 `https://ulink.ren`、`https://*.ulink.ren`（e2e dev 用 test.ulink.ren）。
- **为什么没走 Report-Only 灰度**：生产 CSP 在 `<meta>` 里，meta 不支持 Report-Only 与 report-uri；网关 Report-Only 头需要控制台操作且只能覆盖部分入口。改为：白名单直接收紧 + 页内 `securitypolicyviolation` 遥测（`src/lib/cspTelemetry.ts` → error_logs，component=`csp`，只记源不记路径，同类每会话一次）兜底，漏掉的主机在错误日志里可见后补进白名单。存储直传（上传图片）主机未能登录实测，是最可能漏的一类。
- 守卫：`infra/csp-connect.test.ts`（无 `https:` 通配、无 no-cors、字面量 fetch 只指向白名单）。

**`clientIp()` 收口**：新真源 `cloudbase/_shared/weak-ip.ts`（`weakClientIp` / `weakIpHash`，与原副本逐位一致），extract-video / send-feedback / share-ssr 改用它；pay / redeem 删除未被调用的副本；mimo-chat 匿名已在入口拒绝，限流只按 uid，删除 IP 哈希与匿名全局桶；check-link 已于 #115 删除。

**全局日预算（D-5）**：新真源 `cloudbase/_shared/daily-budget.ts`，按「函数 + 北京时间日」计数，通过个人额度后、外呼前扣；触顶 503 `budget_exhausted`，每个函数每天第一次触顶往 error_logs 写一条 component=`budget` 告警。默认值（环境变量可覆盖，0 关闭）：check-link 50000、extract-video 3000、ai-api 5000、mimo-chat 5000、jina-proxy 3000——**按单用户上限的若干倍给得偏宽，等你按可承受成本调整**。

## 8. 待决策项

| 编号 | 问题 | 建议 |
|---|---|---|
| **D-1** | ~~海外复核放服务端还是浏览器持票直连~~ | **已定（2026-12-01）**：服务端签名直连（§7.6）。影子测量样本仅 2 条（均可达、<2s），按指示先上线，`shadow:` 计数继续积累以观察可用率 |
| **D-2** | ~~开代理的用户，「被墙站」从 alive 变 gfw，是否接受~~ | **已定（2026-11-30）**：不接受这种退化。改为检测视角设置（默认按时区 + 语言推断，可手动改）+ `<img>` favicon 正面证据，见 §3.5；境外视角下被墙站仍判 alive |
| **D-3** | ~~mimo-chat / ai-api 是否彻底关闭匿名通道~~ | **已定（2026-12-01）**：关闭。mimo-chat 匿名在入口即 401（此前 enforce 计费下本就 401，只是在扣限流之后）；ai-api 匿名 401 `login_required`、无效令牌 401 `invalid_token`，包括不调模型的 extract noAi（它同样是代用户外呼的抓取器）——代价：未登录用户添加书签时不再有服务端标题预填，退回本地规则 |
| **D-4** | ~~匿名用户是否还能用死链检测~~ | **已定（2026-12-01）**：不能。check-link 匿名 401 `login_required`，匿名通行证 / IP 桶 / 匿名日额度代码移除；前端设置页「检测死链」未登录时提示并打开登录框，composable 未登录不发请求。`check-link` 不再需要 `ABUSE_PASS_SECRET` |
| **D-5** | 各函数全局日预算阈值 | 原建议「近 30 天日峰值 × 5」在当前体量下不适用（2026-12-01 实查：check-link 30 天内 6 天有记录、日峰值 139，且表每书签只留 5 条会低估；AI 日峰值 2；extract-video 无调用记录表）——×5 会低于单个 PRO 用户的正常额度。**待你按可承受成本拍板具体数字** |

---

## 9. 验收清单

- [x] 生产 `/app` 的 CSP `connect-src` 不含 `https:` 通配（`npm run check:prod` 断言；2026-12-06 实测线上 `9ba58df` 全部安全头完整）
- [x] `src/` 中无任何浏览器直连第三方的 fetch（`infra/csp-connect.test.ts` 单测扫描通过）
- [x] 7 天 CSP 违规日志无未知自有/CloudBase host（见 §9.1 线上观测实录）
- [ ] 伪造 `X-Forwarded-For` / `X-Real-IP` 对任一函数都拿不到新额度（脚本复测记录附在本文）
- [ ] 匿名刷满匿名池期间，登录用户调用 check-link / extract-video 仍 200
- [ ] 海外探针无签名请求一律 403
- [ ] 内网书签不再被标死链；NXDOMAIN 判死链
- [ ] 被墙站：境内视角判「境内无法直连」，境外视角判可用；检测视角默认值按时区 + 语言推断且可手动改
- [ ] 海外 / 代理用户对比测试：§3.6 对照表各格结论不比现状差（境内直连、开代理、海外机器各测一遍）
- [ ] 分享验密在 gid 桶耗尽后仍可通过（需解题），爆破脚本吞吐随失败次数下降
- [x] `CLAUDE.md` / `AGENTS.md` / `build/plugins/securityHeaders.ts` 注释中「connect-src 有意放宽、勿收紧」的旧口径全部更新

### 9.1 线上观测复核（2026-12-06 只读实查）

- **版本与安全头（`npm run check:prod`）**：线上 `https://ulink.ren` 提交 `9ba58df` 与本地 HEAD 一致；`/`、`/app`、`/legal`、`/privacy.html`、`/terms.html`、`/extension-guide.html`、`/about`、`/s/*` 全部安全防护校验通过。
- **7 天 CSP 违规遥测（`public.error_logs` `component='csp'`，2026-12-02 ～ 12-06）**：共 59 条记录（同期无其他非 CSP 错误上报）；**未出现任何漏白名单的 CloudBase SDK / 对象存储 / 业务主机**。59 条明细：
  - `script-src ← eval`：46 条
  - `script-src-elem ← https://g.alicdn.com`：6 条（2026-12-04 集中出现）
  - `connect-src ← https://px.wpk.quark.cn`：6 条（Quark 浏览器注入遥测）
  - `connect-src ← https://track.uc.cn`：1 条（UC 浏览器注入遥测）
  上述均属浏览器内核/扩展注入行为，正常被现有 CSP 拦截，无需扩白名单。
  2026-12-30 起，夸克 / UC 里这三个注入来源不再上报（`cspTelemetry.ts`，拦截不变）；别的浏览器出现同样来源仍会上报。
- **海外探针影子计数（`private.rate_limit_counters` `shadow:%`）**：仅 `2026-12-01` 有 2 条样本（`total=2`、`reached:1=2`、`outcome:alive=2`、`domestic:connect_error=2`、`ms:lt1000=1`、`ms:lt2000=1`），12-02 ～ 12-06 无新影子样本。
- **全局日预算（`component='budget'` / `budget:%`）**：0 条告警、0 次触顶记录（当前默认阈值偏宽，仍待按 §8 D-5 结合成本拍板收紧）。
