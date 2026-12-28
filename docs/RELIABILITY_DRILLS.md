# 搜索、同步、备份与线上探测

以下命令从仓库根目录运行。PowerShell 中的测试环境变量仅用于对应命令，运行后清除。

## 首次索引

```powershell
node_modules/.bin/esbuild.cmd scripts/bench-searchcore-node.ts --bundle --platform=node --format=esm --target=node20 --outfile=.bench/searchcore.mjs
node --expose-gc --max-old-space-size=6144 .bench/searchcore.mjs 100000 lazy
$env:LV_BENCH_N='100000'
$env:LV_E2E_PROD='1'
try { npx.cmd playwright test e2e/search-cold.spec.ts --workers=1 --reporter=list }
finally { Remove-Item Env:LV_BENCH_N,Env:LV_E2E_PROD }
```

Node 基准固定种子 1227，十万条书签另配一万组。heapMB.indexCost 按初始化前后强制 GC 后的差值计算，包含脱水和索引，不代表进程峰值。lazy 模式下首次 AI 召回耗时包含切片构建。浏览器用另一套合成数据，从向真实 Worker 投递记录开始计时，包含结构化克隆和首次拼音匹配，未计入读取 IndexedDB 的耗时。CI 使用 5000 条书签检查召回和换库隔离。

## 双浏览器长测

```powershell
$env:LV_E2E_PROD='1'
$env:LV_SOAK_MINUTES='30'
try { npx.cmd playwright test e2e/sync-soak.spec.ts --workers=1 --reporter=list }
finally { Remove-Item Env:LV_SOAK_MINUTES,Env:LV_E2E_PROD }
```

Chromium 两个独立上下文各自持有 IndexedDB，共用 Node 内存模拟后端。每轮交换写端，断网创建书签，越过防抖窗口再重连。模拟请求延迟 120–479 ms，序号为 47 倍数的 GET 请求中断。每轮核对读端新书签、云端累计标题和冲突提示。输出轮数、请求总数和主动中断数。断网、限速、设备之间的网络路由及后端均为本机模拟。

## 真机复测

准备两台使用独立浏览器配置的专用 Chromium 设备，接入要测试的真实网络。在每台设备仅保留一个与链应用标签页，打开 https://ulink.ren/app ，用同一测试账号登录中文界面，回到书签列表。将两端的 CDP 端口通过本机调试通道分别转发到 127.0.0.1 的 9222 和 9223，避免暴露给局域网。使用已授权的专用配置，不在日常使用的浏览器开启调试。结束后断开转发和调试。

选一个 6–32 位的字母数字编号，例如 probe1227，在两端确认唯一测试书签 `ULINK-SYNC-probe1227-0` 已同步且可见。测试会真实重命名这条书签，不自动删除记录。网络切换由设备提供，记录设备型号、链路类型与断网时段。使用没有其他个人数据的账号，避免在报告里收录个人信息。

```powershell
$env:LV_REAL_SYNC='probe1227'
$env:LV_REAL_MINUTES='30'
try { npx.cmd playwright test e2e/sync-real.spec.ts --workers=1 --reporter=list --trace=off }
finally { Remove-Item Env:LV_REAL_SYNC,Env:LV_REAL_MINUTES }
```

两端交替改名，记录每轮直到另一端看到新标题的毫秒数。连续两分钟未收敛、出现重复或冲突时失败。复测前把这条测试书签改回初始标题并等待双端同步。自动 CI 始终禁用真机入口。

## 异地恢复

从仓库运行，使用项目安装的 PGlite 和当前迁移。两种模式都只在新建内存数据库写入。恢复演练使用当前备份表全集，历史缺表快照可能被拒绝。旧快照实际恢复的兼容条件见 [备份说明](BACKUP.md)。

```powershell
node scripts/pull-offsite-backup.mjs --drill-latest
node scripts/pull-offsite-backup.mjs --drill-file "$HOME/ulink-backups/db-2026-12-26.ulbk"
```

第一条只读拉取最新快照，核对分段结果，使用一次性密钥验证加密往返。第二条使用本地备份对应的 private.pem，在终端输入持有人口令，离线验证已有文件。口令不写入参数或报告。演练校验表清单、行数、未知列和外键约束，再按 PostgreSQL 类型规范化，双向比较含重复行的完整数据。输出时间从内存库初始化开始，不含云端下载和解密。范围为数据库快照，不含文件存储、身份平台、域名切换或完整云环境重建。演练不会切换线上流量。

## 生产性能监控

GitHub Actions 的 production-performance 每小时第 23 分钟计划运行，也可以手动触发。使用外部运行器发起三轮只读请求，摘要保留各路径的状态、收到响应头的时间和总耗时。版本文件 3 秒、应用页 4 秒、知识库 5 秒为初始告警阈值。任一路径三次中至少两次过慢或无效即失败，匿名分类接口只要一次返回 2xx 就立即判定本次检查失败。通过 Actions 的失败状态和订阅通知跟进，未接入额外消息渠道。

本机执行 `node scripts/monitor-production.mjs` 复测，`node --test scripts/monitor-production.check.mjs` 验证判定。若单一运行器延迟偏高，先比较其他网络的结果，再排查 CDN、云函数和数据库。数据只反映探测点到公开端点的延迟，不包含真实用户会话和登录态数据库查询。

## 十万账号突发负载（2026-12-28）

`npm run test:capacity` 在临时 PostgreSQL 回放迁移，写入十万个合成账号各一条书签，再按 1000、10000、100000 个用户同时入队。每个请求在独立事务设置身份和 authenticated 角色，九成查询、一成修改，校验归属、内容和提交后的写入数量。只用本机临时实例，设置了 ULINK_PG_URL 时拒绝启动。默认 48 个数据库连接。

`npm run test:capacity -- --http` 使用只绑定 127.0.0.1 的 HTTP/2 测试服务，200 个连接各 500 条流，全部到达才放行。整体计时包括发送和等待所有流到齐，排队计时从放行开始。报告保存在 node_modules/.cache/ulink-pg 下的 capacity.json、capacity-http.json。通过表示返回结果与写入一致，延迟另看 p95 和 over5s。不要在共享生产集群执行压测。

本机首轮 HTTP 测试 100000 条流全部返回，10000 次写入核实，耗时 34.78 秒，平均 2875 请求/秒。P95 总耗时 33.25 秒、队列 31.18 秒、事务 19.4 毫秒，92685 条超过 5 秒。数据库直连突发的 10000 请求 P95 是 3.23 秒，100000 请求 P95 为 26.12 秒。该数据仅代表本机、单行小载荷、合成登录状态，不覆盖公网、实际令牌验证、CloudBase 网关、云函数扩容或每个用户多次请求。无法据此宣称线上支持十万用户同时操作。
