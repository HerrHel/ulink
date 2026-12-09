# 私密空间加密 2.0：本地加密 + 加密上云

> 2026-12-09 初稿，状态：**设计待评审，未实现**。
> 关联：`docs/MCP_OPEN_API_DESIGN.md`（私密空间对 MCP 的暴露方式）、`docs/QUOTA_ENFORCEMENT.md`（权益执行原则）、`docs/sync-e2e-governance.md`。

## 0. 现状（按代码核对）

| 事实 | 出处 |
|---|---|
| 私密空间是一套独立的本地数据集，存在 IDB `linkvault_vault_v1`，与主页的 `linkvault_v2` 物理隔离 | `stores/persist.ts`、`lib/dataOwner.ts` |
| **数据在本机是明文**。保险柜目前只是「解锁门禁」，`vaultCryptoKey` 派生后只用来证明解锁成功，从不加密数据 | `useVault.ts` 文件头注释 |
| 私密数据里的 `username` / `password` 仍走全局 E2E key 加密（与主页同一把） | 同上 |
| 保险柜有独立密码、独立 canary（`lv_vault_canary`）。代码会写 `user_security.vault_canary`，但**线上这一列直到 2026-12-09 都不存在**（见 §11.1 ④），实际从未上云 | `useVault._saveCanaryData` |
| 密钥 = `PBKDF2(保险柜密码, canary.salt, it)` 直接派生，无数据密钥包装层；恢复密钥另有 `recovery_canary` | `useVault.ts` |
| 同步引擎只在 `curSpace === 'main'` 时推拉，私密空间整体不进同步 | `syncPush.ts:156/355`、`syncPull.ts:36` |
| 「移入私密空间」= 主页删除 + 私密数据集深拷贝 | `useSpaceMove.ts` |
| E2E 用例断言私密空间不上云 | `e2e/cloudbase-security.spec.ts` |

所以今天私密空间的安全性**全部来自「不出本机」**：设备丢了、浏览器配置被拷走、或者恶意扩展读 IDB，私密数据都是明文。一旦上云，加密就成了唯一防线，必须先把加密补上。这件事的本质是「私密空间加密 2.0」，上云是它的结果。

## 1. 目标与非目标

**目标**

1. 私密数据在**本机静态存储**与**云端**都只以密文存在，明文只出现在已解锁实例的内存里。
2. 多设备同步私密空间：任一设备解锁后都能看到同一份数据。
3. 改保险柜密码不需要重新加密全部数据，也不需要重传。
4. 服务端零知识：只看得到条数、大小、时间戳，看不到任何内容（包括标题、网址、分类名）。
5. 同步资格与容量受 `plans.features` 约束，并且有服务端执行点。

**非目标**

- 云端检索私密内容（做不到，也不该做）；检索只在本地解锁后进行。
- 分享私密内容（公开分享必然要明文，私密内容先移出私密空间再分享）。
- 改造主页的全局 E2E 密钥体系（另行立项，见 §10）。

## 2. 密钥体系：信封加密

```
保险柜密码 ──PBKDF2(600k, salt_p)──▶ KEK_p ─┐
恢复密钥   ──PBKDF2(600k, salt_r)──▶ KEK_r ─┼─ AES-KW / AES-GCM 包装 ─▶ wrapped_dek_p / wrapped_dek_r
                                           │
                       随机 256 位 VDEK ◀───┘   （私密空间数据密钥，只在内存里以明文存在）
                            │
                            └─ AES-256-GCM 逐条加密私密记录（每条随机 96 位 IV）
```

- **VDEK**（Vault Data Encryption Key）：开启 2.0 时随机生成，生命周期内不变（除非主动轮换）。
- **KEK_p / KEK_r**：分别由保险柜密码、恢复密钥派生，只用来包装 VDEK，不直接碰数据。
- 指纹解锁（`useVaultBiometric`）：现在是用生物识别保护主密码派生物；2.0 改为由生物识别凭据保护一份本机专用的 VDEK 包装（`wrapped_dek_bio`，只存本机，不上云）。
- **改保险柜密码** = 用旧密码解出 VDEK → 用新密码重新包装 → 只改 `user_security` 一行。零数据重加密、零重传。
- **忘记密码** = 用恢复密钥解出 VDEK → 设新密码重新包装。数据完整保留——比现在的 `resetVaultWithRecoveryKey` 更好。
- **两者都丢** = 数据永久不可恢复。这是零知识的代价，必须在开启时讲清楚（§7）。
- **VDEK 轮换**（可选，P3）：怀疑泄露时生成新 VDEK，后台逐条重加密并上传，完成后废弃旧包装。期间两把 key 并存，记录头带 `kid`。

