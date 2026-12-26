/**
 * persist.ts — 持久化层（IDB 权威 + localStorage 缓存）
 *
 * 架构变更（2026-07）：
 * - IndexedDB 是权威数据存储
 * - localStorage 仅作快速启动缓存（尽力同步）
 * - `_writeSeq`：进程内单调写入序号（可比多端/缓存新旧）
 * - `_schemaVersion`：仅 migrations 读写的 schema 版本（与 writeSeq 分离，QUAL-01）
 * - 写入策略：IDB 先写 → 成功后再写 localStorage（尽力），
 *   任一失败不回滚另一端（不阻塞主流程）
 *
 * 私密空间（加密 2.0 P1，2026-12-09，docs/VAULT_CLOUD_SYNC_DESIGN.md）：
 * - 落盘一律是 VDEK 加密的信封（lib/vaultCrypto），没有密钥（锁定态）时拒绝写入，绝不写明文；
 * - 不再写 localStorage 缓存，写入成功后顺手删掉旧版遗留的明文缓存；
 * - 读到信封但锁定 / 密钥不匹配 / 认证失败时抛 Vault*Error，**不得**降级成 null：
 *   调用方若把 null 当成空库再保存，会用空数据覆盖掉真实的密文。
 * - 读到旧版明文且当前有密钥时，立即以密文回写（旧数据就地迁移）。
 */

/** 私密空间读取失败的三类错误：调用方必须中止，而不是当成空库 */
export function isVaultAccessError(e: unknown): boolean {
  return e instanceof VaultLockedError || e instanceof VaultKeyMismatchError || e instanceof VaultDecryptError
}
import { STORAGE_KEY, STORAGE_KEY_VAULT, DEFAULTS, buildSeedDefaults } from '../config/constants.js'
import { runMigrations, CURRENT_SCHEMA_VERSION } from './migrations.js'
import { acknowledgeSnapshot, idbGet, idbRead, idbSet } from './storage.js'
import { mirrorDirty, rememberDirty } from './dirtyPersist.js'
import { getDataOwner, isWriteAllowed } from '../lib/dataOwner.js'
import { salvageAppData } from '../lib/salvage.js'
import { safeRemoveItem } from '../lib/storageSafe.js'
import { AppDataSchema } from '../schemas.js'
import { cloneDeep } from '../lib/clone.js'
import { getVaultKeyForPersist, vaultBases } from '../lib/vaultKeyRing.js'
import {
  encryptSnapshot, decryptSnapshot, isVaultEnvelope,
  VaultLockedError, VaultKeyMismatchError, VaultDecryptError,
} from '../lib/vaultCrypto.js'
import type { AppData } from '../types.js'
import type { Space } from './ui.js'
import { INSTANCE_ID } from '../lib/crossInstance.js'
import { idsOf, mergeMarks, mergeTabs } from './tabMerge.js'
import { writeUnsaved, clearUnsaved, recoverUnsaved, metaOf, type SaveMeta } from './unsavedRescue.js'

/** 数据空间 → 本地存储键映射。主页与私密空间物理隔离：各自独立 localStorage 与 IDB 键 */
const _keys = {
  main: { ls: STORAGE_KEY, idb: 'linkvault_v2' },
  vault: { ls: STORAGE_KEY_VAULT, idb: 'linkvault_vault_v1' },
} as const
function _keyOf(space: Space, kind: 'ls' | 'idb'): string {
  const s: Space = space === 'vault' ? 'vault' : 'main'
  return _keys[s][kind]
}

/** 进程内单调写入序号（不表示 schema 版本） */
let _writeSeq = 0

export interface StorageInfo {
  size: number
  percent: number
  label: string
}

