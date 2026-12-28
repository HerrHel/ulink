# 备份范围、笔记图片与异地备份

## 每日备份里有什么

`maintenance` 每天 03:00 调 `fn_create_db_backup`，存进 `public.db_backup`，保留 30 天。

- `payload.tables`：`public` 下的业务表，整库恢复脚本处理这部分。
- `payload.private_tables`：开放 API 令牌、扩展同意记录、管理后台通行密钥、分享与漏斗统计、待清理图片登记。
- 不备份：限流计数、AI 扣费和退款的短期凭证。
- **不含**云存储里的图片。

账号注销时，两部分里属于该账号的行都会从历史备份中删掉：注销只登记到 `private.backup_purge_queue`，`account` 云函数随后用 `purge_backup_step` 分批清，没清完的由每日 `maintenance` 继续（一次清完要 10 秒以上，会让整个注销超时回滚）。

### 取回 private 表

整库恢复脚本不动这部分。需要时手动执行（只补缺失的行，以 `ext_consents` 为例）：

```sql
INSERT INTO private.ext_consents
SELECT * FROM jsonb_populate_recordset(NULL::private.ext_consents,
  (SELECT payload->'private_tables'->'ext_consents' FROM public.db_backup WHERE day = '2026-12-25'))
ON CONFLICT DO NOTHING;
```

`api_tokens` 和 `admin_passkeys` 补回后，备份之后删掉的令牌、通行密钥会重新生效，执行完要逐条核对。

## 笔记图片

彻底删除组时，客户端只登记（`queue_group_image_delete`），`maintenance` 在 35 天后删除图片；
期间恢复这个组会撤销登记。移入私密空间不登记，别的笔记还引用着的图片也不删。
删除时处于离线的，图片会一直留着。

上线顺序：迁移 `20261226000040`、`000041` → `maintenance` 函数 → 前端。

## 本机异地备份