### 2.1 `user_security` 新增字段

```
vault_keys JSONB:
{
  v: 2,
  kid: "k1",                       // 当前 VDEK 标识
  kdf: { alg: "PBKDF2-SHA256", it: 600000 },
  pw:  { salt, wrapped, iv },       // KEK_p 包装的 VDEK
  rk:  { salt, wrapped, iv },       // KEK_r 包装的 VDEK
  check: "<用 VDEK 加密的固定明文>"   // 替代旧 canary：能解开即密码正确
}
```

旧的 `vault_canary` 保留只读，迁移完成并确认所有设备升级后再清理。

## 3. 记录加密格式

**整条记录加密，不做字段级加密。**主页同步是在明文字段上做字段级合并（`changedFields`、`syncMergeCore`），私密空间**不复用**这套逻辑，否则必须把字段名、结构乃至部分值暴露给服务端。

单条密文（JSON，存 `vault_items.payload`）：

```
{ v: 1, kid: "k1", iv: "<b64>", ct: "<b64>" }
```

- 明文 = `JSON.stringify({ type: 'bookmark' | 'group' | 'category' | 'attribute', data: <完整实体> })`，加密前按 256 字节为档补齐长度（见 §6 元数据泄露）。
- **AAD**（附加认证数据）= `user_id | item_id | rev`：密文被服务端或攻击者挪到别人的账号、别的 id 或回滚到旧版本，GCM 校验都会失败。
- 实体里的 `username` / `password` 已经是全局 E2E 密文的，**原样放进去**（双层加密），不做特殊处理，也避免两套 key 的语义耦合。
- 组笔记里的图片：图片本体走对象存储，目前不加密。私密组笔记里的图片 URL 会随整条记录被加密，但图片文件本身在存储桶里仍是明文、可被知道 URL 的人访问。P1 先在 UI 上提示「私密空间笔记图片未加密」，P3 再做图片客户端加密上传（见 §9 开放问题）。

## 4. 云端存储与同步协议

### 4.1 新表

```sql
create table public.vault_items (
  user_id    text        not null,
  id         text        not null,          -- 实体 id（客户端生成，不可推断内容）
  rev        bigint      not null,          -- 单调递增版本，客户端每次修改 +1
  payload    jsonb,                          -- 密文；墓地时为 null
  size       int         not null default 0, -- 补齐后的密文字节数，用于配额
  deleted_at timestamptz,
  updated_at timestamptz not null default now(),  -- 服务端时间
  device_id  text,                           -- 写入设备的随机标识，仅用于冲突提示
  primary key (user_id, id)
);
alter table public.vault_items enable row level security;
-- RLS：仅本人 select / insert / update；不允许 delete（删除即写墓地）
```

不在这张表上挂 `data_history` 触发器——历史版本同样只能是密文，P1 不做云端历史（见 §5.3）。

### 4.2 写入：乐观并发

推送通过 RPC `vault_put(p_items jsonb)`（SECURITY DEFINER，内部取 `auth.uid()`）：

- 每条带 `base_rev`（客户端认为的云端当前版本）与新 `rev`。
- 服务端仅当 `当前 rev = base_rev`（或行不存在且 `base_rev = 0`）时写入，否则返回冲突，附当前密文。
- 防复活：已有 `deleted_at` 的行，只接受 `rev` 更大的写入，且客户端必须显式带 `undelete: true`（与主页墓地 / 防复活触发器同一语义）。
- 同一 RPC 内调 `consume_vault_quota`（§8）检查条数与容量，超额整批拒绝。

### 4.3 拉取

`vault_pull(p_since timestamptz, p_cursor text)` 按 `updated_at` 增量分页返回密文与墓地。客户端解密后写本地。

### 4.4 冲突处理（全部在客户端）

1. 收到冲突 → 解密云端版本 → 与本地版本比较。
2. 只有一方改动（以本地记录的 `base_rev` 判断）→ 直接采用改动方。
3. 双方都改 → 默认按实体 `updatedAt` 取新者，并把落败版本存进本地冲突区，复用主页 `useSyncConflict` 的提示 UI（私密空间里展示）。
4. 解决后以 `rev = max + 1` 重新推送。