export function _stamp(data: AppData) {
  const safeData = data && typeof data === 'object' ? data : ({} as AppData)
  const existingSeq = (safeData as { _writeSeq?: number })._writeSeq
  if (typeof existingSeq === 'number' && existingSeq >= _writeSeq) {
    _writeSeq = existingSeq
  }
  _writeSeq++
  // 保留已有 _schemaVersion；禁止用 writeSeq 覆盖
  const schema =
    typeof (safeData as { _schemaVersion?: number })._schemaVersion === 'number'
      ? (safeData as { _schemaVersion?: number })._schemaVersion
      : CURRENT_SCHEMA_VERSION
  return {
    ...safeData,
    _writeSeq,
    _schemaVersion: schema,
    // 兼容旧读者：_dataVersion 不再作迁移门控，仅镜像 writeSeq
    _dataVersion: _writeSeq,
    _savedAt: Date.now(),
  }
}

// ── 写入 ──

/**
 * 保存数据到 IDB（权威）和 localStorage（缓存）
 * IDB 写入失败返回 false，localStorage 失败不阻塞
 */
let _saveChain: Promise<boolean> = Promise.resolve(true)

/** 主页数据：本实例最近一次读到 / 写成功的版本 */
let _base: SaveMeta | null = null
/** 与 _base 同一时刻的全部条目 id，用来分辨「对方新增」与「本页删除」 */
let _baseIds = new Set<string>()
const _verOf = (m: SaveMeta | null) => m ? `${m.at}:${m.seq}:${m.by ?? ''}` : ''

/**
 * 重新载入前调用；返回的函数在「读了但没采用」时恢复基准。
 * 内存仍是旧内容却把基准推进到新版本，下次保存就会误以为没有落后而整份覆盖。
 */
export function holdBase(): () => void {
  const base = _base, ids = _baseIds
  return () => { _base = base; _baseIds = ids }
}

let _onMerged: (() => void) | null = null
/** 本页保存时发现落后、已与库里合并：内存仍是旧的，需要重新载入 */
export function onTabMerged(cb: () => void): () => void {
  _onMerged = cb
  return () => { if (_onMerged === cb) _onMerged = null }
}
/** 主页数据：还没写完的保存数，以及最近一次是否失败 */
let _writing = 0
let _lastFailed = false
/** 主页数据还有保存没写完 */
export const isSavingMain = (): boolean => _writing > 0
/** 卸载前写下的未落库记录序号；0 = 没有 */
let _unsavedSeq = 0

/**
 * 页面即将卸载 / 切后台：同步留一份快照。排队中的保存可能来不及写完，
 * 有未落库的编辑（或调用方仍有防抖中的保存）时额外留下找回记录，下次启动由 loadData 并回。
 */
export function saveBeforeUnload(data: AppData, space: Space, pending: string, hasTimer: boolean): void {
  if (space === 'vault' || _fenced('saveBeforeUnload')) return
  if (!_writing && !_lastFailed && !hasTimer) {
    saveToLocalStorage(data, space)
    return
  }
  const stamped = _stamp(data)
  _unsavedSeq = stamped._writeSeq
  try { writeUnsaved(stamped, _base, pending, _keyOf(space, 'ls')) } catch (e) {
    console.warn('[persist] 未落库编辑的快照写入失败:', (e as Error).message)
  }
}

/**
 * 账号分仓写入围栏：本实例内存数据已不属于当前归属账号（别的实例/本实例已换仓）时
 * 拒绝一切落盘，防止把上一个账号的内存快照写进新账号的仓。见 lib/dataOwner.ts。
 * 放在真正执行写入的时刻判定（_saveChain 排队期间可能已换仓）。
 */
function _fenced(where: string): boolean {
  if (isWriteAllowed()) return false
  console.warn(`[persist] ${where}：本地数据归属已变更，拒绝落盘（等待重载）`)
  return true
}

