# 文档索引（docs/README.md）

> 2026-10-31 建立，2026-12-25 补齐目录（各文档以表中「最后核实」为准）。
> 目的：让协作者与任何新接手的 agent 快速判断「哪份文档是现状、哪份是历史」，避免误入歧途。
> 状态口径：✅ 现状（生产正在运行） · 🕓 历史记录（仅供回溯） · 📋 规划/分析 · ⚖️ 法务/合规
> 每份文档请在自身顶部或本表标注「最后核实」日期；改动生产行为时同步更新对应文档。

---

与链的协作偏好、历史决定和待验证事项见 [Codex 长期记忆](agent-memory/README.md)。

## 1. 交付、架构与运维（✅ 现状）

| 文档 | 内容与核心结论 | 最后核实 |
|---|---|---|
| `AGENTS.md`（根） | **核心指引**：完整架构、15 个 HTTP 云函数 + maintenance、部署与测试约定，改动前必读 | 2026-12-06 |
| `CLAUDE.md`（根） | `AGENTS.md` 的精简版，两者同步维护 | 2026-12-06 |
| `docs/CLOUDBASE_MIGRATION.md` | CloudBase 迁移与操作手册（生产已切 CloudBase，文内"切解析前"属历史方案记录） | 2026-11-10 |
| `docs/AI_BACKEND_SPLIT.md` | AI 能力分布与端点迁入：CF Pages 退役，`/api/*` 迁入 CloudBase 云函数 `ai-api`（海外探针已改由 `check-link` 服务端签名直连） | 2026-12-06 |
| `docs/AI_TOKEN_AUDIT.md` | AI 上下文与 Token 审计：三链路瘦身 -35%～-41%、`turn-billing` 一次提问计次、`test:ai-eval` 31 条 Golden 评测 | 2026-11-30 |
| `probe-pages/README.md` | **海外探针**（死链第二视角）：端点 `ulink-probe.pages.dev/api/check-link`，经 CF 境外节点；现已改由 `check-link` 服务端 HMAC 签名调用 | 2026-12-06 |
| `docs/QUOTA_ENFORCEMENT.md` | 额度强制执行现状：AI 月度 3000 / 日 300 / 终身试用 10（2026-12-24 前注册的账号保底 30）、视频、死链（强制登录）、历史天数已在服务端强制；storage 为展示值 | 2026-12-06 |
| `docs/CSP_ANTIABUSE_DESIGN.md` | **✅ 现状（P0–P5 已完成上线）**：死链全量服务端化 + 海外探针 HMAC 直连 + 无可信 IP 防刷（身份分池、PoW 通行证、日预算熔断）→ CSP `connect-src` 收窄与违规遥测（SEC-05 / D9） | 2026-12-06 |
| `docs/CSP_IMG_SRC_MODEL_20261208.md` | **CSP `img-src https:` 收益/成本建模**（承接 CSP 设计 §5.5）：消费者清单、收窄后剩余外泄通道、favicon 同源代理量级公式；结论暂不收窄，先 Report-Only 按类别测量；附 `media-src` 缺口（blob 视频被拦，已修） | 2026-12-08 |
| `docs/HTTP_ENTRY_AUDIT_20261208.md` | **HTTP 入口层总账审计**：14 个云函数逐入口核对鉴权顺序 / CORS / 方法 / 体积 / 超时 / 扣退额，修复 H-01～H-14；闭环 DB_AUDIT F-10 残余与零点边界；真实 PG 17.11 并发压测（`npm run test:pg-stress`）。2026-12-15 已完成迁移 `000001`～`000007` 与 12 个云函数上线 | 2026-12-15 |
| `docs/DB_AUDIT_20261201.md` | **数据库总账审计**：92 迁移 PGlite 回放审计，修复 F-01～F-12，219 项契约/RLS 断言（`npm run test:db`）接入 CI | 2026-12-06 |
| `docs/OPEN_API.md` | **开放 API 与远程 MCP 使用/上线手册**：PAT 创建、`/kb-api/mcp` 与只读端点、PRO 额度与上线验收 | 2026-12-09 |
| `docs/MCP_OPEN_API_DESIGN.md` | **个人知识库 MCP Server / 开放 API 设计**：三层零知识边界（A/B/C 层）、云轨只读与本地轨路线图 | 2026-12-09 |
| `docs/VAULT_CLOUD_SYNC_DESIGN.md` | **私密空间加密 2.0**：本地静态加密 + 跨设备端到端加密增量同步设计及 P2 实现记录（`20261215000001`） | 2026-12-14 |
| `docs/SYNC_E2E_SCALE_AUDIT.md` | **万级规模 Sync × E2E × IDB 压测与容灾审计**：10k 书签压测、4 项丢数据/明文回归锁死 | 2026-12-06 |
| `docs/EXTENSION_ROADMAP.md` | **浏览器扩展路线图**：扩展定位、权限边界及 2.0～2.3.0 演进计划（2026-12-17 只发 Edge 2.3.0） | 2026-12-17 |
| `docs/EXTENSION_PASSWORD_FILL.md` | **扩展 2.3 密码代填安全协议**：使用路径、信任边界、拒绝条件与 Edge/Chrome/Firefox 发布顺序 | 2026-12-15 |
| `docs/PRICING.md` | 定价与额度口径（唯一真源是 `plans` 表，PRO 月付 ¥15 / 季付 ¥36 / 年付 ¥108；早期 ¥12/¥32 论证仅作历史记录） | 2026-12-06 |
| `docs/BILLING_OPS.md` | 计费运维（本机管理页 `npm run admin` / 套餐/订单/退款/迁移操作；`mimo-chat` 线上已实测 `enforce` 两段式计费） | 2026-11-10 |
| `docs/ADMIN_CONSOLE.md` | 线上管理后台（手机用，`admin-console` 云函数）：可做的操作、安全设计、上线步骤、紧急停用；已部署 | 2026-12-22 |
| `docs/SHARE_PASSWORD.md` | 分享访问密码实施与运维：最短 6 位、`share-admin` CORS fail-closed、票据 HMAC 绑定、三层 PoW 防爆破 | 2026-12-06 |
| `docs/TECH_DEBT.md` | **技术债唯一账本**：含已修/未修/决策、最新模块行数、`any` 盘点与依赖审计 | 2026-12-06 |
| `docs/BRAND.md` | **品牌视觉纪律**：四主题四色相是品牌签名，改配色/动效前必读 | 2026-10-31 |
| `docs/sync-e2e-governance.md` | 同步协议治理与分层 E2E（`useCloudSync` 编排、Playwright L0/L1/L2） | 2026-11-29 |