### 4.5 与现有同步的关系

- 新建独立模块 `composables/domain/vaultSync.ts`，不改 `syncPush` / `syncPull` 的 `curSpace` 判断。
- 复用：`withLock`（锁名独立：`linkvault-vault-sync`，避免与主同步互等）、`syncCircuit` 熔断、`dataOwner.isSyncAllowedFor(uid)` 总闸、`crossInstance` 多实例落盘广播。
- **锁定状态下不推不拉。**没有 VDEK 就无法加密，也无法解密拉下来的数据。本机修改在锁定前已加密落盘，推送队列存的是密文，所以锁定后仍可以推送已排队的密文——这一点比主页简单。
- 待推送队列独立：`lv_vault_sync_ops`（IDB），只存密文。

## 5. 本机静态加密

### 5.1 存储形态

- `linkvault_vault_v1` 从「明文快照」改为「密文记录集」：`{ v: 2, items: { [id]: { rev, payload } } }`。
- 解锁时一次性解密进内存（Pinia `data` 的私密快照），锁定时清空内存明文（`vaultStore.lock()` 已有清 key 与 undo 栈的逻辑，在这里追加清数据）。
- 写入时只加密改动的记录（数据规模通常远小于主页，全量解密在万条级也在可接受范围，P0 测量）。

### 5.2 锁定态的 UI

今天锁定后私密空间本来就不可进入，行为不变。差别只在于数据真正不可读了。

### 5.3 一并需要堵住的明文出口

| 出口 | 处理 |
|---|---|
| 本机历史 `lv_hist:*` | 私密空间的历史版本要么不记，要么同样加密存储；P1 先不记 |
| 撤销栈 | 已在锁定时清空（`vault.ts`），保持 |
| 搜索 Worker 缓存 / `searchCore` 索引 | 私密空间索引只在内存，锁定时销毁；不得写入任何持久缓存 |
| AI 对话 / `localRAG` | 私密内容默认不进 AI 上下文；若用户在私密空间里主动对话，只用当次内存数据并照常脱敏 |
| `errorReporter` → `error_logs` | 上报前确认不带实体内容（核对现有字段，P0） |
| 换号分仓 stash | stash 里的私密数据本就是密文，直接收纳；`ACCOUNT_SCOPED_KEYS` 登记 `lv_vault_sync_ops`、`lv_vault_sync_cursor`、`wrapped_dek_bio` |
| **移入私密空间时的主页云端残留** | **已核实存在（2026-12-09，见 §5.4）**：云端 `data_history` 的明文历史版本不随删除清理 |

### 5.4 P0 核实①结论（2026-12-09，按代码路径核对，未在线上数据上复现）

**结论：移入私密空间后，云端 `data_history` 里该条目的明文历史版本仍然保留，最多 10 个版本，免费账号保留 7 天，PRO 保留 365 天。这个问题现在就存在，与私密空间是否上云无关。**

链路：

1. `useSpaceMove` 先把数据深拷贝进私密数据集，再对主页逐条调 `permanentDeleteGroup` / `permanentDeleteBookmark`（`useSpaceMove.ts:191-192 / 254-256 / 310-311`）。
2. `_permanentDelete`（`stores/dataActionsCore.ts:170`）只清**本机**历史 `removeLocalHistory(id)`，然后把 id 记进 `_deletedIds`。
3. 推送时变成 `delete` op → `syncRemotePort.cloudbase.ts:96` 对主表做物理删除；触发器只往 `deleted_item_graveyard` 写 `(user_id, table_name, item_id)`，不含内容。
4. `data_history` 没有任何随主表删除而清理的触发器或代码：
   - 写入：每次 upsert 推送时 `_saveHistory` 写入整条快照（`syncPush.ts:410-445`），快照经 `encryptItem` 处理，**只有 `username` 是密文，title / url / notes / 组笔记全是明文**；
   - 清理：只有 ① 每条保留最近 10 版（`prune_data_history` 触发器，`20261022000009` / `…031`）、② `cleanup_expired_data` 按 `history.days` 删超期行（`20261124000002:121-133`）、③ 注销账号整体清除。没有按 item 删除的路径；前端也没有任何 `data_history` 的 delete 调用。
5. 同理，从回收站**永久删除**的条目，云端历史也会保留到期满——本机历史被清了，云端没清，两端行为不一致。

**其他云端残留**

