/**
 * useDataIO — 数据导入导出
 * 从 store actions 提取。分享与 Fork 见 useDataShare.ts。
 *
 * A3: 支持多格式导入（LinkVault JSON、Chrome HTML、Raindrop JSON、CSV）
 */
import { useDataStore, _cancelPendingHist, DGM_KEY, DAM_KEY } from '../../stores/data.js'
import { saveAppData, debouncedSaveAppData } from '../../stores/app.js'
import { useUIStore } from '../../stores/ui.js'
import { toast, toastWithAction, toastWithUndo, showConfirm } from '../../lib/toast.js'
import { t, tN } from '../../i18n/index.js'
import { downloadFile, dateStamp } from '../../lib/download.js'
import { esc as escHtml } from '../../utils.js'

import { ATTR_IS_GROUP, CAT_UNCATEGORIZED } from '../../config/constants.js'
import { clearSearchCache } from '../../lib/search.js'
import { markOrganizePending } from '../../lib/retentionPrompts.js'
import { buildSeedDefaults } from '../../config/constants.js'
import { clearAllSyncOps } from '../../stores/storage.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useVaultStore } from '../../stores/vault.js'
import { useUndoStore } from '../../stores/undo.js'
import { safeGetItem, safeSetItem, safeJsonParse } from '../../lib/storageSafe.js'
import { __testPendingSync } from './syncPending.js'
import { clearGroupBases } from '../../lib/groupMembers.js'
import { normalizeSyncUrl } from './syncDedup.js' // 缺陷11：导入与同步共用同一 URL 内容键
import { newId } from '../../lib/newId.js'
import { cloneDeep } from '../../lib/clone.js'
import type { MasterCanary } from '../../lib/masterKey.js'
import { salvageAppData } from '../../lib/salvage.js'
import { planImport, planCategories, planAttributes, planBookmarks, planGroups, type ImportPlan, type BookmarkPlan, type Planned } from './importPlan.js'
import { readPurged } from '../../lib/purgedIds.js'
import { getDataOwner, UNKNOWN_OWNER } from '../../lib/dataOwner.js'
import type { AppData, Bookmark } from '../../types.js'
import { summarizeAgainstStore } from './folderImportChoice.js'
import { askImportPreview, type FolderMode, type RestoreRef } from '../../stores/importPreview.js'
import { buildImportPreview, describePlan } from './importPreview.js'
import { prepareSecrets, type SecretResult } from './importSecrets.js'
import { pullChanges } from './syncPull.js'
import { captureBeforeImport, rollbackImport, recordImport, undoLastImport, patchItem } from './importUndo.js'
import { seedVariants } from './importSeed.js'
import { trackFunnel } from '../../lib/funnel.js'
import { createFolderCategories } from '../../lib/browserBookmarkImport.js'
import { detectFormat, tagAttrId, parseRaindropJSON, parseBookmarkHTML, parseBookmarkHTMLWithFolders, parseCSV, resolveCsvColumns, validateImportData, importedTagName, CSV_CATEGORY_PREFIX, IMPORT_TAG_PREFIX, escapeCsvFormula, joinCsvTags, decodeImportBytes } from '../../lib/importParse.js'
export { detectFormat, parseRaindropJSON, parseBookmarkHTML, parseCSV, resolveCsvColumns, validateImportData }
import type { ParsedBookmarkHTML } from '../../lib/importParse.js'
export type { CsvColumns } from '../../lib/importParse.js'

// ── E2E/保险柜 canary 元数据附带与恢复（换设备正确姿势） ──
// canaryData 仅含密钥派生参数（salt/it）与密文验证串（canary/recovery_canary），
// 不含明文业务数据或主密码——随备份导出是安全的。
// 不直接 import useE2E/useVault 模块：其依赖链（supabase/sync/useBiometric）较重，
// 数据导入导出路径不该引入；key 与 useE2E.LOCAL_CANARY_KEY（'lv_e2e_canary'）/
// useVault.LOCAL_CANARY_KEY（'lv_vault_canary'）保持一致即可。
const E2E_CANARY_KEY = 'lv_e2e_canary'
const VAULT_CANARY_KEY = 'lv_vault_canary'

function _readE2ECanary(): Record<string, unknown> | null {
  return safeJsonParse<Record<string, unknown> | null>(safeGetItem(E2E_CANARY_KEY), null)
}
function _writeE2ECanary(data: Record<string, unknown>): boolean {
  return safeSetItem(E2E_CANARY_KEY, JSON.stringify(data))
}
function _readVaultCanary(): Record<string, unknown> | null {
  return safeJsonParse<Record<string, unknown> | null>(safeGetItem(VAULT_CANARY_KEY), null)
}
function _writeVaultCanary(data: Record<string, unknown>): boolean {
  return safeSetItem(VAULT_CANARY_KEY, JSON.stringify(data))
}

/**
 * 缺陷5：导入 canary 的最小结构校验。canary 是随备份附带的主密码离线验证器
 * （canary + KDF salt + it），伪造/畸形值写回本地会把解锁入口永久锁死
 * （checkE2EStatus 判为「已设置」→ 引导输入原主密码 → 永远验不过）。
 * 只认：canary 非空字符串、salt 为有限数数组、it 若提供必须是有限数
 *（旧备份可能无 it，缺失时容忍以兼容现网）。
 */
function _isValidCanaryShape(v: unknown): boolean {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const o = v as Record<string, unknown>
  if (typeof o.canary !== 'string' || !o.canary) return false
  if (!Array.isArray(o.salt) || o.salt.length === 0 || !o.salt.every(n => typeof n === 'number' && Number.isFinite(n))) return false
  if (o.it !== undefined && (typeof o.it !== 'number' || !Number.isFinite(o.it))) return false
  return true
}