### 架构优化（2026-12-22 ～ 12-23，按顺序读）

文中的「未发布」指写作当时。

| 文档 | 内容 |
|---|---|
| `docs/ARCHITECTURE_AUDIT_20261222.md` | 架构审计与分阶段优化方案（总纲） |
| `docs/ARCHITECTURE_PHASES_0_2_20261222.md` | 阶段 0–2：操作耗时基线与实施记录 |
| `docs/ARCHITECTURE_PHASE_3_20261222.md` | 阶段 3：大库保存与云同步 |
| `docs/ARCHITECTURE_PHASE_4_20261223.md` | 阶段 4：首屏、离线和模块依赖 |
| `docs/ARCHITECTURE_PHASE_5_20261223.md` | 阶段 5：发布清单（`npm run release:manifest`）、契约回放与恢复演练 |

## 2. 支付、媒体与上线手册

| 文档 | 状态 | 内容与当前口径 | 最后核实 |
|---|---|---|---|
| `docs/PAYMENT_INTEGRATION.md` | ✅ 现状 | 支付接入架构与 API（微信 Native 已收款，支付宝电脑/手机网站支付就绪，全额退款自动降级） | 2026-11-10 |
| `docs/WXPAY_ROLLOUT.md` | ✅ 现状 | 微信 Native 支付上线手册（商户号绑定、证书与私钥配置、回调验收） | 2026-11-10 |
| `docs/ALIPAY_ROLLOUT.md` | ✅ 现状 | 支付宝电脑网站支付与手机 WAP 支付手册（自适应收银台） | 2026-11-10 |
| `docs/VIDEO_DEEP_EXTRACT.md` | 🕓 历史契约 | 视频深度解析契约与设计；**2026-11 容器已删除，改走多模态直连** | 2026-11-10 |
| `docs/VIDEO_GO_LIVE_CHECKLIST.md` | 🕓 历史手册 | 视频上线排查清单（仅作历史参考，切勿重新部署 worker 容器） | 2026-11-10 |
| `docs/ICP_FILING_PREP.md` | 🕓 历史取证 | ICP 备案底稿（2026-10-27 通过 `鄂ICP备2026061718号-1`，取证保留） | 2026-10-31 |
| `docs/ICP_BUSINESS_MODEL_STATEMENT.md` | 📋 备用文书 | 业务模式情况说明（非主动提交，监管问询时使用） | 2026-10-31 |