| 位置 | 内容 | 保留 | 说明 |
|---|---|---|---|
| `data_history` | 明文快照（除 username） | 最多 10 版，7 / 365 天 | 本节主问题 |
| `db_backup`（`maintenance` 每日 `fn_create_db_backup`） | 主表全量快照 | `DB_BACKUP_KEEP_DAYS`，默认 30 天 | 只有注销账号时 `purge_backup_rows_for_user` 会清；单条移入私密空间无法也不宜逐条清备份，应在隐私政策里说明「备份保留 30 天」 |
| `deleted_item_graveyard` | 仅 id | 长期 | 无内容，可接受 |
| 对象存储里的组笔记图片 | 图片本体 | — | 见下方「顺带发现」，问题方向相反：不是残留，而是被误删 |

**顺带发现：把带图片的组移入私密空间，图片会被删掉（数据丢失，未实际复现）**

`permanentDeleteGroup`（`stores/dataActionsGroups.ts:139-145`）会调 `cleanupGroupImagesOnDelete(id, notes)`，删除笔记里引用的图片和对象存储里 `<uid>/<groupId>/` 前缀下的全部文件（`lib/imageStorage.ts:131-167`）。而 `useSpaceMove` 拷进私密空间的组**保留同一个 id 和同一份笔记 HTML**，图片 URL 原样指向这些文件。所以移动完成后，私密空间里这个组的笔记图片全部失效。`useSpaceMove.ts` 里没有任何绕过清图的处理。

**修复状态（2026-12-09，代码已改，迁移未在线上执行）**

- ✅ 云端历史：迁移 `20261209000001_purge_history_on_delete.sql` 在 `bookmarks` / `sibling_groups` 上挂 `AFTER DELETE` 触发器，按 `(user_id, item_id, item_type)` 清历史；`20261209000002_purge_orphan_history.sql` 一次性清存量孤儿历史（只清 1 小时前写入的，文件头附只读的影响行数评估 SQL）。`cloudbase/tests/rls.test.ts` 新增 6 条断言（删书签 / 删组 / 跨租户 / 软删不清 / service_role / 存量清理）。
- ✅ 图片：`permanentDeleteGroup` 新增 `{ keepImages }`。**除移入私密空间外，还发现第二个入口**：`syncLocalMerge` 拉取到远端删除时也会清图——设备 A 把组移入私密空间后，设备 B 同步到这条删除会删掉 A 私密空间里还在用的图片。两处都改为保留图片，只有本机主动彻底删除才清。回归测试 `src/__tests__/composables/useSpaceMove-images.test.ts`（撤掉修复时 4 条失败）。
- 代价：别的设备若在本机清图之前离线、清图失败，图片会成为对象存储里的孤儿文件（占空间，不丢数据）；以前远端合并会顺手补删一次，现在不会。
- ✅ 备份保留 30 天的文案：私密空间设置弹窗新增 `vaultModal.intro3`（中英）。

**修复建议（原文，与加密 2.0 解耦）**

1. **清云端历史**：移入私密空间与回收站永久删除时，对涉及的 item id 调 `dbFrom('data_history').delete().eq('user_id', uid).in('item_id', ids)`（RLS 已允许本人删除自己的历史）。删除失败要进重试队列，不能静默放弃；未登录或锁定时排队，等可同步时再执行。更稳妥的做法是在数据库里加一个主表 `AFTER DELETE` 触发器，统一清除同 `user_id + item_id` 的历史行，这样任何删除入口都不会漏。
2. **移动时保留图片**：`permanentDeleteGroup` 增加 `{ keepImages: true }` 选项，`useSpaceMove` 调用时传入。补一条单测：移入私密空间不调用 `cleanupGroupImagesOnDelete`。
3. **文案**：「移入私密空间」的提示里说明云端每日备份最长保留 30 天。
4. 加密 2.0 上线后，私密组的图片问题按 §3 / §9 第 2 条另行处理（图片本体在存储桶里仍是明文）。

## 6. 服务端能看到什么（威胁模型）

| 服务端 / 数据库泄露者能看到 | 看不到 |
|---|---|
| 是否启用私密空间同步 | 任何标题、网址、备注、分类名、属性名 |
| 条数、每条补齐后的大小档位 | 每条是书签还是组还是分类（类型在密文里） |
| 每条的创建 / 修改 / 删除时间、写入设备标识 | 记录之间的关系（组含哪些书签、父子书签） |
| 包装后的 VDEK 与 KDF 参数 | VDEK、保险柜密码、恢复密钥 |