/** 缺陷5：恢复导入备份里的 canary；结构不合法则跳过并提示，防伪造 canary 锁死解锁入口 */
function _restoreCanary(raw: unknown, label: string, opts: {
  read: () => Record<string, unknown> | null
  write: (o: Record<string, unknown>) => boolean
  enable: () => void
}): void {
  if (raw == null) return
  if (!_isValidCanaryShape(raw)) {
    console.warn(`[import] ${label} 结构非法，跳过恢复以防伪造 canary 锁死入口`)
    toast(t('msg.jsonFormatUnrecognized'), false)
    return
  }
  // 仅当本机尚无对应 canary 时恢复，绝不覆盖已有主密码设置（本地优先）
  if (!opts.read()) {
    opts.write(raw as Record<string, unknown>)
    opts.enable()
  }
}

// ── 导出 ──

/**
 * 导出是否保留敏感内容（username/password）的本地开关。
 * 默认 false：分类导出/通用导出不含账户密码。仅本机偏好，不参与云同步。
 */
const EXPORT_SENSITIVE_KEY = 'lv_exportKeepSensitive'

/** 读导出敏感开关（默认不保留） */
export function getExportKeepSensitive(): boolean {
  return safeGetItem(EXPORT_SENSITIVE_KEY) === '1'
}

/** 写导出敏感开关 */
export function setExportKeepSensitive(v: boolean): void {
  safeSetItem(EXPORT_SENSITIVE_KEY, v ? '1' : '0')
}

/** 按开关清洗书签敏感字段：关闭时 username/password 一律置空（含 E2E 加密密码对象）；
 *  alsoNotes=true 时连 notes 一并剔除（完整备份：E2E 解锁后 notes 也是明文）。 */
function _stripSensitive<T extends { username?: unknown; password?: unknown; notes?: unknown }>(b: T, alsoNotes = false): T {
  if (!getExportKeepSensitive()) {
    const out: T = { ...b, username: '', password: '' }
    // 缺陷1：完整备份关闭开关时也剔除 notes 明文
    if (alsoNotes) Object.assign(out, { notes: '' })
    return out
  }
  return b
}

/** 仅导出未软删的活书签，供通用格式（HTML/CSV/Raindrop）使用 */
function _liveBookmarks(ds: ReturnType<typeof useDataStore>): Bookmark[] {
  return ds.bookmarks.filter(b => !b.deletedAt && b.url)
}

/**
 * 私密空间里导出的是私密内容的明文文件，先说清楚再写。
 * 返回 false 表示用户没同意（或确认期间已离开私密空间），没有生成文件。
 */
function _guardPrivate(write: () => void): boolean | Promise<boolean> {
  const inVault = () => useUIStore().curSpace === 'vault'
  if (!inVault()) { write(); return true }
  return showConfirm(t('msg.exportVaultConfirm')).then(ok => {
    if (!ok || !inVault()) return false
    write()
    return true
  })
}

/**
 * 单独导出「一个分类及其全部书签与组」（LinkVault JSON，可再导入）。
 *
 * 内容：
 * - categories：仅该分类（未软删）
 * - bookmarks：该分类下所有书签（含子书签，子书签 categoryId 与父一致）；
 *   另补全本分类组引用的、归属其他分类的书签（避免导入后组内悬空引用）
 * - siblingGroups：该分类下所有组（未软删）
 * - customAttributes：以上书签/组实际用到的属性定义（去重）
 *
 * 敏感内容：默认剔除（username/password 置空）；设置面板「导出保留敏感内容」
 * 开启后原样保留（password 可能为 E2E 加密对象）。
 */
export function exportCategory(catId: string) {
  return _guardPrivate(() => _writeCategory(catId))
}

function _writeCategory(catId: string) {
  const ds = useDataStore()
  const cat = ds.categoryMap[catId]
  try {
    if (!cat || cat.deletedAt) { toast(t('msg.categoryNotExist'), false); return }
    const catBookmarks = ds.bookmarks.filter(b => !b.deletedAt && b.categoryId === catId)
    const catGroups = ds.siblingGroups.filter(g => !g.deletedAt && g.categoryId === catId)
    // 组引用的书签补全：即使归属其他分类也带上，保证组导入后不悬空
    const refIds = new Set<string>()
    for (const g of catGroups) for (const bid of g.bookmarkIds || []) refIds.add(bid)
    const refBookmarks = ds.bookmarks.filter(b => !b.deletedAt && refIds.has(b.id) && b.categoryId !== catId)

    // 缺陷1：显式箭头调用，避免 map 把 index 当作 _stripSensitive 的 alsoNotes 参数
    const bookmarks = [...catBookmarks, ...refBookmarks].map(b => _stripSensitive(b))
    const groups = catGroups.map(g => ({ ...g }))
    // 用到的属性（去重、按 id 保序）
    const attrIds = new Set<string>()
    for (const b of bookmarks) for (const k of Object.keys(b.attributes || {})) attrIds.add(k)
    for (const g of groups) for (const k of Object.keys(g.attributes || {})) attrIds.add(k)
    const customAttributes = ds.customAttributes.filter(a => !a.deletedAt && attrIds.has(a.id))

    const payload = {
      categories: [{ ...cat }],
      bookmarks,
      siblingGroups: groups,
      customAttributes,
      _schemaVersion: 2,
      _dataVersion: 2,
    }
    if (getExportKeepSensitive()) _attachSecrets(payload)
    const slug = (cat.name || 'category').trim().replace(/[^\p{L}\p{N}\-_]+/gu, '-').replace(/^-+|-+$/g, '') || 'category'
    downloadFile(`ulink-category-${slug}-${dateStamp()}.json`,
      JSON.stringify(payload, null, 2), 'application/json')
    toast(tN('msg.exportedCategory', bookmarks.length, { name: cat.name, groups: groups.length }))
  } catch (e) { console.warn('[export] category export failed:', e); toast(t('msg.exportFailed'), false) }
}