[只读拉取与离线文件恢复演练](RELIABILITY_DRILLS.md#异地恢复)可在独立内存数据库中逐表核对数据，无需写入生产库。

`scripts/pull-offsite-backup.mjs` 把最新一份每日备份拉到自己的电脑上加密保存。库或云环境没了，还能从这里取。

```powershell
node scripts/pull-offsite-backup.mjs --init
```

```powershell
node scripts/pull-offsite-backup.mjs
```

```powershell
node scripts/pull-offsite-backup.mjs --schedule
```

1. `--init`：设口令、生成密钥对，只做一次。**口令记进密码管理器，`private.pem` 另外复制一份到别处**；丢了任何一个，备份都打不开。
2. 不带参数：拉最新一份（当天已有就跳过），删掉超过 30 天的（最新一份总保留）。
3. `--schedule`：把脚本复制到存放目录，建计划任务每天 10:00 运行；电脑没开的话开机后补跑。脚本改过之后要重跑一次。

存放目录默认 `%USERPROFILE%\ulink-backups`（`ULINK_BACKUP_DIR` 可改），运行记录在 `pull.log`。
每天自动运行只用公钥，本机不存口令。`tcb` 登录失效时会拉取失败，偶尔看一眼 `pull.log`。

出事时取回：

```powershell
node scripts/pull-offsite-backup.mjs --decrypt "$env:USERPROFILE\ulink-backups\db-2026-12-26.ulbk" --out "$env:TEMP\ulink-backup.json"
```

得到的是 `payload` 原文（含全部用户数据，用完删掉）。库里数据和备份都没了时，先导入，再按整库恢复的流程走：

```powershell
node scripts/restore-db-backup.mjs --import "$env:TEMP\ulink-backup.json" --yes
```

```powershell
node scripts/restore-db-backup.mjs --day 2026-12-26 --apply --dry-run
```

```powershell
node scripts/restore-db-backup.mjs --day 2026-12-26 --apply --yes
```

- `--import` 只往 `db_backup` 写一行，同一天已有备份时拒绝；`--day` 用它打印出的日期。
- 全新的云环境要先执行全部迁移，并用 `VITE_CLOUDBASE_ENV_ID` 指过去。登录账号不在备份里，新环境的账号 id 对不上，需要另行处理。
- 导入的备份按日期轮转，超过 30 天的会在次日 03:00 被清掉，导入后当天恢复。
- 本地库演练过整条链路（`cloudbase/tests/offsite-backup.test.ts`），没有在线上做过。

本机最新一份超过 3 天时，每天运行的任务会弹窗提醒。

账号注销的清除够不到这些副本，所以只保留 30 天。

## 日内差量与自动恢复核验（2026-12-28）

从干净的发布版本运行 `powershell.exe -NoProfile -File scripts/install-continuity.ps1`。依赖已安装的 Node、PGlite、当前用户的 CloudBase CLI 登录状态及原有备份公钥。安装器把最小运行文件复制到用户备份目录中的版本子目录，不复制密钥。在数据库迁移或备份结构调整后重新安装，保持演练库与线上结构一致。

- 保留原来的每日任务。Windows 任务 `ulink-differential-backup` 每隔 15 分钟运行 `node scripts/pull-offsite-backup.mjs --checkpoint`。缺少日备份时先拉全量。差量文件 `delta-YYYY-MM-DD.ulbk` 与同日的 `db-YYYY-MM-DD.ulbk` 配对，原子替换当天差量，沿用 30 天保留策略。只保留日内最新状态。设备关机、注销、CLI 过期、差量超过查询响应限制或基线过旧都可能增大数据缺口。检查任务退出码及备份目录下的 pull.log。
- 单条只读 SQL 对比九张表的整行内容，覆盖书签、分类、组、属性、永久删除记录、账号限制、私密空间同步配置与条目、组分享密钥。每次都从当日日备份生成，覆盖物理删除。代价是扫描和排序随数据量增长。其余表停留在日备份时点，不能直接将混合时间点的数据覆盖生产库。事故时需核实注销记录、账务和跨表关联，单独处理认证和对象存储。
- `ulink-weekly-restore` 在本机时间周日 11:30 执行 `node scripts/pull-offsite-backup.mjs --drill-latest --with-delta`。下载云端最新快照、用临时密钥做加密往返、回放迁移到内存库，分别校验基线和差量恢复。核对基线摘要、九表内容摘要、24 张 public 表的行数和双向差集。不会改动远端数据。此演练无法证明长期私钥可用。验证实际加密文件时，在本机交互执行 `node scripts/pull-offsite-backup.mjs --drill-file <日备份路径> --delta-file <同日差量路径>`，按提示输入口令。
- `node scripts/pull-offsite-backup.mjs --health` 和本机管理页展示五类引用异常计数。backup-check 每日运行，异常导致任务失败，核实后再修复。容量估计以当前同步表和索引、每日原始快照分别按账号数线性外推。共享空间、小样本和用户使用差异会影响结果，不能由此推断并发能力或账单。
- 站点发布后执行三轮探测。只有三次 /app 均完整返回 HTTP 200 且缺失应用节点、当前版本仍是本次提交、前一个生产版本有成功的 main 推送构建和可下载的匹配产物时才自动回退网站。复用保留的旧哈希资源，复核版本与探测，CI 仍显示失败。只回退静态站点，数据库和函数按发布清单独立处理。

## 独立 Windows 节点与失联检测（2026-12-28）

当前仅有一台实际设备。第二节点可使用现有的另一台常开 Windows 机器，必须与主节点使用不同的存储，使用独立登录会话。只在授权环境中操作。定时任务以当前用户运行，机器需要保持在线且用户已登录，休眠或注销会使本次备份延后。

1. 从已验证版本检出干净工作树，安装与项目兼容的 Node、依赖（`npm ci`）及 CloudBase CLI（WorkBuddy 版或默认 npm 全局目录），在该机完成独立登录。需可读取日备份和差量查询涉及的表、写入 private.backup_node_health 的授权。请勿复制主机凭据。在云端先应用 `20261228000010_backup_node_health.sql`。
2. 在原机用 `(Get-FileHash -LiteralPath "$HOME/ulink-backups/public.pem").Hash` 获取指纹。仅传输 public.pem 文件，独立核实指纹。长期私钥与口令留在原保管处。
3. 在第二台机器执行 `powershell.exe -NoProfile -File scripts/install-continuity.ps1 -NodeName secondary -PublicKey D:\handoff\public.pem -Fingerprint <已核对的SHA256>`。主节点更新执行 `powershell.exe -NoProfile -File scripts/install-continuity.ps1`。使用默认的用户备份目录。安装会检查连接，注册并启动两项任务。独立节点由差量任务在本地基线不存在、变化或文件损坏时补拉全量。无需新建密钥或再装每日任务。
4. 在安装版本运行 `node scripts/pull-offsite-backup.mjs --node-status` 核实当天两个密文文件、公钥和差量新鲜度。检查 `Get-ScheduledTask -TaskName 'ulink-*' | Get-ScheduledTaskInfo` 及 pull.log。若基线在传输期间再次变化，该轮会停止，下轮自动重试。摘要用于发现文件意外变化，不替代解密演练。
5. 每台机器分别上报最近成功的差量核验、恢复演练时间和基线日期，主节点必须存在，第二节点首次成功上报后才纳入监控。production-performance 每小时检查一次。差量超过 60 分钟、恢复超过 8 天、缺失记录或基线早于北京时间昨天会触发失败。告警延迟还取决于工作流调度时间。无需将备份文件传给 GitHub。恢复生产库时不要从旧快照恢复心跳表。若机器要永久下线，应由运维核实接替节点已就绪后再注销旧心跳。
