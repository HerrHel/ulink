# 万级规模 Sync × E2E 加密 × IDB 全链路压测与容灾审计（2026-12-06）

> 与 `b5c99996`（万级端侧检索 Worker 化）配套的「另一半」：检索扛住万级之后，同步、加密和本地持久化是否也扛得住。

**场景**：一个用户有 10,000 条书签 + 1,000 个笔记组（含 TipTap HTML 长备注），关注两类风险——

1. 首次开启 E2E / 修改主密码 / 解锁时的批量加解密：会不会卡死主线程；中途中断会不会留下「半明文半密文」或解不开的数据。
2. 万级首次全量拉取、批量 upsert 载荷、本地与云端合并热点；跨设备断网重连时的边界行为。

**结论先行**：主线程不会被卡死（WebCrypto 全部在后台线程，JS 侧最长卡顿在百毫秒量级内，见实测）；但审出 **4 个会在万级规模下真实丢数据或留下明文的缺陷**，均已修复并有回归测试锁定（旧代码下红、新代码下绿）。另有 6 项性能/低风险项登记为后续（S-05 ~ S-10）。

## 怎么测的

- 压测：`npm run bench:sync`（`src/__tests__/perf/syncE2EScale.perf.ts`，`LV_BENCH_N` 调规模，`LV_BENCH_RTT` 注入每请求延迟）。真 WebCrypto（PBKDF2 600k + AES-256-GCM）、真 Pinia store、真 `syncPush` / `syncPull` / `useE2E`、真 Dexie（fake-indexeddb 内存实现）、内存云端端口（计请求数与载荷字节，可注入断网）。只输出数字不设门槛，不进 CI。
- 「主线程最长卡顿」= 5ms `setInterval` 的最大迟到。Node 下 WebCrypto 跑在 libuv 线程池，与浏览器把 AES/PBKDF2 放后台线程的模型一致；能卡主线程的只剩 JS 侧循环、base64、对象拷贝与 Promise 调度。
- fake-indexeddb 是纯 JS 内存实现：IDB 相关数字只说明调用结构（多少次事务、是否整批），**不代表**浏览器 IndexedDB 的绝对耗时。
- 行为性结论（半密文残留、死信数、跳页误删）落成断言：`src/__tests__/composables/syncScaleGuards.test.ts`、`useE2EChangePw.test.ts` 末尾「万级压测回归」两组。

## 实测（10,000 书签 + 1,000 笔记组）

Windows 11 / Node 24，`npm run bench:sync`，修复后代码。「卡顿」为主线程最长一次阻塞。

| 场景 | 耗时 | 主线程最长卡顿 | 观测 |
| --- | --- | --- | --- |
| 首次开启 E2E（PBKDF2 600k + canary + 封装 3,334 条存量密码） | 463 ms | 256 ms | 开启后 base64 明文密码 **0** 条（修复前 3,334 条） |
| 解锁（PBKDF2 + 全库补解密 7,500 个密文字段） | 209 ms | 11 ms | 解锁后残留密文 0 条 |
| 改主密码（全库旧 key 解 → 新 key 加，含落盘；未登录不推云） | 532 ms | 277 ms | 3,334 条密码升级为新 key 对象 |
| 11,000 条脏数据入 IDB 推送队列 | 341 ms | 257 ms | 单次 `bulkAdd` |
| 首次全量 push 11,000 条 | 60 s* | 328 ms | **3,800 次 upsert**，单请求最多 5 行 / 1.9 KB，总上行 5.07 MB；按 8 并发 × 150ms RTT 估算墙钟 ≈ 71 s |
| 推 200 个请求后断网，连续 3 轮 | 10.4 s / 0.2 s / 0.2 s | 280 ms | 请求数 208 / 8 / 8（修复前第 1 轮 **11,800**）；3 轮后 10,000 条全部留队、死信 0（修复前 3 轮后全部进死信） |
| 首次全量 pull 11,000 行（含 5,000 个 username 密文） | 473 ms | 270 ms | 12 次分页请求，解密 + 合并 + 落盘一次完成 |
| 2,500 行 offset 分页，第 2 页前他端删第 11 行 | — | — | `id01000` 存活却未返回（S-04 的复现） |

\* 59.7 s 几乎全是 fake-indexeddb 的 `bulkDelete`（单测 11,000 个 key 就要 64 s，内存实现是 O(n²)），真实浏览器 IndexedDB 单事务删一万条在百毫秒级——这是测试替身的假象，不是产品热点。