## 3. 合规与公安联网备案（⚖️ 现状）

目录 `docs/compliance/`（内部制度材料，不构建对外 HTML，防隐私电话泄露）：

| 文档 | 内容与用途 | 最后核实 |
|---|---|---|
| `docs/compliance/CHECKLIST.md` | 公安联网备案执行清单（CLS 日志留存 210 天、`audit_log` 处置台账、填报参数） | 2026-11-10 |
| `docs/compliance/site-security-policy.md` | 网站安全管理制度（提交材料一） | 2026-11-03 |
| `docs/compliance/incident-response-plan.md` | 网络安全应急预案（提交材料二） | 2026-11-03 |
| `docs/compliance/security-self-assessment.md` | 安全自评估报告（提交材料三） | 2026-11-03 |
| `docs/compliance/generative-ai-statement.md` | 生成式人工智能情况说明（向主管机关说明合规边界） | 2026-11-03 |

## 4. 法律文档（⚖️ 已上线，构建期渲染为公开网页）

正文修改**只改 md 真源**，Vite 构建期由 `renderLegalDoc.ts` 渲染为 `/legal/<slug>.html`；末尾「发布前检查」段自动剥离：

| 文档 | 说明 |
|---|---|
| `docs/legal/privacy-policy.md` | 隐私政策（唯一真源，已披露境内大模型服务、支付、日志留存） |
| `docs/legal/terms-of-service.md` | 用户服务协议（自营技术服务、无自动续费） |
| `docs/legal/refund-policy.md` | 退款政策（7天退款窗口、全额退款自动降级） |
| `docs/legal/third-party-sharing.md` | 第三方信息共享清单 |
| `docs/legal/PENDING.md` | 法律合规待办与已关闭历史记录 |
| `docs/legal/CHANGELOG-*.md` | 历次法务修订对照表（2026-10-31 起） |

## 5. 历史归档（🕓 仅供回溯，不要在其上开发）

- `docs/ARCHIVED_CLI.md` — 2026-10-31 移除的 CLI 归档与找回说明
- `docs/ARCHIVED_SUPABASE.md` — 2026-11-30 删除的 `supabase/` 归档目录与迁移脚本，找回方式（tag `supabase-archive-final`）
- `docs/SUPABASE_RETIREMENT.md` — Supabase 退役路线图与各阶段执行记录（P0–P5）
- `docs/BACKEND_AUDIT.md` — 2026-09-02 Supabase 时代后端审查快照（已全量迁 CloudBase，门禁已下线）
- `docs/CODE_CRITIQUE.md` — 2026-08-17 代码审查快照（经核实成立的问题已全部修复收口）
- `docs/BILLING_DESIGN.md` — 2026-10-25 计费早期设计草案（已实施上线，以 `BILLING_OPS.md` 为准）
- [视频深度解析历史设计](VIDEO_DEEP_EXTRACT.md) — 已退役的容器微服务与接口记录

---

## 6. 哪些东西不在仓库里

| 位置 | 内容 |
|---|---|
| `promo/` | 视频制作工程，只有早期几个脚本入库；入口是本机的 `promo/README.md` |
| `outputs/` | 扩展商店素材与安装包、数据库恢复脚本 |
| `cloudbase/data-export/` | Supabase 时代导出的业务数据，含用户内容，绝不入库 |
| `D:\Projects\ulink-archive-2026-12-20\` | 退役代码与旧视频素材的本机归档，各批次有校验清单 `manifest-*.csv` |
| `dist/`、`coverage/`、`test-results/`、`playwright-report/`、`admin-web/dist/` | 构建与测试产物，随时可删 |

`wrangler.toml`、`functions/s/`、`functions/_routes.json`、`functions/_lib/app-assets.ts` 只服务于已退役的 Cloudflare Pages 项目 `ulink`；该项目仍连着 GitHub、每个 PR 都会构建，断开之前不要删。`functions/` 的其余部分是云函数与海外探针的真源，仍在使用。

## 7. 维护约定

1. **生产行为变化** → 同步更新 `AGENTS.md` / `CLAUDE.md` 与对应专题文档。
2. **修/关技术债** → 更新 `docs/TECH_DEBT.md` 对应行（写清日期与验证方式）。
3. **新增额度/权益** → 先在服务端实现强制执行点，再写 `plans.features` 与购买页（否则是虚假承诺）。
4. **新增文档** → 在本索引登记，并标注状态与最后核实日期。