async function _saveVaultEncrypted(data: AppData): Promise<boolean> {
  const dk = getVaultKeyForPersist()
  if (!dk) {
    console.error('[persist] 私密空间已锁定，拒绝以明文落盘')
    return false
  }
  const stamped = _stamp(data)
  try {
    const env = await encryptSnapshot(dk, { ...stamped, _vaultBase: vaultBases.get(dk) })
    const ok = await idbSet(_keyOf('vault', 'idb'), env)
    if (!ok) {
      console.error('[persist] 私密空间 IDB 写入失败（idbSet 返回 false），数据未保存')
      return false
    }
  } catch {
    console.error('[persist] 私密空间加密落盘失败，数据未保存')
    return false
  }
  // 旧版会在 localStorage 留一份明文缓存：加密落盘成功后删掉
  try { localStorage.removeItem(_keyOf('vault', 'ls')) } catch { /* ignore */ }
  return true
}

async function _saveDataCore(data: AppData, space: Space, pending?: string): Promise<boolean> {
  if (_fenced('saveData')) return false
  if (space === 'vault') return _saveVaultEncrypted(data)
  const stamped = _stamp(data)

  // L14 修复：旧实现先 JSON.parse(JSON.stringify(stamped)) 给 IDB 再 JSON.stringify(stamped)
  // 写 localStorage，同一 stamped 对象走两遍 JSON 字符串化，大数据集下是双倍序列化主线程开销。
  // 复用同一份 raw 字符串：IDB 走 JSON.parse(raw) 得纯对象，localStorage 直接存 raw。
  // 旧实现把 stringify 放在 try 外：循环引用 / BigInt / 抛错 getter 会直接 reject，
  // 调用方（app.save / switchSpace）没有 onRejected → unhandled rejection + 静默丢写。
  // 序列化失败与 IDB 写入失败一样如实返回 false。
  let raw
  try {
    raw = JSON.stringify(stamped)
  } catch (e) {
    console.error('[persist] 快照序列化失败，数据未保存:', e)
    return false
  }
  const idbKey = _keyOf(space, 'idb')
  const lsKey = _keyOf(space, 'ls')
  const meta: SaveMeta = metaOf({ ...stamped, _savedBy: INSTANCE_ID })
  const ids = idsOf(stamped)
  let merged = false

  // IDB 权威写入
  try {
    const plain = JSON.parse(raw)
    if (pending) plain._pendingSync = pending
    plain._savedBy = INSTANCE_ID
    const ok = await idbSet(idbKey, plain, {
      base: _verOf(_base),
      next: _verOf(meta),
      resolve: (current) => {
        if (!_base || !current || _verOf(metaOf(current)) === _verOf(_base)) return plain
        const marks = mergeMarks((current as { _pendingSync?: string })._pendingSync, pending)
        const both = mergeTabs(plain, current, _baseIds)
        raw = JSON.stringify(both)
        pending = marks
        merged = true
        // 不署本页的名：内容已不只是本页那份，找回未写完的编辑时不能当成本页旧快照来覆盖
        return { ...both, _pendingSync: marks, _savedBy: INSTANCE_ID + ':merged' }
      },
    })
    // idbSet 现在如实返回 false（见 storage.ts）；旧实现吞错致此处恒为 true，
    // 使 app.ts 的「存储不可用」toast 永不触发——隐私模式/配额满时数据丢失无提示。
    if (!ok) {
      console.error('[persist] IDB 写入失败（idbSet 返回 false），数据未保存')
      return false
    }
  } catch (e) {
    console.error('[persist] IDB 写入失败，数据未保存:', e)
    return false
  }

  if (merged) {
    // 内存还是旧的：基准保持不动，重新载入之前的每次保存都继续合并
    const notify = _onMerged
    if (notify) setTimeout(notify, 0)
  } else {
    _base = meta
    _baseIds = ids
  }
  if (pending) mirrorDirty(pending)
  if (_unsavedSeq) {
    // 这次写完的是切后台之前排队的旧快照：缓存里那份更新，留着
    if (stamped._writeSeq < _unsavedSeq) return true
    _unsavedSeq = 0
    clearUnsaved()
  }
  // localStorage 尽力同步（静默失败），复用已序列化的 raw 免去第二次 stringify
  try {
    localStorage.setItem(lsKey, raw)
  } catch {
    // localStorage 满时静默清空缓存，防止回退时读到极度陈旧的脏数据
    try { localStorage.removeItem(lsKey) } catch { /* ignore */ }
  }

  return true
}

