/**
 * vaultCrypto.ts — 私密空间加密 2.0：数据密钥（VDEK）信封与快照加解密（纯函数）
 *
 * 设计见 docs/VAULT_CLOUD_SYNC_DESIGN.md §2～§3。P1 只做「本机静态加密」：
 * - VDEK：随机 256 位，真正加密私密数据的密钥；只以「被包装」的形式落盘。
 * - KEK：由私密空间密码 / 恢复密钥经 PBKDF2 派生（crypto.deriveKey），只用来包装 VDEK。
 *   改密码 / 用恢复密钥重置 = 重新包装 VDEK，数据不需要重新加密。
 * - 快照：整份私密数据集 JSON 做一次 AES-256-GCM，AAD 绑定 kid（密钥标识），
 *   用错密钥或密文被挪到另一把密钥名下都会认证失败，而不是解出垃圾。
 *
 * 本文件不碰 Vue / Store / localStorage，便于单测锁死格式。
 */

/** 快照信封标记与版本：持久化层据此区分「密文快照」与旧版明文快照 */
export const VAULT_ENVELOPE_MARK = '__ulinkVault' as const
export const VAULT_ENVELOPE_VERSION = 2 as const

export interface VaultEnvelope {
  [VAULT_ENVELOPE_MARK]: typeof VAULT_ENVELOPE_VERSION
  /** 加密所用 VDEK 的标识（随机，非秘密） */
  kid: string
  iv: string
  ct: string
}

/** 被 KEK 包装的 VDEK */
export interface WrappedKey {
  iv: string
  ct: string
}

/** 解出的 VDEK：CryptoKey 不可提取，kid 用于与密文快照配对 */
export interface VaultDataKey {
  key: CryptoKey
  kid: string
}

/** 密文快照的 kid 与当前密钥不一致（如导入了别的设备的校验串）——绝不能当成空库覆盖 */
export class VaultKeyMismatchError extends Error {
  constructor(public readonly expected: string, public readonly actual: string) {
    super('私密空间数据与当前密钥不匹配')
    this.name = 'VaultKeyMismatchError'
  }
}

/** 密文认证失败 / 结构损坏 */
export class VaultDecryptError extends Error {
  constructor() {
    super('私密空间数据解密失败')
    this.name = 'VaultDecryptError'
  }
}

/** 需要密钥但私密空间处于锁定状态 */
export class VaultLockedError extends Error {
  constructor() {
    super('私密空间已锁定')
    this.name = 'VaultLockedError'
  }
}

const IV_LENGTH = 12
const enc = new TextEncoder()
const dec = new TextDecoder()

function _bs(u: Uint8Array): ArrayBuffer {
  return new Uint8Array(u) as unknown as ArrayBuffer
}

export function bytesToBase64(buf: Uint8Array): string {
  let s = ''
  const chunk = 8192
  for (let i = 0; i < buf.length; i += chunk) {
    s += String.fromCharCode.apply(null, Array.from(buf.subarray(i, i + chunk)))
  }
  return btoa(s)
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function _aad(kid: string): ArrayBuffer {
  return _bs(enc.encode('ulink-vault:' + kid))
}

export function isVaultEnvelope(v: unknown): v is VaultEnvelope {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return o[VAULT_ENVELOPE_MARK] === VAULT_ENVELOPE_VERSION
    && typeof o.kid === 'string' && o.kid.length > 0
    && typeof o.iv === 'string' && typeof o.ct === 'string'
}

export function isWrappedKey(v: unknown): v is WrappedKey {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return typeof o.iv === 'string' && o.iv.length > 0 && typeof o.ct === 'string' && o.ct.length > 0
}

/** 随机 kid：16 字节 base64url，只做配对标识 */
function _newKid(): string {
  return bytesToBase64(crypto.getRandomValues(new Uint8Array(16)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** 把原始 VDEK 字节导入为不可提取的 AES-GCM 密钥 */
export async function importVdek(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== 32) throw new VaultDecryptError()
  return crypto.subtle.importKey('raw', _bs(raw), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

/**
 * 生成新的 VDEK。返回的 raw 只应用于紧接着的包装，调用方用完即丢（尽力 fill(0)）。
 */
export async function generateVdek(): Promise<{ raw: Uint8Array; kid: string; key: CryptoKey }> {
  const raw = crypto.getRandomValues(new Uint8Array(32))
  const key = await importVdek(raw)
  return { raw, kid: _newKid(), key }
}

/** 用 KEK 包装 VDEK（AAD 绑 kid：包装体不能被挪给另一把 VDEK 的 kid） */
export async function wrapVdek(kek: CryptoKey, raw: Uint8Array, kid: string): Promise<WrappedKey> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: _bs(iv), additionalData: _aad(kid) }, kek, _bs(raw))
  return { iv: bytesToBase64(iv), ct: bytesToBase64(new Uint8Array(ct)) }
}

/**
 * 解包出 VDEK 原始字节——只用于「立即重新包装」（改密码 / 恢复密钥重置 / 补绑恢复密钥），
 * 调用方用完必须 fill(0)。内存里常驻的永远是 importVdek 得到的不可提取密钥。
 */
export async function unwrapVdekRaw(kek: CryptoKey, wrapped: WrappedKey, kid: string): Promise<Uint8Array> {
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: _bs(base64ToBytes(wrapped.iv)), additionalData: _aad(kid) },
      kek,
      _bs(base64ToBytes(wrapped.ct)),
    )
    const raw = new Uint8Array(pt)
    if (raw.length !== 32) throw new Error('bad length')
    return raw
  } catch {
    throw new VaultDecryptError()
  }
}