- **离线暴力破解**：拿到 `vault_keys.pw` 的攻击者可以离线尝试密码，强度完全取决于保险柜密码。设置时要求最低强度（沿用主密码规则），并把 PBKDF2 迭代数放进 `kdf` 字段，便于以后升级或换 Argon2id（WASM）。
- **服务端篡改**：AAD 绑定 `user_id | id | rev`，挪动、替换、回滚都会解密失败；客户端把「解密失败」当作告警上报（只报 id 与原因，不报内容），不静默丢弃。
- **服务端删除 / 拒绝服务**：无法防御，本地仍有完整密文副本。

## 7. 开启流程与迁移

开关默认关闭，入口：设置 → 私密空间 → 「多设备同步（加密）」。

1. 校验保险柜已解锁、已登录、权益允许（§8）。
2. **强制生成并确认恢复密钥**：没有恢复密钥的老用户必须生成一个，复用 `recoveryKeyPDF` 导出，并要求输入其中一段完成确认。文案明确：「忘记保险柜密码且丢失恢复密钥，云端与本机的私密数据都将永久无法恢复，与链也无法帮你找回。」
3. 生成 VDEK，写 `user_security.vault_keys`。
4. 本机明文快照逐条加密，写回本地新格式（先写新键、校验可完整解密后再删旧明文，中途失败可回退）。
5. 加密记录入推送队列，后台上传，进度可见。
6. 其他设备：首次进入私密空间时发现云端有 `vault_keys.v = 2` → 输入保险柜密码解出 VDEK → 拉取 → 若本机也有旧明文私密数据，先加密，再按 §4.4 与云端合并（id 相同按冲突处理，不同则并集）。

**只想本机加密、不想上云**：步骤 1～4 单独可用（本机加密 2.0），作为免费能力（§8）。

**关闭同步**：停止推拉；可选「同时删除云端私密数据」，删除 = 调 RPC 清空本人 `vault_items` 并清 `vault_keys` 的云端副本（本机保留）。这是不可逆操作，需二次确认。

## 8. 权益

服务端看不到内容，但**看得到条数和字节数**，所以配额能真正执行，符合「先有执行点再展示」。

| 键 | free | PRO | 执行点 |
|---|---|---|---|
| `vault.sync` | `false` | `true` | `vault_put` / `vault_pull` 入口经 `resolve_entitlement` 判定；过期回落后**仍可拉取与删除**（保证数据可取回），只拒绝新增与修改 |
| `vault.items.max` | — | 待定（如 5000） | `vault_put` 内按 `count(*) where deleted_at is null` 判定 |
| `vault.bytes.max` | — | 待定（如 50 MB） | `vault_put` 内按 `sum(size)` 判定 |

- 本机加密 2.0（不上云）对所有用户免费：它是安全修复，而且本地无法执行收费。
- 降级（PRO 过期）后的行为必须明确写进购买页与法律文档：云端数据保留 N 天可下载，之后按 `maintenance` 清理，与 `history.days` 的处理方式对齐。具体天数待产品定。

## 9. 风险与开放问题

1. **永久丢数据的客服压力**：零知识意味着与链帮不了忘密码的用户。缓解：开启时强制恢复密钥；设置页常驻「恢复密钥是否已保存」的状态；长期未解锁时提醒。
2. **笔记图片未加密**（§3）：P1 是否接受「图片不加密 + 明确提示」，还是把图片客户端加密列为上云的前置条件？建议前者，P3 补。
3. **规模**：私密空间若被当成第二个主库（上万条），全量解密的解锁耗时需要在 P0 实测；必要时改为按分类懒解密。
4. **审计 / 合规**：隐私政策要补充「私密空间加密同步：我们只保存无法解读的密文」；ICP 经营说明里不涉及。
5. **MCP**：与 `MCP_OPEN_API_DESIGN.md` 的结论一致——私密内容只能经 L1 浏览器桥、在已解锁实例里检索；云轨 `kb-api` 永远不读 `vault_items`（不授予任何 `api_*` RPC 访问权）。

## 10. 与主页 E2E 的关系

本设计只给私密空间引入信封加密。主页凭证层（`username` / `password`）仍是主密码直接派生 key、改密全量重加密。私密空间的实现（VDEK 包装、`kid`、AAD、轮换）验证稳定后，可以作为主页 E2E 升级的样板，但**不在本期范围**。

