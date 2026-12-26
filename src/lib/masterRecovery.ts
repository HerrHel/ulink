/**
 * masterRecovery.ts — 恢复密钥与主密码钥匙的绑定、取回（只在安全弹窗里用到，不进首屏）
 */
import { encrypt, decryptForDisplay, deriveKey, verifyCanary, generateCanary, getOldKeys, PBKDF2_ITERATIONS } from '../crypto.js'
import { saltBytes, itOf, toB64, fromB64, rawOf, importRaw, loadKeychain, addOldKeys, type MasterCanary } from './masterKey.js'

const RSA = { name: 'RSA-OAEP', hash: 'SHA-256' } as const
const parseRecoveryKey = (s: string) => s.replace(/[-\s]/g, '').toUpperCase()

/** 核对恢复密钥，对不上返回 null */
export async function openRecoveryKey(recoveryKey: string, c: Record<string, unknown>): Promise<CryptoKey | null> {
  if (!c.recovery_canary || !c.recovery_salt) return null
  const rk = await deriveKey(parseRecoveryKey(recoveryKey), saltBytes(c.recovery_salt), itOf(c.recovery_it))
  return (await verifyCanary(c.recovery_canary as string, rk)) ? rk : null
}

/** 首次设置恢复密钥：校验串 + 绑定 */
export async function newRecovery(recoveryKey: string, key: CryptoKey): Promise<Partial<MasterCanary>> {
  const salt = crypto.getRandomValues(new Uint8Array(32))
  const rk = await deriveKey(parseRecoveryKey(recoveryKey), salt, PBKDF2_ITERATIONS)
  return {
    recovery_canary: await generateCanary(rk), recovery_salt: Array.from(salt), recovery_it: PBKDF2_ITERATIONS,
    ...await bindRecovery(rk, key),
  }
}

/** 用恢复密钥锁一份当前钥匙；rk 必须是 recovery_canary 对应的那把 */
export async function bindRecovery(rk: CryptoKey, key: CryptoKey): Promise<Partial<MasterCanary>> {
  const raw = await rawOf(key)
  if (!raw) return {}
  const pair = await crypto.subtle.generateKey(
    { ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ['encrypt', 'decrypt'],
  )
  const pub = toB64(await crypto.subtle.exportKey('spki', pair.publicKey))
  return {
    rk_pub: await encrypt(pub, key),
    rk_priv: await encrypt(toB64(await crypto.subtle.exportKey('pkcs8', pair.privateKey)), rk),
    rk_key: toB64(await crypto.subtle.encrypt(RSA, pair.publicKey, fromB64(raw))),
  }
}

/** 换钥匙时让恢复密钥跟着能打开新的那把；没绑定过返回空 */
export async function rebindRecovery(c: MasterCanary, oldKey: CryptoKey, newKey: CryptoKey): Promise<Partial<MasterCanary>> {
  if (!c.rk_pub || !c.rk_priv) return {}
  const pub = await decryptForDisplay(c.rk_pub, oldKey)
  const raw = await rawOf(newKey)
  if (!pub || !raw) return {}
  const pk = await crypto.subtle.importKey('spki', fromB64(pub), RSA, false, ['encrypt'])
  return {
    rk_pub: await encrypt(pub, newKey),
    rk_priv: c.rk_priv,
    rk_key: toB64(await crypto.subtle.encrypt(RSA, pk, fromB64(raw))),
  }
}

/** 本机离线改过主密码，期间其他设备给原来那把绑了恢复密钥：把绑定（连同那边的钥匙串）接到新钥匙上 */
export async function carryRecovery(cloud: MasterCanary, key: CryptoKey): Promise<Partial<MasterCanary>> {
  for (const old of getOldKeys(key)) {
    if (!(await verifyCanary(cloud.canary, old))) continue
    await loadKeychain(old, cloud.keys)
    return { keys: await addOldKeys(key, old), ...await rebindRecovery(cloud, old, key) }
  }
  return {}
}

/** 用恢复密钥取回当前钥匙（含钥匙串）；未绑定或取不出返回 null */
export async function openWithRecovery(c: MasterCanary, rk: CryptoKey): Promise<CryptoKey | null> {
  if (!c.rk_priv || !c.rk_key) return null
  try {
    const priv = await crypto.subtle.importKey('pkcs8', fromB64(await decryptForDisplay(c.rk_priv, rk)), RSA, false, ['decrypt'])
    const key = await importRaw(toB64(await crypto.subtle.decrypt(RSA, priv, fromB64(c.rk_key))))
    if (!(await verifyCanary(c.canary, key))) return null
    await loadKeychain(key, c.keys)
    return key
  } catch {
    return null
  }
}