/** 用 KEK 解包 VDEK，KEK 不对时抛 VaultDecryptError */
export async function unwrapVdek(kek: CryptoKey, wrapped: WrappedKey, kid: string): Promise<VaultDataKey> {
  const raw = await unwrapVdekRaw(kek, wrapped, kid)
  try {
    return { key: await importVdek(raw), kid }
  } finally {
    raw.fill(0)
  }
}

/** 整份快照加密 */
export async function encryptSnapshot(dk: VaultDataKey, data: unknown): Promise<VaultEnvelope> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH))
  const pt = enc.encode(JSON.stringify(data))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: _bs(iv), additionalData: _aad(dk.kid) }, dk.key, _bs(pt))
  return {
    [VAULT_ENVELOPE_MARK]: VAULT_ENVELOPE_VERSION,
    kid: dk.kid,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(ct)),
  }
}

export interface VaultAddress {
  uid: string
  epoch: string
  id: string
  rev: number
  deleted: boolean
}

function itemAad(kid: string, a: VaultAddress) {
  return _bs(enc.encode(JSON.stringify(['ulink-vault-item-v1', kid, a.uid, a.epoch, a.id, a.rev, a.deleted])))
}

export async function sealVaultItem(dk: VaultDataKey, a: VaultAddress, value: unknown): Promise<WrappedKey> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH))
  const bytes = enc.encode(JSON.stringify(value))
  const padded = new Uint8Array(Math.ceil(bytes.length / 256) * 256).fill(32)
  padded.set(bytes)
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: _bs(iv), additionalData: itemAad(dk.kid, a) }, dk.key, padded)
  return { iv: bytesToBase64(iv), ct: bytesToBase64(new Uint8Array(ct)) }
}

export async function openVaultItem(dk: VaultDataKey, a: VaultAddress, payload: WrappedKey): Promise<unknown> {
  try {
    const pt = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: _bs(base64ToBytes(payload.iv)), additionalData: itemAad(dk.kid, a),
    }, dk.key, _bs(base64ToBytes(payload.ct)))
    return JSON.parse(dec.decode(pt))
  } catch {
    throw new VaultDecryptError()
  }
}

/**
 * 整份快照解密。
 * - kid 不一致 → VaultKeyMismatchError（数据仍完好，只是这把钥匙打不开，调用方必须中止而不是当空库）
 * - 认证失败 / JSON 损坏 → VaultDecryptError
 * 错误消息是固定文案，不携带任何原文片段（JSON.parse 的原生报错会带出明文，见设计文档 §11.1 ③）。
 */
export async function decryptSnapshot(dk: VaultDataKey, env: VaultEnvelope): Promise<unknown> {
  if (env.kid !== dk.kid) throw new VaultKeyMismatchError(dk.kid, env.kid)
  let text: string
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: _bs(base64ToBytes(env.iv)), additionalData: _aad(env.kid) },
      dk.key,
      _bs(base64ToBytes(env.ct)),
    )
    text = dec.decode(pt)
  } catch {
    throw new VaultDecryptError()
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new VaultDecryptError()
  }
}