## 11. 分期

| 期 | 内容 | 验收 |
|---|---|---|
| **P0 核实**（1～2 天） | ① 移入私密空间后，云端 `data_history` 是否仍有明文；② 万条私密数据全量加解密耗时（桌面 / 中端手机）；③ `error_logs` 上报字段是否可能带实体内容；④ 现有用户中启用保险柜的人数与私密数据规模（决定迁移策略） | **已完成（2026-12-09），结论见 §11.1** |
| **P1 本机加密 2.0** | VDEK + 包装、`vault_keys`、本地密文存储、解锁 / 锁定 / 改密 / 恢复、旧明文迁移、生物识别改造；修掉 P0 发现的明文出口 | 单测覆盖密钥体系全路径；E2E：锁定态 IDB 中无明文（直接读 IDB 断言） |
| **P2 加密上云** | `vault_items` 表与 RPC、`vaultSync`、冲突 UI、权益键与执行点、开启 / 关闭流程、`test:db` 断言（越权读、配额拒绝、防复活、AAD 挪动检测） | `cloudbase-security.spec.ts` 从「不上云」改为「云端只有密文」；`cloudbaseMock` 多设备用例：两台设备同步、离线冲突、改密后另一设备解锁 |
| **P3 增强** | VDEK 轮换、笔记图片客户端加密、云端密文历史版本（PRO） | — |

### 11.1 P0 核实结论（2026-12-09）

**① 云端历史残留**：存在，已修复并上线，详见 §5.4（触发器 `20261209000001`，存量清理 `20261209000002` 删除 148 行）。

**② 加解密耗时**（本机 Node 22 WebCrypto，单条明文约 570 B，按 256 B 档补齐）：

| 条数 | 补齐后密文 | 逐条串行加密 | 并发解密 + JSON.parse |
|---|---|---|---|
| 1,000 | 0.75 MB | 35 ms | 15 ms |
| 10,000 | 7.5 MB | 297 ms | 148 ms |
| 50,000 | 37 MB | 1.5 s | 0.8 s |

按中端手机慢 5～10 倍估算，万条全量解密约 1 秒，解锁耗时的大头仍是 PBKDF2（60 万次）。结论：**P1 采用解锁时全量解密即可**，不必按分类懒解密；补齐带来约 35% 的体积开销，计入 `vault.bytes.max` 的定价考量。手机实测留到 P1 的 E2E 阶段。

**③ 错误上报**：`reportError` 只上报 message / stack / 组件名 / 脱敏 URL（只留 origin + path）/ UA，**没有结构化通道会带出实体内容**。残余风险在错误消息本身：V8 的 `JSON.parse` 报错会附带出错位置附近的原文片段，`String(非 Error 对象)` 也可能把对象内容拼进去。P1 的要求：私密空间加解密与解析路径一律用固定文案的错误（如「私密记录解析失败 id=…」）包住原始异常再抛，不把原始 message 外传。

**④ 启用规模**：统计时发现 **线上 `user_security` 根本没有 `vault_canary` 列**（Supabase 时代有，CloudBase 迁移漏建）。接口直接返回 `42703 column does not exist`，于是：

- 已登录用户设置私密空间密码**每次都失败**（「设置失败，请重试」）；只有未登录时设置、之后才登录的用户在用（解锁优先读本地 canary）；
- 失败被 `_saveCanaryData` 静默吞掉，`error_logs` 里一条记录都没有；
- 因此云端无从统计启用人数——私密空间的实际使用者应当极少，**P1 的旧明文迁移影响面很小**，可以按「默认迁移」处理（§12 第 4 条）。

修复：`52456900`（迁移 `20261209000003` 补列 + 列级 UPDATE 授权；云端写失败改为上报 `component=vault`）。**迁移需在线上执行后才生效**。修复后可用 `select count(vault_canary) from user_security` 观察启用人数。

## 12. 待产品决定

1. `vault.sync` 是否 PRO 专属？免费档是否给少量条数？
2. PRO 过期后云端私密数据保留多少天？
3. 笔记图片未加密时，是否允许私密空间开启同步？
4. 是否把「本机加密 2.0」作为安全修复，在 P1 完成后对所有已启用保险柜的用户**默认迁移**（不需要用户操作），还是让用户手动开启？建议默认迁移：它不改变任何使用方式，只让本机数据不再是明文。