读法：

- **不会卡死**：所有场景的最长单次阻塞都在 260–330 ms 区间，出现在「一次性对一万个对象做拷贝/序列化」的同步段（`_dataSnapshot`、`bulkAdd` 结构化克隆、`_mergeOps`），不是加解密本身；加解密密集的解锁只有 11 ms。300 ms 级的单次停顿用户能感知到（点击无响应一下），但远谈不上卡死；要再压可以把快照/克隆拆进 `requestIdleCallback`，收益有限，未做。
- **规模不是瓶颈，请求数是**：同步的真实耗时取决于网络往返次数（S-05），CPU 部分全链路秒级以内。


## 发现一览

| # | 级别 | 问题 | 状态 | 回归测试 |
| --- | --- | --- | --- | --- |
| S-01 | **高** | 改主密码：canary 在「全量推云」之后才写，推送期间（万级数分钟）关页/崩溃 → 本地密码新旧主密码都解不开 | ✅ 已修 | `useE2EChangePw.test.ts`「canary 在推云之前已落为新值」 |
| S-02 | **高** | 断网也给每条 op 计重试：3 轮断网即把整个队列打进死信，而 upsert 死信补推记录上限 1000 条，超出部分本地新值永久上不了云 | ✅ 已修 | `syncScaleGuards.test.ts` ①② ③ |
| S-03 | 中 | 首次开启 E2E 不加密存量密码：开启前的密码在本地 IDB 与云端始终是 base64（等于明文），开启后新存的才是密文 | ✅ 已修 | `useE2EChangePw.test.ts`「存量 base64 密码被封装」 |
| S-04 | 中 | 全量对账用 offset 分页拿云端 id，分页期间他端彻底删除一行 → 一条存活项漏返回 → 本地误软删，同轮「墓碑重申」把删除推上云扩散到全部设备 | ✅ 已修 | `syncScaleGuards.test.ts` ④ |
| S-05 | 性能 | 全量 upsert 每批最多 5 行，且按时间戳排序后书签/组交错就提前断批（实测 11,000 行发了 3,800 次）；CloudBase 端口每批再回查一次 count，实际请求数再翻倍 | 登记 | — |
| S-06 | 低 | `selectSince` 同样是 offset 分页：分页期间他端改了已取页的行，页边界一行本轮漏拉，要等下次 fullSync 才补上 | 登记 | — |
| S-07 | 低 | push 失败路径逐条 `await updateSyncOpRetry`：万级失败 = 万次独立 IDB 事务 | 登记 | — |
| S-08 | 低 | 改主密码期间触发自动锁定（切后台超时）：步骤 5 `_setKey(newKey)` 会把 key 放回内存但 `isUnlocked=false` | 登记 | — |
| S-09 | 低 | 非 delete 死信记录 `lv_sync_dead_upserts` 上限 1000（localStorage 体积约束）；S-02 修复后只剩「服务端持续拒绝」能填满它 | 登记 | — |
| S-10 | 低 | 全量重推（开启 E2E / 改主密码 / 首登基线）给每条书签和组各写一行 `data_history`：万级 = 220 个 insert 请求 + 11,000 次裁剪触发器，且每次挤掉一格「真历史」（每项只留 10 版） | 登记 | — |

---

### S-01 改主密码的中断窗口 = 全量推云时长（高）

`changeMasterPassword` 原顺序：步骤 4 重加密 → 6 提交 store → 7 落 IDB → **8 全量推云（万级 = 数分钟）** → 9 写 canary。

步骤 7 之后 IDB 里的 password 已是**新 key** 加密的 `EncryptedPassword` 对象；步骤 9 之前 canary 仍是**旧值**。这段时间里关页、刷新、浏览器崩溃、断电：重开后旧主密码能验过 canary、派生出旧 key，却解不开新 key 的密码；新主密码验不过旧 canary。云端也可能已推上一部分新 key 密文。结果是**本地密码永久不可读**（只剩 Recovery Key 重置清库一条路）。

万级下推送本身要几千个请求，这个窗口从「一眨眼」变成了「好几分钟」，而改密码这个操作恰恰是用户会盯着进度条、等不及就关页的。

**修复**：canary 写入前移到步骤 7.5（IDB 落盘成功后、推云前，仍在同步锁内），窗口缩到一次 `await`。「push 失败也必须覆盖 canary」的原语义不变——推送失败的 op 留队列，重试时用的就是新 key；云端 canary 写失败照旧置 `cloudCanaryStale`。