/** attributes → 标签名数组（用属性 name，找不到则去掉 tag_ 前缀） */
export function _attrsToTags(ds: ReturnType<typeof useDataStore>, b: Bookmark): string[] {
  const tags: string[] = []
  const attrMap = ds.attributeMap
  for (const [id, on] of Object.entries(b.attributes || {})) {
    if (!on) continue
    const attr = attrMap[id]
    tags.push(attr?.name || id.replace(/^tag_/, ''))
  }
  return tags
}

/**
 * 保留敏感内容的导出要带上主密码校验数据，换设备后密码才打得开。
 * canary 含 KDF salt/it，可被离线字典爆破，所以只在用户显式选择保留时附带，并提示妥善保管。
 */
function _attachSecrets(snapshot: Record<string, unknown>) {
  const e2eCanary = _readE2ECanary()
  if (e2eCanary) snapshot.__e2eCanary = e2eCanary
  const vaultCanary = _readVaultCanary()
  if (vaultCanary) snapshot.__vaultCanary = vaultCanary
  // 提示放在 downloadFile 之前，保持「已导出」为最后一次 toast
  const bms = snapshot.bookmarks as Bookmark[] | undefined
  if (bms?.some(b => b.username || b.password || b.notes)) {
    toast(t('settings.exportSensitiveWarn'), false)
  }
}

/** LinkVault 完整备份（含组/分类/属性/加密元数据），其他设备恢复用 */
export function exportData() {
  return _guardPrivate(() => _writeData())
}

function _writeData() {
  const ds = useDataStore()
  try {
    const snapshot = ds._dataSnapshot() as Record<string, unknown>
    const keepSensitive = getExportKeepSensitive()
    // 缺陷1：E2E 解锁后内存里 username/notes 是明文、password 是 EncryptedPassword 对象，
    // 默认开关关闭时沿用 _stripSensitive 把三者一并剔除，避免明文账号信息随备份外泄。
    if (!keepSensitive && Array.isArray(snapshot.bookmarks)) {
      snapshot.bookmarks = (snapshot.bookmarks as Bookmark[]).map(b => _stripSensitive(b, true))
    }
    if (keepSensitive) _attachSecrets(snapshot)
    downloadFile('linkvault-backup-' + dateStamp() + '.json',
      JSON.stringify(snapshot, null, 2), 'application/json')
    toast(t('msg.dataExported'))
  } catch (e) { console.warn('[export] JSON export failed:', e); toast(t('msg.exportFailed'), false) }
}

/** 导出为 Netscape Bookmark HTML，可导入 Chrome/Firefox/Edge。按分类组织目录。 */
export function exportHTML() {
  return _guardPrivate(() => _writeHTML())
}

function _writeHTML() {
  const ds = useDataStore()
  try {
    const live = _liveBookmarks(ds)
    const byCat = new Map<string, Bookmark[]>()
    for (const b of live) {
      const cid = b.categoryId || CAT_UNCATEGORIZED
      if (!byCat.has(cid)) byCat.set(cid, [])
      byCat.get(cid)!.push(b)
    }
    const catMap = ds.categoryMap
    const catName = (cid: string) => catMap[cid]?.name
      || (cid === CAT_UNCATEGORIZED ? t('cat.uncategorized') : t('msg.otherCategory'))

    // 复用 utils.esc（含 ' 转义），避免局部实现与属性注入防护漂移
    const esc = (s: string) => escHtml(s || '')
    const lines: string[] = [
      '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
      '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
      `<TITLE>${esc(t('msg.exportHtmlTitle'))}</TITLE>`,
      `<H1>${esc(t('msg.exportHtmlH1'))}</H1>`,
      '<DL><p>',
    ]
    for (const [cid, bms] of byCat) {
      lines.push(`    <DT><H3>${esc(catName(cid))}</H3>`)
      lines.push('    <DL><p>')
      for (const b of bms) {
        const tags = _attrsToTags(ds, b).join(',')
        const add = b.createdAt > 0 ? Math.floor(b.createdAt / 1000) : ''
        lines.push(`        <DT><A HREF="${esc(b.url)}" ADD_DATE="${add}"${b.icon ? ` ICON="${esc(b.icon)}"` : ''}${tags ? ` TAGS="${esc(tags)}"` : ''}>${esc(b.title || b.url)}</A>`)
        if (b.notes) lines.push(`        <DD>${esc(b.notes)}`)
      }
      lines.push('    </DL><p>')
    }
    lines.push('</DL><p>')
    downloadFile('ulink-bookmarks-' + dateStamp() + '.html', lines.join('\n'), 'text/html')
    toast(tN('msg.exportedBookmarks', live.length, { format: 'HTML' }))
  } catch (e) { console.warn('[export] failed:', e); toast(t('msg.exportFailed'), false) }
}

/** 导出为 CSV（title,url,tags,notes,category），表格工具可读。不含账户密码。 */
export function exportCSV() {
  return _guardPrivate(() => _writeCSV())
}

