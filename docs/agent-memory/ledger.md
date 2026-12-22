# 决策与待办账本

接入日期 2026-12-14。历史开放项沿用各领域最近一次可核实的证据。开始续作时先查目标版本与最新回执，再调整状态。状态用「已完成」「进行中」「待验证」「待决策」「暂缓」「已否决」。

| 条目 | 状态 | 依据和下一步 |
|---|---|---|
| Codex 读写项目记忆 | 已完成 | 12-14 用户确认接入。入口在根指引，领域索引、偏好及本账本供后续任务复用。 |
| 私密空间本机静态加密 | 已完成 | c1ea9787，真实设备升级及恢复演练另待验证。 |
| 私密空间跨设备加密同步 | 待验证 | `c4bc4efd` 已合入 `main` 且 `20261215000001_vault_sync.sql` 与前端 `9e666f8e` 均已上线（2026-12-15 核对表/RPC/`plans.features` 就绪），真实多端端到端加密同步与清空恢复演练待补。[架构记录](architecture.md) |
| 数据恢复与付费 | 待验证 | 优先找新设备和备份恢复回执，再查双渠道支付退款、迟到付款。历史上微信已跑通。见 `a9b01cc0:13256` 与 `20d0d447:1023`。[运维记录](operations.md) |
| 只读 API / MCP | 待验证 | 主线已合并并有历史上线冒烟。真实 PRO 客户端验收待补。见 `716005e2:3207`。[架构记录](architecture.md) |
| 长期登录态稳定性（方案 1） | 进行中 | 2026-12-15 用户确认方案 1；CloudBase `MaxDevice` 已线上改为 `50`（`RefreshTokenExpiresIn` 维持平台上限 `2592000` 秒）；前端 `cbAuthGuard`、主动续期与联网恢复已通过门禁检验并推入 `main` 发布至 `ulink.ren`，待线上长期留存复核。[架构记录](architecture.md) |
| Edge 2.1.1 正式版 | 待验证 | 12-12 用户报告上线。首次授权和更新路径待核实。见 `3e68e847:1635`。[产品记录](product.md) |
| Edge 扩展 2.3.0 | 待验证 | 2026-12-17 用户确认只发 Edge 2.3.0（Chrome/Firefox 延后）。已修 `preparePasswordFill` 冷启动 `documentId` 丢失、压平首屏 30 请求与 `ExtReaderDialog`/`useExtCaptions`/`visible-captions`/`background-fill-coldstart` 测试并通过本地门禁与 `ext:pack` 出包。12-22 放宽代填（派发 input / change，接受未写提交方式与无表单的登录页），28 个真实登录页可代填 14 → 25；待 Edge 商店正式 ID 真机验收与提审发布。[代填协议](../EXTENSION_PASSWORD_FILL.md) |
| AI 对话与个人记忆跨端同步 | 待验证 | 2026-12-15 用户确认方案（轻量化主干 + 个人记忆 `lv_ai_profile`、设置开关 + 隐私政策同步修订、排除私密空间、免费留最近 10 个 / PRO 50 个）。2026-12-16 生产库 `ulink-d1g5srvjo54b1886a` 已执行并核对迁移 `20261215000002~004`；功能提交 `e2e0b01e` 与 CI 修复 `9604a5a2` 已通过 GitHub Actions Run `49746502694` 全门禁并发布上线 `https://ulink.ren`（`check:prod` 核对 `9604a5a` 已生效），待真实多端登录跨设备同步复核。[AI 记录](ai.md) |
| AI 纯网址与网站替代推荐 | 待验证 | 2026-12-16 用户确认纯网址先介绍用途/核心功能/限制再推荐相关网站，替代比较直走对比回答。2026-12-17 补齐 `websiteOverview` 单测、加固 E2E 登录稳定性并与 `shareSsrChild` / `useCloudSync` 优化隔离推入 `main` 发布（通过全套单测与生产 E2E），待真实模型与线上实操复核。[AI 记录](ai.md) |
| 旗舰片精剪与已发视频复盘 | 待验证 | 2026-12-21 用户确认除最新一期《与链小技巧》（02）外，旗舰片、《真免费吗？》第 9～11 期及小技巧 01 均已发布；后台播放/点击/转化复盘与小技巧 02 投稿待补。[视频记录](video.md) |
| 《与链小技巧 02》投稿 | 待验证 | 成片及 V2 三件套已校验交付，待 B 站投稿。[视频记录](video.md) |
| 旧云资源和费用配置 | 待验证 | 旧云项目去留、Pages 预览、日预算与模型费用告警缺最终回执。只在相关运维任务核实。见 `03117aae:4168`、`8e332152:3466`、`0328e578:3452`。 |
| 恢复旧常驻视频处理容器 | 已否决 | 11 月停用，参考固定成本和第三方下载边界。[媒体记录](ai.md) |
| 全站匿名埋点 | 待决策 | 分享聚合统计已有实现。全站埋点尚无批准回执，见 `a9b01cc0:13256`。 |
| 隐私政策合规对齐（2026-12-21） | 进行中 | 移除已下线视频云托管容器描述、补全微信+支付宝双渠道、按 [OPEN_API.md](../OPEN_API.md) 补齐开放接口（API / MCP）条款并同步 [third-party-sharing.md](../legal/third-party-sharing.md) 与 `SITE_CREDENTIALS_POLICY_VERSION='2026-12-21'`；随本次门禁提交并推送 CI 部署至 `ulink.ren`。 |
| 候选卡标签与图标回退 | 进行中 | 候选卡存入保存明确标签（[candidateDetails.ts](../../src/lib/ai/candidateDetails.ts)、[candidateSave.ts](../../src/lib/ai/candidateSave.ts)）与 [BookmarkCard.vue](../../src/components/cards/BookmarkCard.vue) 图标回退，连同 `dae94fd0` 退役清理（`extract-video` 已于 2026-12-21 23:09 线上部署并实测 `action=deep` 返回 410）及修复 `regression-20261109.test.ts` 一并推入 `main` 上线。 |

已有工程缺陷与性能债继续维护在[技术债账本](../TECH_DEBT.md)。这里记录跨任务状态和决定。更新时给日期、决定来源、提交或运行结果。早期建议被推翻时留一句原因。
