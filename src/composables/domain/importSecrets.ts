/**
 * importSecrets.ts — 备份里的密文：本机打得开的照常导入，打不开的验证备份主密码后改用当前钥匙，
 * 否则去掉，绝不写入打不开的密文。备份的校验数据只在本机没开加密、用户同意开启时才写入。
 */
import { useE2EStore } from '../../stores/e2e.js'
import { askImportSecret } from '../../stores/importPreview.js'
import { decryptPasswordWithKey, encrypt, isThreePartCipher } from '../../crypto.js'
import { openMasterKey, type MasterCanary } from '../../lib/masterKey.js'
import { readLocalCanary, sameCanary } from './masterCanary.js'
import type { AppData, EncryptedPassword } from '../../types.js'

const FIELDS = {
  bookmarks: ['password', 'username', 'title', 'url', 'notes'],
  siblingGroups: ['name', 'notes'],
  categories: ['name'],
  customAttributes: ['name'],
} as const
type Kind = keyof typeof FIELDS
type Item = { id?: string } & Record<string, unknown>
interface Found { item: Item; field: string; value: string | EncryptedPassword }

export interface SecretResult {
  apply: (data: Partial<AppData>) => Partial<AppData>
  /** 改用当前主密码保存 */
  rekeyed: number
  /** 用户选择不导入 */
  skipped: number
  /** 没有办法打开，不导入 */
  unreadable: number
  /** 确认后会开启加密 */
  enables: boolean
}

const isCipher = (v: unknown): v is string | EncryptedPassword =>
  typeof v === 'string' ? isThreePartCipher(v) : !!v && typeof v === 'object' && (v as EncryptedPassword).encrypted === true

/** 本机已有的条目不会被写入，里面的密文不用管 */
function findCiphers(data: Partial<AppData>, has: (kind: Kind, id: string) => boolean): Found[] {
  const found: Found[] = []
  for (const kind of Object.keys(FIELDS) as Kind[]) {
    for (const item of (data[kind] || []) as unknown as Item[]) {
      if (!item || (item.id && has(kind, item.id))) continue
      for (const field of FIELDS[kind]) {
        const value = item[field]
        if (isCipher(value)) found.push({ item, field, value })
      }
    }
  }
  return found
}

async function requestUnlock(): Promise<boolean> {
  const e2e = useE2EStore()
  const ok = await new Promise<boolean>(resolve => { e2e.pendingUnlock.push(resolve) })
  return ok && !!e2e.cryptoKey
}

/** 返回 null 表示用户取消了导入。theirs 是备份附带的、结构合法的校验数据 */
export async function prepareSecrets(
  data: Partial<AppData>,
  theirs: MasterCanary | null,
  has: (kind: Kind, id: string) => boolean,
): Promise<SecretResult | null> {
  const e2e = useE2EStore()
  const local = readLocalCanary()
  const enabled = e2e.isE2EEnabled || !!local
  const found = findCiphers(data, has)
  const patches = new Map<Item, Record<string, unknown>>()
  const count = { rekeyed: 0, skipped: 0, unreadable: 0 }
  // 本机已有加密设置时，备份的校验数据一律不写
  let dropCanary = enabled
  let enables = false

  const patch = (f: Found, value: unknown) => patches.set(f.item, { ...patches.get(f.item), [f.field]: value })
  const drop = (list: Found[], why: 'skipped' | 'unreadable') => {
    for (const f of list) patch(f, '')
    count[why] += list.length
  }
  /** 打得开的：账号等字段在内存里存明文；密码保持密文。返回打不开的 */
  const open = async (list: Found[], key: CryptoKey) => {
    const left: Found[] = []
    for (const f of list) {
      const plain = await decryptPasswordWithKey(f.value, key)
      if (!plain) left.push(f)
      else if (f.field !== 'password') patch(f, plain)
    }
    return left
  }
  const done = (): SecretResult => ({
    ...count,
    enables,
    apply: source => {
      const out = { ...source } as Record<string, unknown>
      for (const kind of Object.keys(FIELDS)) {
        const list = out[kind] as Item[] | undefined
        if (list && patches.size) out[kind] = list.map(x => patches.has(x) ? { ...x, ...patches.get(x) } : x)
      }
      if (dropCanary) delete out.__e2eCanary
      return out as Partial<AppData>
    },
  })

  if (!found.length) return done()

  if (enabled) {
    if (!e2e.isUnlocked) {
      // 同一份主密码：密文原样导入，不必打扰
      if (local && theirs && sameCanary(local, theirs)) return done()
      if (!await requestUnlock()) return null
    }
    const current = e2e.cryptoKey as CryptoKey
    const left = await open(found, current)
    if (!left.length) return done()
    if (!theirs) { drop(left, 'unreadable'); return done() }
    let key: CryptoKey | null = null
    const answer = await askImportSecret({ kind: 'password', verify: async pw => !!(key = await openMasterKey(pw, theirs)) })
    if (answer === 'cancel') return null
    if (answer === 'skip') { drop(left, 'skipped'); return done() }
    for (const f of left) {
      const plain = await decryptPasswordWithKey(f.value, key!)
      if (!plain) { drop([f], 'unreadable'); continue }
      if (f.field === 'password') {
        const [salt, iv, cipher] = (await encrypt(plain, current)).split('.')
        patch(f, { encrypted: true, salt, iv, data: cipher })
      } else patch(f, plain)
      count.rekeyed++
    }
    return done()
  }

  if (!theirs) { drop(found, 'unreadable'); return done() }
  let key: CryptoKey | null = null
  const answer = await askImportSecret({ kind: 'enable', verify: async pw => !!(key = await openMasterKey(pw, theirs)) })
  if (answer === 'cancel') return null
  if (answer === 'skip') {
    dropCanary = true
    drop(found, 'skipped')
    return done()
  }
  enables = true
  drop(await open(found, key!), 'unreadable')
  return done()
}