function _writeCSV() {
  const ds = useDataStore()
  try {
    const live = _liveBookmarks(ds)
    const esc = (s: string) => '"' + escapeCsvFormula(s || '').replace(/"/g, '""') + '"'
    const rows = [['title', 'url', 'tags', 'notes', 'category', 'icon', 'created_at']]
    for (const b of live) {
      rows.push([
        esc(b.title || b.url),
        esc(b.url),
        esc(joinCsvTags(_attrsToTags(ds, b))),
        esc(b.notes || ''),
        esc(ds.categoryMap[b.categoryId]?.name || ''),
        esc(b.icon || ''),
        b.createdAt > 0 ? new Date(b.createdAt).toISOString() : '',
      ])
    }
    downloadFile('linkvault-bookmarks-' + dateStamp() + '.csv',
      rows.map(r => r.join(',')).join('\n'), 'text/csv')
    toast(tN('msg.exportedBookmarks', live.length, { format: 'CSV' }))
  } catch (e) { console.warn('[export] failed:', e); toast(t('msg.exportFailed'), false) }
}

/** 导出为 Raindrop.io 兼容 JSON（{ items: [...] }），与导入对称。不含账户密码。 */
export function exportRaindrop() {
  return _guardPrivate(() => _writeRaindrop())
}

function _writeRaindrop() {
  const ds = useDataStore()
  try {
    const live = _liveBookmarks(ds)
    const items = live.map(b => ({
      title: b.title || b.url,
      link: b.url,
      excerpt: b.notes || '',
      cover: b.icon || '',
      tags: _attrsToTags(ds, b),
      created: b.createdAt > 0 ? new Date(b.createdAt).toISOString() : undefined,
      lastUpdate: b.updatedAt > 0 ? new Date(b.updatedAt).toISOString() : undefined,
    }))
    downloadFile('linkvault-raindrop-' + dateStamp() + '.json',
      JSON.stringify({ items }, null, 2), 'application/json')
    toast(tN('msg.exportedBookmarks', live.length, { format: 'Raindrop JSON' }))
  } catch (e) { console.warn('[export] failed:', e); toast(t('msg.exportFailed'), false) }
}

// ── 多格式导入入口（A3）──

/** 超过这么多条时，处理期间页面会停住，先把提示画出来 */
const BIG_IMPORT = 2000
const BIG_FILE = 1_000_000

/** 显示提示并等它画到屏幕上；标签页在后台时没有绘制，最多等 200 毫秒 */
function _announce(message: string): Promise<void> {
  toast(message)
  return new Promise(resolve => {
    setTimeout(resolve, 200)
    requestAnimationFrame(() => setTimeout(resolve))
  })
}

export function importData(file: File) {
  if (useUIStore().shareMode) return
  const reader = new FileReader()
  const read = () => {
    try {
      const content = decodeImportBytes(reader.result as ArrayBuffer)
      const fmt = detectFormat(file.name, content)
      if (fmt === 'json') {
        const data = JSON.parse(content)
        // 判断是与链（ulink）原生 JSON 还是 Raindrop.io JSON
        if (validateImportData(data) === null) {
          // 缺陷5：校验通过后由 importFromDataInternal 以 AppDataSchema.safeParse(data).data
          // 作为合并输入（此处仍传原始 data 以保留 __e2eCanary 等非 schema 元数据，
          // 该函数内部会单独校验并恢复 canary）。
          _start({ title: file.name, source: t('app.fullName'), build: () => data })
        } else if (data.items && Array.isArray(data.items)) {
          // Raindrop.io 格式：{ items: [...] }
          _startRaindrop(data, file.name)
        } else if (Array.isArray(data) && data[0]?.link) {
          // Raindrop.io 直接数组格式：[{ title, link, ... }]
          _startRaindrop(data, file.name)
        } else if (Array.isArray(data?.bookmarks)) {
          // 与链备份里混有坏记录：只跳过坏的，其余照常导入
          const s = salvageAppData(data, { repair: false })
          if (!Object.values(s.data).some(v => Array.isArray(v) && v.length)) toast(t('msg.jsonFormatUnrecognized'), false)
          else _start({ title: file.name, source: t('app.fullName'), damaged: s.dropped, build: () => s.data as Partial<AppData> })
        } else {
          toast(t('msg.jsonFormatUnrecognized'), false)
        }
      } else if (fmt === 'html') {
        const parsed = parseBookmarkHTMLWithFolders(content)
        if (!parsed.bookmarks.length) { toast(t('msg.noBookmarksInHtml'), false); return }
        _startHtml(parsed, file.name)
      } else if (fmt === 'csv') {
        const bookmarks = parseCSV(content)
        if (!bookmarks.length) { toast(t('msg.csvInvalid'), false); return }
        _start({ title: file.name, source: 'CSV', build: () => {
          const rows = cloneDeep(bookmarks)
          // 分类列还原：优先复用同名现有分类，缺失时按同名创建（id 为解析阶段的稳定合成 id）
          const categories = _materializeCsvCategories(rows)
          return { categories, bookmarks: rows, customAttributes: _materializeImportTags(rows), siblingGroups: [] }
        } })
      } else {
        toast(t('msg.unsupportedFormat'), false)
      }
    } catch (e) { toast(t('msg.importFailed', { msg: (e as Error).message }), false) }
  }
  reader.onload = () => { if (file.size > BIG_FILE) void _announce(t('msg.importReading')).then(read); else read() }
  reader.readAsArrayBuffer(file)
}

function _startRaindrop(data: unknown, title: string): void {
  const bookmarks = parseRaindropJSON(data as Parameters<typeof parseRaindropJSON>[0])
  if (!bookmarks.length) { toast(t('msg.raindropInvalid'), false); return }
  _start({ title, source: 'Raindrop.io', build: () => {
    const rows = cloneDeep(bookmarks)
    return { categories: [], bookmarks: rows, customAttributes: _materializeImportTags(rows), siblingGroups: [] }
  } })
}

/** 书签 HTML：新书签里有带文件夹的，预览里让用户选要不要按文件夹分类 */
function _startHtml({ bookmarks, folders, subfolders }: ParsedBookmarkHTML, title: string): void {
  const sum = summarizeAgainstStore(bookmarks.map((b, i) => ({ url: b.url, folder: folders[i], subfolders: subfolders[i] })))
  const nested = sum.subfolders.length > 0
  _start({ title, source: t('settings.exportHtml'), folders: sum.folders.length ? sum.folders : undefined, subfolders: nested ? sum.subfolders : undefined, onImported: mode => {
    trackFunnel('import_file')
    if (nested) trackFunnel('import_nested')
    if (nested && mode === 'folders') trackFunnel('import_nested_tags')
  }, build: mode => {
    const rows = cloneDeep(bookmarks)
    let categories: AppData['categories'] = []
    if (mode !== 'flat' && sum.folders.length) {
      const resolver = createFolderCategories(useDataStore().categories)
      // 只为有新书签的文件夹建分类，里面全是已有书签的文件夹会留下空分类
      const wanted = new Set(sum.folders)
      rows.forEach((b, i) => { if (wanted.has(folders[i])) b.categoryId = resolver.categoryFor(folders[i]) })
      if (mode === 'folders') {
        rows.forEach((b, i) => { for (const s of subfolders[i]) b.attributes[tagAttrId(s)] = true })
      }
      categories = resolver.categories
    }
    return { categories, bookmarks: rows, customAttributes: _materializeImportTags(rows), siblingGroups: [] }
  } })
}

// ── 彻底删过的条目换新 id ──

const PURGE_QUERY_TIMEOUT_MS = 5000

/** 云端记着的彻底删除清单（含其他设备删的）；查不到返回 null */
async function _fetchCloudPurged(userId: string): Promise<Set<string> | null> {
  try {
    const { getSyncRemotePort } = await import('./syncRemotePort.js')
    const res = await Promise.race([
      getSyncRemotePort().selectGraveyardIds(userId),
      new Promise<null>(resolve => setTimeout(() => resolve(null), PURGE_QUERY_TIMEOUT_MS)),
    ])
    if (!res || res.error) return null
    return new Set((res.data || []).map(r => `${r.table_name}:${r.item_id}`))
  } catch { return null }
}

export interface ImportRequest {
  /** 预览标题（文件名） */
  title: string
  source: string
  damaged?: number
  folders?: string[]
  subfolders?: string[]
  note?: string
  /** 写入成功后调用 */
  onImported?: (mode: FolderMode) => void
  /** 可重复调用：每次返回一份新的待导入数据 */
  build: (mode: FolderMode) => Partial<AppData>
}

function _start(req: ImportRequest): void {
  void previewAndImport(req).catch(e => toast(t('msg.importFailed', { msg: (e as Error).message }), false))
}

const _localData = (ds: DataStore) => ({
  categories: ds.categories,
  bookmarks: ds.bookmarks,
  customAttributes: ds.customAttributes,
  siblingGroups: ds.siblingGroups,
  nextOrder: ds.nextBookmarkOrder(),
})

function _restoreFromTrash(ds: DataStore, refs: RestoreRef[]): number {
  const restore = {
    categories: (id: string) => ds.restoreCategory(id),
    custom_attributes: (id: string) => ds.restoreAttribute(id),
    bookmarks: (id: string) => ds.restoreBookmark(id),
    sibling_groups: (id: string) => ds.restoreGroup(id),
  }
  // 分类和标签先恢复，导入计划才认得它们
  const order = Object.keys(restore)
  const sorted = [...refs].sort((a, b) => order.indexOf(a.table) - order.indexOf(b.table))
  for (const r of sorted) restore[r.table](r.id)
  return sorted.length
}

function _secretLines(s: SecretResult): string[] {
  return [
    s.enables ? t('importGuide.secret.willEnable') : '',
    s.rekeyed ? t('importGuide.secret.rekeyed', { n: s.rekeyed }) : '',
    s.skipped ? t('importGuide.secret.skipped', { n: s.skipped }) : '',
    s.unreadable ? t('importGuide.secret.unreadable', { n: s.unreadable }) : '',
  ].filter(Boolean)
}

/** 先把云端最新数据拉下来，免得拿旧的本机数据对照、把云端的新内容盖掉 */
async function _pullFirst(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 15000) })
  const ok = await Promise.race([pullChanges().catch(() => false), timeout])
  clearTimeout(timer)
  return ok
}