export async function acknowledgeDirty(revision: string) {
  await _saveChain
  if (isWriteAllowed()) await acknowledgeSnapshot(revision)
}

export function saveData(data: AppData, space: Space = 'main', pending?: string): Promise<boolean> {
  const op = () => _saveDataCore(data, space, pending)
  _saveChain = _saveChain.then(op, op)
  if (space === 'main') {
    _writing++
    const settle = (ok: boolean) => { _writing--; _lastFailed = !ok }
    void _saveChain.then(settle, () => settle(false))
  }
  return _saveChain
}

/** 仅写 localStorage（用于备份/导出场景） */
export function saveToLocalStorage(data: AppData, space: Space = 'main'): boolean {
  if (_fenced('saveToLocalStorage')) return false
  // 私密空间不写 localStorage（那里只能是明文）
  if (space === 'vault') return false
  try {
    const stamped = _stamp(data)
    localStorage.setItem(_keyOf(space, 'ls'), JSON.stringify(stamped))
    return true
  } catch (e) {
    console.warn('[persist] localStorage save failed:', (e as Error).message)
    return false
  }
}

/** 仅写 IDB（用于显式备份 / localStorage→IDB 回填）
 *  返回是否写入成功。备份场景同样不应静默吞掉 IDB 失败（隐私模式/配额满），
 *  否则用户以为「已备份到本地」实则没落库——与 saveData 对齐如实上报。 */
export async function saveToIDB(data: AppData, space: Space = 'main'): Promise<boolean> {
  if (_fenced('saveToIDB')) return false
  if (space === 'vault') return _saveVaultEncrypted(data)
  const stamped = _stamp(data)
  const plain = cloneDeep(stamped)
  try {
    const ok = await idbSet(_keyOf(space, 'idb'), plain)
    if (!ok) {
      console.warn('[persist] saveToIDB：IDB 写入失败（idbSet 返回 false）')
      return false
    }
    return true
  } catch (e: unknown) {
    console.warn('[persist] IDB save failed:', e instanceof Error ? e.message : e)
    return false
  }
}

// ── 损坏数据 ──

export interface DamageReport {
  /** 去掉 / 修补的记录数；整库读不出来时都是 0 */
  dropped: number
  repaired: number
  /** 损坏前的原始内容，供用户下载 */
  raw: string
}

let _damage: DamageReport | null = null
/** 本次读到过整库读不出来的数据：之后只能给空库，不能给示例数据 */
let _unreadable = false

/** 取走最近一次的损坏报告（只报一次） */
export function takeDamageReport(): DamageReport | null {
  const d = _damage
  _damage = null
  return d
}

/**
 * 处理坏数据之前先把原始内容另存一份（随后的保存会盖掉主数据键）。
 * 键名带归属账号，换号后不会混在一起。
 */
async function _quarantine(raw: unknown, dropped = 0, repaired = 0): Promise<void> {
  let text = ''
  try { text = typeof raw === 'string' ? raw : JSON.stringify(raw) } catch { /* 无法序列化时仍存对象 */ }
  _damage = { dropped, repaired, raw: text }
  // 让下次拉取走全量：云端完好的副本能补回来
  safeRemoveItem('lv_sync_cursor')
  if (!await idbSet(`linkvault_corrupt:${getDataOwner()}:${Date.now()}`, raw)) {
    console.error('[persist] 损坏数据另存失败')
  }
}

function _emptyLibrary(): AppData {
  const seed = cloneDeep(buildSeedDefaults())
  return {
    bookmarks: [], siblingGroups: [], customAttributes: [],
    categories: seed.categories.filter(c => c.id === 'all' || c.id === 'uncategorized'),
  }
}

