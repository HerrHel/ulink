/**
 * masterKey.ts — 主密码的钥匙串与恢复密钥（纯计算，不碰存储与网络）
 *
 * 主密码直接派生数据密钥，改主密码就等于换钥匙。私密空间、历史版本、还没跟上的其他设备手里
 * 总有旧钥匙加密的内容，逐处重加密不可能不漏，所以改成「旧钥匙不扔」：
 * - keys：历代旧钥匙，每把单独用当前钥匙锁好。多设备各加各的，按字符串取并集即可，不会互相覆盖。
 * - rk_*：恢复密钥对应一对 RSA 钥匙。私钥用恢复密钥锁好；改主密码时用公钥把新钥匙锁给它，
 *   因此改密时不需要用户再输恢复密钥，而只知道旧主密码的人也拿不到新钥匙。
 *   公钥同样用当前钥匙锁着存放，防止云端被换成别人的公钥。
 * - lost：打不开的旧主密码校验信息（恢复密钥未绑定就重置、切到云端主密码时留下），想起旧密码还能找回。
 */
import {
  encrypt, decryptForDisplay, deriveKey, verifyCanary, setOldKeys, getOldKeys, PBKDF2_DEFAULT_ITERATIONS,
} from '../crypto.js'

export type LostCanary = Pick<MasterCanary, 'canary' | 'salt' | 'it' | 'keys'>
export interface MasterCanary extends Record<string, unknown> {
  canary: string
  salt: number[]
  it?: number
  keys?: string[]
  rk_pub?: string
  rk_priv?: string
  rk_key?: string
  lost?: LostCanary[]
  /** 还没传到云端；base 是云端应有的那一版，不一致说明其他设备另有改动 */
  unsynced?: { base: string | null }
}

/** 钥匙本身不可导出；这里留一份用它自己锁住的原始字节，换钥匙时才拆开 */
const _self = new WeakMap<CryptoKey, string>()

export const toB64 = (b: ArrayBuffer | Uint8Array) => {
  let s = ''
  for (const x of b instanceof Uint8Array ? b : new Uint8Array(b)) s += String.fromCharCode(x)
  return btoa(s)
}
export const fromB64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0))

export function saltBytes(salt: unknown): Uint8Array {
  if (salt instanceof Uint8Array) return salt
  if (!salt || typeof salt !== 'object') return new Uint8Array(0)
  return new Uint8Array(Array.isArray(salt) ? salt : Object.values(salt as Record<string, number>))
}
export const itOf = (v: unknown): number => (typeof v === 'number' ? v : PBKDF2_DEFAULT_ITERATIONS)

export async function importRaw(b64: string): Promise<CryptoKey> {
  const key = await crypto.subtle.importKey('raw', fromB64(b64), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  _self.set(key, await encrypt(b64, key))
  return key
}

/** 与 crypto.deriveKey 得到同一把钥匙，但允许日后放进钥匙串 */
export async function deriveMasterKey(password: string, salt: unknown, it: unknown): Promise<CryptoKey> {
  let raw = ''
  const key = await deriveKey(password, saltBytes(salt), itOf(it), b => { raw = toB64(b) })
  _self.set(key, await encrypt(raw, key))
  return key
}

export async function rawOf(key: CryptoKey): Promise<string> {
  const s = _self.get(key)
  return s ? decryptForDisplay(s, key) : ''
}

/** 验证主密码并打开钥匙串；密码不对返回 null */
export async function openMasterKey(password: string, c: Pick<MasterCanary, 'canary' | 'salt' | 'it' | 'keys'>): Promise<CryptoKey | null> {
  const key = await deriveMasterKey(password, c.salt, c.it)
  if (!(await verifyCanary(c.canary, key))) return null
  await loadKeychain(key, c.keys)
  return key
}

export async function loadKeychain(key: CryptoKey, sealed: unknown): Promise<void> {
  const olds = [...getOldKeys(key)]
  const have = new Set(await Promise.all(olds.map(rawOf)))
  for (const s of Array.isArray(sealed) ? sealed : []) {
    const raw = typeof s === 'string' ? await decryptForDisplay(s, key) : ''
    if (!raw || raw === s || have.has(raw)) continue
    have.add(raw)
    try { olds.push(await importRaw(raw)) } catch { /* 损坏的一条不影响其余 */ }
  }
  setOldKeys(key, olds)
}

/** 把 old 及它自己的钥匙串并入 key，返回锁好的列表（写进校验数据的 keys） */
export async function addOldKeys(key: CryptoKey, ...added: CryptoKey[]): Promise<string[]> {
  const mine = await rawOf(key)
  const out = new Map<string, CryptoKey>()
  for (const k of [...getOldKeys(key), ...added.flatMap(a => [a, ...getOldKeys(a)])]) {
    const raw = await rawOf(k)
    if (raw && raw !== mine && !out.has(raw)) out.set(raw, k)
  }
  setOldKeys(key, [...out.values()])
  return Promise.all([...out.keys()].map(raw => encrypt(raw, key)))
}

/** key 自己或钥匙串里是否有能打开这份校验数据的钥匙 */
export async function chainOpens(key: CryptoKey, canary: string): Promise<boolean> {
  for (const k of [key, ...getOldKeys(key)]) if (await verifyCanary(canary, k)) return true
  return false
}

/** 生成一份恢复密钥（24 位，四位一组；不含易混淆的字符） */
export function randomRecoveryKey(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const raw = Array.from(crypto.getRandomValues(new Uint8Array(24)), b => chars[b % chars.length]).join('')
  return raw.match(/.{4}/g)!.join('-')
}

export const toLost = (c: MasterCanary): LostCanary => ({ canary: c.canary, salt: c.salt, it: c.it, ...(c.keys?.length ? { keys: c.keys } : {}) })

export function mergeLost(...lists: Array<LostCanary[] | undefined>): LostCanary[] {
  const out = new Map<string, LostCanary>()
  for (const l of lists.flatMap(x => x ?? [])) if (l?.canary && !out.has(l.canary)) out.set(l.canary, l)
  return [...out.values()]
}