/**
 * 所有导入入口：先给预览，确认后才写入。取消不留任何改动。
 * 本机数据归属某个账号时，先问云端哪些 id 已经彻底删过。
 */
export async function previewAndImport(req: ImportRequest): Promise<void> {
  const ui = useUIStore()
  if (ui.shareMode) return
  const ds = useDataStore()
  const space = ui.curSpace
  const owner = getDataOwner()
  const moved = () => useUIStore().curSpace !== space || getDataOwner() !== owner
  const ask = !!owner && owner !== UNKNOWN_OWNER && space === 'main'
  let online = !ask || await _pullFirst()
  let cloud = ask ? await _fetchCloudPurged(owner) : null
  const purged = () => new Set([...readPurged(), ...(cloud || [])])

  // 有密文时先处理主密码，之后预览和写入用的都是处理过的数据
  const raw = req.build('folders') as Partial<AppData> & { __e2eCanary?: unknown }
  const theirs = _isValidCanaryShape(raw.__e2eCanary) ? raw.__e2eCanary as MasterCanary : null
  const local = _localData(ds)
  const known = {
    bookmarks: new Set(local.bookmarks.map(x => x.id)), siblingGroups: new Set(local.siblingGroups.map(x => x.id)),
    categories: new Set(local.categories.map(x => x.id)), customAttributes: new Set(local.customAttributes.map(x => x.id)),
  }
  // 示例条目可能被备份内容替换，它们带的密文也要处理
  const secrets = await prepareSecrets(raw, theirs, (kind, id) => known[kind].has(id) && !seedVariants().has(id))
  if (!secrets || moved()) return
  const build = (mode: FolderMode) => secrets.apply(req.build(mode))
  const describe = (mode: FolderMode) => buildImportPreview(build(mode), _localData(ds), purged(), req.damaged)
  const secretLines = _secretLines(secrets)

  let changed = false
  let answer
  let ready: { data: Partial<AppData>; plan: ImportPlan }
  for (;;) {
    // 查询或预览期间换了空间或账号：放弃，避免导进别处
    if (moved()) return
    answer = await askImportPreview({
      title: req.title, folders: req.folders, subfolders: req.subfolders, note: req.note, secretLines, changed, offline: !online, purgeUnchecked: ask && online && !cloud, describe,
    })
    if (!answer || moved()) return
    if (answer.retry) {
      online = await _pullFirst()
      cloud = await _fetchCloudPurged(owner)
      changed = false
      continue
    }
    if ((raw.bookmarks?.length || 0) >= BIG_IMPORT) {
      await _announce(tN('msg.importing', raw.bookmarks!.length))
      if (moved()) return
    }
    // 看预览的时候数据变了（同步、另一个标签页）：给新清单让用户再确认
    const data = build(answer.folderMode)
    const now = _localData(ds)
    ready = { data, plan: planImport(data, now, purged()) }
    if (describePlan(ready.plan, data, now, req.damaged).signature === answer.signature) break
    changed = true
  }
  const before = captureBeforeImport()
  const restored = _restoreFromTrash(ds, answer.restore)
  let message = ''
  // 核对到写入之间没有等待，刚算好的计划仍然有效；恢复过回收站条目时本机数据已变，重新算
  const done = importFromDataInternal(restored ? build(answer.folderMode) : ready.data, req.source, {
    plan: restored ? undefined : ready.plan,
    damaged: req.damaged, cloudPurged: cloud ?? undefined, purgeUnchecked: ask && !cloud, restored,
    notify: m => { message = m },
  })
  if (!done) return
  // 存不下时（原因已由保存流程提示）整批退回
  if (await done.saved === false) { rollbackImport(before); return }
  const record = await recordImport(req.source, done.plan, answer.restore, before)
  if (record) req.onImported?.(answer.folderMode)
  if (record) toastWithAction(message, t('importGuide.undo.action'), () => { void undoLastImport() }, 10000)
  else toast(message)
}