/** 主页数据迁移后仍不合格：另存原始内容，去掉 / 修补坏记录后再校验。fresh 须是未被迁移改动过的副本 */
function _salvageMain(fresh: object, raw: unknown): AppData | null {
  const s = salvageAppData(fresh, { repair: true })
  void _quarantine(raw, s.dropped, s.repaired)
  const d = s.data as unknown as AppData
  runMigrations(d, d)
  const parsed = AppDataSchema.safeParse(d)
  return parsed.success ? parsed.data : null
}

function _cacheIsIntact(): boolean {
  try {
    const d = JSON.parse(localStorage.getItem(_keyOf('main', 'ls')) || 'null')
    if (!d || !Array.isArray(d.bookmarks) || !Array.isArray(d.siblingGroups)) return false
    const result = { ...d, categories: d.categories || [], customAttributes: d.customAttributes || [] }
    runMigrations(result, result)
    return AppDataSchema.safeParse(result).success
  } catch { return false }
}

// ── 读取 ──

/**
 * 加载数据：优先 IDB（权威），回退 localStorage
 * recover：仅应用启动时传 true，并回上次卸载时还没写完的编辑
 */
export async function loadData(space: Space = 'main', recover = false): Promise<AppData> {
  const idbData = await loadFromIDB(space)
  if (idbData) {
    if (!recover || space !== 'main' || !isWriteAllowed()) return idbData
    // 上次刷新 / 关页时还没写完的编辑
    const found = recoverUnsaved(idbData, _stored.meta, _stored.pending, _keyOf(space, 'ls'))
    if (!found) return idbData
    rememberDirty(found.data, found.pending)
    if (await saveData(found.data, space, found.pending)) found.done()
    return found.data
  }

  const lsData = loadFromLocalStorage(space)
  if (lsData && Array.isArray(lsData.bookmarks)) {
    // localStorage → IDB 异步回填（排入 _saveChain，避免并发写入覆盖）
    saveData(lsData, space).catch((e) => {
      console.warn('[persist] localStorage → IDB backfill failed:', e)
    })
  }
  return lsData
}

export function loadFromLocalStorage(space: Space = 'main'): AppData {
  const lsKey = _keyOf(space, 'ls')
  try {
    const raw = localStorage.getItem(lsKey)
    if (raw) {
      const d = JSON.parse(raw)
      // C2 修复：旧版 data 可能缺 isExpanded/updatedAt/createdAt 等 migrations 步骤 6/7
      // 本应补齐的字段。若在 runMigrations 之前用 AppDataSchema.safeParse 做严格校验，
      // 这些必填字段缺失会令整条 safeParse 失败，下方回退 DEFAULTS 会把用户全部书签/
      // 分组替换为默认示例数据丢弃。改为仅做轻量结构性检查（是对象且含核心数组），
      // 先让 runMigrations 补齐缺失字段，再用 schema 校验；只有结构彻底无法识别时
      // 才回退 DEFAULTS，避免把"可被迁移修复的旧数据"误判为"损坏数据整体丢弃"。
      if (!d || typeof d !== 'object' || !Array.isArray(d.bookmarks) || !Array.isArray(d.siblingGroups)) {
        console.warn('[persist] localStorage data structure invalid')
        if (space === 'vault') return cloneDeep(buildSeedDefaults())
        _unreadable = true
        void _quarantine(raw)
        return _emptyLibrary()
      }
      const result: AppData = {
        ...d,
        categories: d.categories || DEFAULTS.categories.slice(),
        bookmarks: d.bookmarks || [],
        customAttributes: d.customAttributes || [],
        siblingGroups: d.siblingGroups || []
      }
      let needsPersist = false
      let data: AppData | null = null
      try {
        needsPersist = runMigrations(result, result)
        const parsed = AppDataSchema.safeParse(result)
        if (parsed.success) data = parsed.data
      } catch (e) { console.warn('[persist] localStorage migration failed:', (e as Error).message) }
      if (!data) {
        // 迁移后仍不合格：坏记录单独处理，不把整库换成示例数据
        if (space === 'vault') return cloneDeep(buildSeedDefaults())
        data = _salvageMain(JSON.parse(raw), raw)
        needsPersist = true
      }
      if (data) {
        if (needsPersist) saveToLocalStorage(data, space)
        return data
      }
      _unreadable = true
    }
  } catch (e) {
    console.warn('[persist] localStorage load failed:', (e as Error).message)
    const raw = space === 'vault' ? null : localStorage.getItem(lsKey)
    if (raw) {
      _unreadable = true
      void _quarantine(raw)
    }
  }
  return space === 'main' && _unreadable ? _emptyLibrary() : cloneDeep(buildSeedDefaults())
}