### S-02 断网把万级队列打进死信（高）

`pushFromQueue` 对任何失败都 `retries + 1`，到 `MAX_PUSH_RETRIES = 3` 即出队进死信。熔断器（`syncCircuit`）也是 3 轮才打开——它挡住的是**下一轮**，挡不住已经发生的 3 次计数。于是：地铁里切 3 次前后台（`visibilitychange` 各触发一轮 push），整个队列全部死信。

死信不等于丢——非 delete 死信会记进 `lv_sync_dead_upserts`，由 `_enqueueMissingToCloud` 补推。但这份记录上限 1000 条（localStorage 体积约束），而且只对「云端已有该 id」的行有意义：

- 云端**没有**的行（新建）：补推按「云端缺 id」能捞回来。
- 云端**已有**的行（编辑、改主密码后的整库重加密）：只能靠死信记录。超出 1000 条的部分 → 本地新值、云端旧值永久分叉；改主密码场景下云端停留旧 key 密文。

旧实现还有个放大器：断网后剩余任务照发不误，批量失败再降级逐条重试，一轮能对着断开的网络打出上千个请求。

**修复**（`syncPush.ts`）：按「块」（`PUSH_CONCURRENCY` = 8 个并发任务）判断断网。

- 新增 `_isNetworkOutage(results)`：结果非空、无一成功、且每条失败都归类为 `network`（复用 `classifySyncError`）。
- 某一块整块网络失败 = 网络已断：该块的失败 op **不计重试、不进死信**，剩余任务**不再发出**。未发出的 op 原样留在 IDB 队列（drain 非破坏性），retries 不变、pending 不释放。
- 块内有任一成功或非网络错误 = 孤立失败，照原语义计数。推到一半断网时，「断网那一刻」所在的混合块里的失败会计 1 次（之后的整块断网不再计），离死信上限还差 2 次。
- 单条「伪网络错误」（例如网关 413 不带 CORS 头，被浏览器报成 `Failed to fetch`）只要和其他正常编辑同轮推送，就会被识别为孤立失败、正常累计到死信，不会永远卡在队头；它独自在队时与真断网不可区分，此时不计重试，但每轮只发 1 个请求，且熔断器照常退避。

### S-03 开启 E2E 后存量密码仍是 base64（中）

E2E 的加密字段收窄后只剩 `username`（`ENCRYPT_FIELDS`），password 走独立链路：`saveBm` 在解锁态下存 `EncryptedPassword` 对象，`_serializePassword` 对 string **原样上云**。`setupMasterPassword` 的 `_reencryptCloudPush` 只重推 username——开启前保存的密码（base64 串，`atob` 即明文）在本地 IDB 和云端 `bookmarks.password` 列里一直保持原样。UI 显示「已开启端到端加密」，库里却是「新密码密文 + 老密码明文」混杂。`changeMasterPassword` 的 `reencryptPassword` 会把 string 上锁，所以只有「开启后从没改过主密码」的用户受影响——这恰恰是大多数。

**修复**：`setupMasterPassword` 成功后调用新的 `_sealLegacyPasswords(key)`：把非密文的 string 密码 `encrypt` 后封装成 `EncryptedPassword` 对象，标脏、记 `changedFields`、刷新 `updatedAt`，先 `flushSaveAppData` 落盘再走原有推云。

- 中断安全：逐条 CAS 原地替换（值在加密期间被编辑/合并过就跳过），中途关页留下的是「部分对象 + 部分 base64」，两种形态展示链路都能解，零丢失；剩余的在下次改主密码时由 `reencryptPassword` 补齐。
- 万级：分块 200 条让出事件循环。
- **刻意不在 unlock 时做**：主密码冲突时用户可以选「保留本机」（两台设备 key 不同），若 unlock 时自动封装，另一台设备原本能读的 base64 密码会被锁进本机 key。只在用户显式开启 E2E 这一刻做。

### S-04 分页跳行 → 误删 → 删除扩散（中）

`selectAllIds` 走 `fetchAllPages`：`order(id) + range(from, to)` 的 offset 分页，每页 1000。万级 = 11 页。分页期间另一台设备**彻底删除**（物理 DELETE）了已取过的第 1 页里的一行，后面所有行前移一位，第 2 页起点那一行就「存活却没被返回」。