// ── 导入内部逻辑（合并模式，不覆盖已有数据）──

type DataStore = ReturnType<typeof useDataStore>
interface MergeStats { imported: number; skipped: number; trashed?: number }

/**
 * CSV 分类列落地：parseCSV 用 `csvcat:<encodeURIComponent(名称)>` 合成 id。
 * - 本地已有同名分类 → 直接改写为现有 id，避免导入后出现重复分类；
 * - 本地没有 → 返回待创建分类（_mergeCategories 先于 _mergeBookmarks 执行）。
 */
export function _materializeCsvCategories(bookmarks: AppData['bookmarks']): AppData['categories'] {
  const ds = useDataStore()
  const byName = new Map<string, string>()
  for (const c of ds.categories) {
    if (!c.deletedAt && c.name) byName.set(c.name.trim(), c.id)
  }
  const created: AppData['categories'] = []
  const seen = new Set<string>()
  for (const b of bookmarks) {
    if (!b.categoryId || !b.categoryId.startsWith(CSV_CATEGORY_PREFIX)) continue
    let name = ''
    try {
      name = decodeURIComponent(b.categoryId.slice(CSV_CATEGORY_PREFIX.length)).trim()
    } catch { /* 非法编码按未分类处理 */ }
    if (!name) { b.categoryId = CAT_UNCATEGORIZED; continue }
    const existing = byName.get(name)
    if (existing) { b.categoryId = existing; continue }
    if (!seen.has(b.categoryId)) {
      seen.add(b.categoryId)
      created.push({ id: b.categoryId, name, icon: 'star', color: '', order: ds.categories.length + created.length })
    }
  }
  return created
}

/**
 * 导入标签落地：解析阶段只把标签写成书签上的 `tag_<名>`，没有对应的标签定义就不会显示。
 * - 本地已有同名标签（不分大小写）→ 改写为现有标签；没有 → 返回待创建的标签定义；
 * - 网址本地已有的书签会被跳过，不为它们建标签，免得留下没人用的空标签。
 */