/** loadFromIDB('main') 最近读到的版本与待同步标记，供 loadData 判断能否并回未落库的编辑 */
let _stored: { meta: SaveMeta; pending?: string } = { meta: metaOf(null) }

export async function loadFromIDB(space: Space = 'main'): Promise<AppData | null> {
  const idbKey = _keyOf(space, 'idb')
  try {
    // 私密空间读失败必须报错：返回 null 会被当成空库，随后的保存就把原有内容盖掉了
    let idbData = space === 'vault'
      ? await idbRead(idbKey).catch(() => { throw new VaultDecryptError() })
      : await idbGet(idbKey)
    let fromEnvelope = false
    if (space === 'vault' && isVaultEnvelope(idbData)) {
      const dk = getVaultKeyForPersist()
      if (!dk) throw new VaultLockedError()
      idbData = await decryptSnapshot(dk, idbData)
      if (idbData?._vaultBase) vaultBases.set(dk, idbData._vaultBase)
      else vaultBases.delete(dk)
      fromEnvelope = true
      // 解出来却不是数据集结构：按解密失败处理（不能返回 null 让上层当空库覆盖）
      if (!idbData || typeof idbData !== 'object' || !Array.isArray(idbData.bookmarks) || !Array.isArray(idbData.siblingGroups)) {
        throw new VaultDecryptError()
      }
    }
    if (space === 'main' && idbData != null && (!Array.isArray(idbData.bookmarks) || !Array.isArray(idbData.siblingGroups))) {
      console.warn('[persist] IDB data structure invalid, falling back to localStorage')
      _unreadable = true
      await _quarantine(idbData)
      return null
    }
    if (idbData && idbData.bookmarks) {
      // C2（与 loadFromLocalStorage 同因）：IDB 虽是自写自读的权威源，但旧版数据可能缺
      // migrations 步骤 6/7 本应补齐的 isExpanded/updatedAt/createdAt。若在 runMigrations
      // 之前用 AppDataSchema.safeParse 做严格校验，必填字段缺失会令整条失败并回退 null，
      // loadData 进一步回退到 localStorage（同样失败）→ DEFAULTS，用户数据全丢无自愈。
      // 改为轻量结构性检查，先迁移补齐，再用 schema 校验；结构彻底无法识别才回退。
      if (typeof idbData !== 'object' || !Array.isArray(idbData.bookmarks) || !Array.isArray(idbData.siblingGroups)) {
        console.warn('[persist] IDB data structure invalid, falling back to localStorage')
        return null
      }
      const meta = metaOf(idbData)
      if (space === 'main') { _base = meta; _baseIds = idsOf(idbData) }
      if (!Array.isArray(idbData.categories)) idbData.categories = DEFAULTS.categories.slice()
      if (!Array.isArray(idbData.customAttributes)) idbData.customAttributes = []
      // 与 loadFromLocalStorage 一样跑 runMigrations：IDB 是权威源，用户从旧版本升级时
      // 早期数据 _dataVersion 可能缺失/< CURRENT_VERSION，若 IDB 加载分支不迁移，旧格式数据
      // （文本笔记未转 HTML、categoryId=CAT_ALL、缺 updatedAt 等）会直入 store 且永不被清洗
      // —— 后续每次 saveData 盖新 _dataVersion 反而把脏数据「冻结」。两条加载路径行为必须一致。
      // 迁移后需回写，否则下次加载仍走旧分支。
      //
      // H18 修复：必须在**同一对象**上跑 runMigrations（即 runMigrations(idbData, idbData)）。
      // Zod v4 的 AppDataSchema.safeParse 对 z.object/z.record/z.array 元素返回**新引用**，
      // 若用 parsed.data 作为迁移结果目标，migrations step2 的属性 id 重映射
      // (b.attributes[keep.id] = b.attributes[a.id]; delete b.attributes[a.id])
      // 写的是 idbData.bookmarks[i].attributes，不会反映到 parsed.data.bookmarks，
      // 导致 customAttributes 去重生效但 bookmark 仍引用旧 attr id，boolean 标记永久失联；
      // 且随后 _schemaVersion 被钉为 CURRENT 再不迁移。在原对象上迁移后再 parse 得清洗副本返回。
      let needsm = false
      let data: AppData | null = null
      try {
        needsm = runMigrations(idbData, idbData as unknown as AppData)
        const parsed = AppDataSchema.safeParse(idbData)
        if (parsed.success) data = parsed.data
      } catch (e) { console.warn('[persist] IDB migration failed:', (e as Error).message) }
      if (!data && fromEnvelope) {
        // 不打印 issues：其中可能带私密字段原文
        console.warn('[persist] 私密空间数据校验失败')
        throw new VaultDecryptError()
      }
      if (!data && space === 'main') {
        // 坏记录单独处理。重新读一份：上面的迁移可能已改动 idbData
        const fresh = await idbGet(idbKey)
        const raw = await idbGet(idbKey)
        if (!fresh || !raw) return null
        // 缓存里有完好副本时用它，比修补坏记录更完整
        if (_cacheIsIntact()) {
          await _quarantine(raw)
          _damage = null
          return null
        }
        data = _salvageMain(fresh, raw)
        needsm = true
      }
      if (!data) return null
      // L3 修复：迁移结果必须 await 落库后再返回，否则隐私模式/IDB 临时不可用时 saveToIDB
      // 静默失败，本次会话看到内存迁移态但下次刷新仍读旧未迁移态（_schemaVersion 未落库）。
      // 旧版明文私密数据 + 当前有密钥 → 立即以密文回写（就地迁移）
      const migrateVault = space === 'vault' && !fromEnvelope && !!getVaultKeyForPersist()
      const pending = space === 'main' && typeof idbData._pendingSync === 'string' ? idbData._pendingSync : undefined
      if (pending) rememberDirty(data, pending)
      if (needsm || migrateVault) await saveData(data, space, pending)
      if (space === 'main') _stored = { meta, pending }
      return data
    }
  } catch (e) {
    if (isVaultAccessError(e)) throw e
    console.warn('[persist] IDB load fallback:', (e as Error).message)
  }
  return null
}

export function getStorageInfo(data: AppData): StorageInfo {
  try {
    const bytes = new Blob([JSON.stringify(data)]).size
    const sizeKB = bytes / 1024
    // IndexedDB usually provides hundreds of MBs. Assuming a soft limit of 500MB (524288000 bytes) instead of 5MB.
    const percent = Math.min(100, Math.round(bytes / 524288000 * 100))
    return {
      size: sizeKB, percent,
      label: sizeKB < 1024
        ? sizeKB.toFixed(1) + ' KB'
        : (sizeKB / 1024).toFixed(1) + ' MB'
    }
  } catch (e) { console.warn('[persist] storage info error:', e); return { size: 0, percent: 0, label: '0 KB' } }
}