全量 pull 的对账把「云端 id 集合里没有」当作云端已删：

1. `reconcileDelete` 软删这条本地项，`deleteBookmark` 把它的 `updatedAt` 刷成 now；
2. 同一轮的「墓碑重申」看到：本地已删、云端（`selectSince(0)` 返回了它）存活、本地 `updatedAt` 更新 → 入队 upsert 墓碑；
3. 推上云 → 其他设备拉到软删 → **一条用户从没删过的书签在所有设备进了回收站**。

压测里用 2,500 行 + 第 2 页取数前删掉第 11 行复现：`id01000` 存活但未返回。

**修复**（`syncPull.ts`）：

- full 模式下 `selectSince(since=0)` 本来就返回全表（另一条排序/分页路径），把它的 id 并进 `remoteAllIds`——单路跳行不再构成「缺失」证据。
- 本轮由对账推断软删的 id 记入 `reconciledThisRound`，墓碑重申跳过它们：推断出来的删除永远不该被升级成真删除。

根治是 keyset 分页（见 S-06），两项改动是零风险的纵深防御。

## 未修项与建议

- **S-05 批量 upsert 太碎**：`UPSERT_BATCH_SIZE = 5`，CloudBase 端口每批 upsert 后再 `select count` 回查（判 RLS 静默 0 行），万级首次上云实测 3,800 次 upsert（ops 按 ts 排序，书签与组交错时批次被提前切断）+ 3,800 次回查，按 8 并发、150ms RTT 估算 2 分钟以上。顺手把待发 op 按表分桶再切批，可免掉交错断批。建议改为「行数 + 字节」双上限（如 50 行 / 256KB，组的长备注靠字节上限兜住），`.in('id', ids)` 50 个 id 约 2KB URL 无压力。**没改**是因为 CloudBase rdb 网关的请求体上限没有文档、本地无法验证，需要在真实环境用 `LV_BENCH_N` 推一次确认后再调。
- **S-06 keyset 分页**：`selectSince` 改为 `(updated_at_num, id) > (lastU, lastId)` 的 keyset 分页（rdb builder 有 `.or()`），对 `selectAllIds` 改 `.gt('id', lastId)`。注意基线补推与改主密码会让上万行共享同一个 `updated_at_num`，只按时间戳做 keyset 会死循环，必须带 id 作第二键。改动涉及 cloudbaseMock 的 `or` 语法支持，单独做。
- **S-07**：`storage.ts` 加 `bulkUpdateSyncOpRetries` 单事务批量写；十几个测试文件 mock 了 storage，需要同步补桩。S-02 修复后这条路径只在「服务端批量拒绝」时触发，优先级低。
- **S-08**：步骤 5 前检查 `e2eStore.isUnlocked`，若中途已被锁定则只在本地变量持有 newKey、不回填 store。不丢数据（锁定态 push 会跳过 username op 留队），只是「已锁定但 key 仍在内存」的安全味道。
- **S-10**：`_reencryptCloudPush` 触发的推送不该写版本历史（内容没变，只是换了加密 key）。给 `pushFromQueue` 加 `{ skipHistory }` 选项，重加密推送与基线补推传入即可。
- **S-09**：死信记录可迁到 IDB（无 5MB 约束）后取消上限。

## 结论

| 问题 | 回答 |
| --- | --- |
| 批量加解密会不会卡死主线程？ | 不会。AES/PBKDF2 在后台线程；JS 侧单次最长卡顿见上表，解锁补解密与改主密码都是分批 `await`。 |
| 会不会半途中断留下「半明文半密文」？ | 本地存储层面，E2E 的设计本来就是「本地明文 + 上云加密」，store 里出现密文（锁定期间拉来的）由解锁补解密还原，可重入。真正的风险点是 S-01（改密中断 → 本地密码不可解）与 S-03（开启后老密码一直是 base64），均已修复；修复后任一时刻中断，数据都处于「可用当前主密码读出」的状态。 |
| 万级首次全量拉取 | 分页 1000 行/页，解密逐条 `await`，merge 走 Map 索引；耗时见上表。风险在一致性（S-04、S-06）而非性能。 |
| 批量 upsert 载荷上限 | 单批 ≤ 5 行，最大载荷见上表，远低于常见网关上限；问题是请求数过多（S-05）。 |
| 跨设备断网重连 | 先 pull 后 push、熔断与死信补推都在；缺口是断网计重试（S-02，已修）。 |