export function _materializeImportTags(bookmarks: AppData['bookmarks']): AppData['customAttributes'] {
  const ds = useDataStore()
  const byName = new Map<string, string>()
  for (const a of ds.customAttributes) {
    if (!a.deletedAt && a.name && a.id !== ATTR_IS_GROUP) byName.set(a.name.trim().toLowerCase(), a.id)
  }
  const existingUrls = new Set<string>()
  for (const b of ds.bookmarks) {
    if (!b.deletedAt && b.url) existingUrls.add(normalizeSyncUrl(b.url))
  }
  const created: AppData['customAttributes'] = []
  for (const b of bookmarks) {
    const urlKey = normalizeSyncUrl(b.url)
    if (!b.attributes || existingUrls.has(urlKey)) continue
    // 文件里重复的网址只导入第一条，后面的也不建标签；带账号的不算重复
    if (urlKey && !b.username && !b.password) existingUrls.add(urlKey)
    const next: Record<string, boolean> = {}
    for (const [key, on] of Object.entries(b.attributes)) {
      if (!key.startsWith(IMPORT_TAG_PREFIX)) { next[key] = on; continue }
      const name = importedTagName(key)
      let id = byName.get(name.toLowerCase())
      if (!id) {
        // 同 id 的标签删过一次时换新 id，否则会撞上已删的那条、标签仍不显示
        id = ds.attributeMap[key] ? newId('attr', created.length) : key
        byName.set(name.toLowerCase(), id)
        created.push({ id, name, type: 'boolean' })
      }
      next[id] = on
    }
    b.attributes = next
  }
  return created
}

// ── 写入计划 ──

const _stats = (plan: Planned<{ deletedAt?: number }>): MergeStats => ({
  imported: plan.add.length,
  skipped: plan.invalid.length,
  trashed: plan.add.filter(x => x.deletedAt).length || undefined,
})

function _applyCategories(ds: DataStore, plan: ImportPlan['categories']): MergeStats {
  for (const c of plan.add) ds.addCategory(c)
  return _stats(plan)
}

function _applyAttributes(ds: DataStore, plan: ImportPlan['attributes']): MergeStats {
  for (const a of plan.add) ds.addAttribute(a)
  return _stats(plan)
}

function _applyBookmarks(ds: DataStore, plan: BookmarkPlan): MergeStats {
  if (plan.add.length && !ds.appendBookmarks(plan.add)) {
    return { imported: 0, skipped: plan.invalid.length + plan.add.length }
  }
  const stats = _stats(plan)
  // 回收站条目不能留在子书签索引里
  if (stats.trashed || plan.reparented) ds._syncMaps()
  return stats
}

function _applyGroups(ds: DataStore, plan: ImportPlan['groups']): MergeStats {
  for (const g of plan.add) ds.addGroup(g)
  return _stats(plan)
}

/** 把计划写进当前数据。顺序固定：先分类 / 标签，再书签，最后组 */
export function applyImport(ds: DataStore, plan: ImportPlan) {
  return {
    cats: _applyCategories(ds, plan.categories),
    attrs: _applyAttributes(ds, plan.attributes),
    bms: _applyBookmarks(ds, plan.bookmarks),
    groups: _applyGroups(ds, plan.groups),
    replaced: plan.replaced.map(r => patchItem(ds, r.table, r.id, r.patch)).length,
  }
}

// 以下四个按单类「计划 + 写入」，供单测直测
export function _mergeCategories(ds: DataStore, categories: AppData['categories']): MergeStats {
  return _applyCategories(ds, planCategories(ds.categories, categories))
}

export function _mergeAttributes(ds: DataStore, customAttributes: AppData['customAttributes']): MergeStats {
  return _applyAttributes(ds, planAttributes(ds.customAttributes, customAttributes))
}

export function _mergeBookmarks(
  ds: DataStore,
  bookmarks: AppData['bookmarks'],
  idMap: Map<string, string> = new Map(),
): MergeStats {
  return _applyBookmarks(ds, planBookmarks(ds.bookmarks, bookmarks, {
    categoryIds: new Set(ds.categories.map(c => c.id)), nextOrder: ds.nextBookmarkOrder(), idMap,
  }))
}

export function _mergeGroups(
  ds: DataStore,
  siblingGroups: AppData['siblingGroups'],
  idMap?: Map<string, string>,
): MergeStats {
  return _applyGroups(ds, planGroups(ds.siblingGroups, siblingGroups, {
    categoryIds: new Set(ds.categories.map(c => c.id)),
    bookmarks: new Map(ds.bookmarks.map(b => [b.id, b])),
    idMap,
  }))
}

// 导出供单测覆盖组 bookmarkIds 悬空过滤逻辑（仍以 _ 风格名为私有约定）
export function importFromDataInternal(
  data: Partial<AppData>,
  source: string,
  opts: {
    damaged?: number; cloudPurged?: Set<string>; purgeUnchecked?: boolean; restored?: number
    /** 刚按当前本机数据算好的计划，省去重算 */
    plan?: ImportPlan
    /** 由调用方显示结果提示 */
    notify?: (message: string) => void
  } = {},
) {
  if (useUIStore().shareMode) return
  const ds = useDataStore()

  // 缺陷5：canary 是 AppDataSchema 未声明的附带字段（safeParse 会 strip），必须在
  // 换成校验后数据之前先从原始 data 取出校验并写回本地；不合法结构跳过并提示，
  // 避免伪造 canary 写回后把解锁入口永久锁死。仅本机尚无对应 canary 时恢复（本地优先）。
  const importDataAny = data as Partial<AppData> & { __e2eCanary?: unknown; __vaultCanary?: unknown }
  _restoreCanary(importDataAny.__e2eCanary, '__e2eCanary', {
    read: _readE2ECanary, write: _writeE2ECanary, enable: () => useE2EStore().setEnabled(true),
  })
  _restoreCanary(importDataAny.__vaultCanary, '__vaultCanary', {
    read: _readVaultCanary, write: _writeVaultCanary, enable: () => useVaultStore().setEnabled(true),
  })

  const plan = opts.plan
    ?? planImport(data, _localData(ds), new Set([...readPurged(), ...(opts.cloudPurged || [])]))

  const { cats, attrs, bms, groups, replaced } = applyImport(ds, plan)

  const saved = saveAppData()
  const notify = opts.notify || toast
  clearSearchCache()
  const total = cats.imported + bms.imported + groups.imported + attrs.imported
  const skipped = cats.skipped + bms.skipped + groups.skipped + attrs.skipped + (opts.damaged || 0)
  const live = (m: MergeStats) => m.imported - (m.trashed || 0)
  const trashed = total - live(cats) - live(bms) - live(groups) - live(attrs)
  const suffix = (skipped ? tN('msg.importSkippedSuffix', skipped) : '')
    + (opts.purgeUnchecked ? t('msg.importPurgeUnchecked') : '')
  if (total === 0 && !opts.restored && !replaced) {
    notify(t('msg.importAllExists', { source }) + suffix)
  } else {
    const parts: string[] = []
    if (live(bms)) parts.push(tN('msg.importedBookmarks', live(bms)))
    if (live(cats)) parts.push(tN('msg.importedCategories', live(cats)))
    if (live(groups)) parts.push(tN('msg.importedGroups', live(groups)))
    if (live(attrs)) parts.push(tN('msg.importedAttributes', live(attrs)))
    if (trashed) parts.push(tN('msg.importedTrashed', trashed))
    if (replaced) parts.push(tN('msg.importedReplaced', replaced))
    if (opts.restored) parts.push(tN('msg.importedRestored', opts.restored))
    notify(t('msg.importSummary', { source, list: parts.join(t('msg.listSeparator')) }) + suffix)
    markOrganizePending(live(bms))
  }
  return { plan, saved }
}



// ── 重置数据 ──

export async function resetToDefaults() {
  const ds = useDataStore()
  const ui = useUIStore()
  // A4-002：已登录时文案标明仅清本机，避免用户以为连云端一并清空
  let loggedIn = false
  try {
    const { useAuth } = await import('./useAuth.js')
    loggedIn = !!useAuth().isLoggedIn
  } catch { /* ignore */ }
  const msg = loggedIn
    ? t('msg.resetAllConfirmLoggedIn')
    : t('msg.resetAllConfirm')
  const ok = await showConfirm(msg)
  if (!ok) return
  const damSnapshot = new Map<string, Array<{ entityId: string; kind: 'bookmark' | 'group' }>>()
  for (const [k, v] of ds._deletedAttrMemberships) damSnapshot.set(k, v.map(m => ({ ...m })))
  const dgmSnapshot = new Map<string, string[]>()
  for (const [k, v] of ds._deletedGroupMemberships) dgmSnapshot.set(k, [...v])
  const snapshot = {
      categories: cloneDeep(ds.categories),
      bookmarks: cloneDeep(ds.bookmarks),
      customAttributes: cloneDeep(ds.customAttributes),
      siblingGroups: cloneDeep(ds.siblingGroups),
      curCat: ui.curCat,
    }
    const d = cloneDeep(buildSeedDefaults())
    ds.categories = d.categories
    ds.bookmarks = d.bookmarks
    ds.customAttributes = d.customAttributes
    ds.siblingGroups = d.siblingGroups
    // A4-001：正向路径必须立即 _syncMaps，否则 map 条数相同时返回陈旧对象
    ds._syncMaps()
    // A4-002：清空脏标记 / 新建 / 删除 / 变更字段，避免旧 id 被 enqueue 推云复活
    ds._dirtyIds.clear()
    ds._newIds.clear()
    ds._deletedIds.clear()
    ds._changedFields.clear()
    ds._customCardOrder = null
    ds._deletedGroupMemberships.clear()
    ds._deletedAttrMemberships.clear()
    safeSetItem(DGM_KEY, '[]')
    safeSetItem(DAM_KEY, '[]')
    // R22：清空本地历史防抖模块级 Map，避免旧定时器按旧 id 写快照到重置后数据不对应的 ID。
    _cancelPendingHist()
    clearSearchCache()
    ds._bumpSearchVersion()
    try { await clearAllSyncOps() } catch { /* ignore */ }
    try { __testPendingSync.clear() } catch { /* ignore */ }
    clearGroupBases()
    ui.curCat = 'all'
    ui.focusedGroupId = null
    ui.activeAttrs = []
    ui.excludedAttrs = []
    ui.detailCards = []
    useUndoStore().clearAllStacks()
    saveAppData()
    toastWithUndo(t('msg.dataResetToDefault'), () => {
      ds.categories = snapshot.categories
      ds.bookmarks = snapshot.bookmarks
      ds.customAttributes = snapshot.customAttributes
      ds.siblingGroups = snapshot.siblingGroups
      ui.curCat = snapshot.curCat
      ds._deletedGroupMemberships = dgmSnapshot
      ds._deletedAttrMemberships = damSnapshot
      ds._persistDeletedGroupMemberships()
      ds._persistDeletedAttrMemberships()
      // 直接替换数组引用后必须重建索引：_bmMap/_grpMap/_catMap/_attrMap/_childrenIdx 仍指向
      // 重置前的旧数组元素，撤销恢复后全部失同步——后续 bookmarkMap[id]/childrenMap 查找
      // 会 miss、过滤/排序 getter 走懒回退分支（性能退化）、_syncMaps 才能恢复正常索引。
      ds._syncMaps()
      debouncedSaveAppData()
      toast(t('msg.dataRestored'))
    })
  }
