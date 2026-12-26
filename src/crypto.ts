/**
 * crypto.ts — 密码工具 + E2E 加密（AES-256-GCM）
 *
 * 旧功能：base64 编码/解码（safeAtob/safeDecodePassword）
 * P2 新增：PBKDF2 密钥派生 + AES-256-GCM 加密/解密
 */
export function safeBtoa(s: string): string {
  if (typeof s !== 'string' || !s) return ''
  try {
    const bytes = new TextEncoder().encode(s)
    let binary = ''
    const chunk = 8192
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)))
    }
    return btoa(binary)
  } catch {
    return s
  }
}

export function safeAtob(s: string): string {
  if (typeof s !== 'string' || !s) return ''
  try {
    const binary = atob(s)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  } catch (_) {
    return s
  }
}

export function safeDecodePassword(storedPassword: string): string {
  if (!storedPassword) return ''
  return safeAtob(storedPassword)
}

// ══════════════════════════════════════════════════
// E2E 加密（P2）
// ══════════════════════════════════════════════════

/**
 * 当前新加密所用的 PBKDF2 迭代数。升级时改这（新密文/新 canaryData 会带新值）。
 * 与 PBKDF2_DEFAULT_ITERATIONS 解耦——后者是旧数据无 it 字段时的回退，固定 600000
 * 不随本常量演进。二者当下相同（都 600000），将来升 PBKDF2_ITERATIONS 后才分离。
 */
export const PBKDF2_ITERATIONS = 600000
const SALT_LENGTH = 32
const IV_LENGTH = 12

/**
 * "无 it 元数据时的回退默认"——**硬编码 600000，不随 PBKDF2_ITERATIONS 演进**。
 *
 * 升级 PBKDF2_ITERATIONS（如改 800000）后，新生密文/新 canaryData 携带 it=800000，
 * 但**已存的旧 canaryData 不带 it 字段**（或带 600000）——这些必须按其生成时的 600000
 * 派生 key 才能验通。若把它写成 `= PBKDF2_ITERATIONS`，升级常量后回退默认也变 800000，
 * 旧 canaryData 会按 800000 派生 → 与旧密文 600000 的 key 不符 → GCM 认证失败锁死。
 * 故此常量与 PBKDF2_ITERATIONS 解耦：它是"历史现网唯一在用值"的固化兼容回退，
 * 升级 PBKDF2_ITERATIONS 时此常量**保持 600000 不动**。
 */
export const PBKDF2_DEFAULT_ITERATIONS = 600000

/** 真密文段长：salt 32B→44 字符、iv 12B→16 字符、data≥17B→≥24 字符（btoa 输出恒 4 的倍数） */
const B64_SEGMENT_RE = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * L15：salt.iv.data 三段密文判定单一出口，避免 useSyncMapping/useE2E/decrypt 口径漂移
 *
 * 2026-08-10 收紧：旧判定只查「三段点分隔全非空」，把无 scheme 三段域名（www.example.com）、
 * 版本号（v1.2.3）、纯数字（123.456.789）等普通三段文本误判为密文 → domain()/displayText()
 * 显空白、saveBm 密文保护误拦编辑（真实事故：另一设备同步后卡片网址空白但点击可打开，
 * 提示「含加密字段请先解锁」且与解锁状态无关）。本系统真密文（encrypt/encryptPassword/canary）
 * 恒为 base64(salt 32B→44 字符).base64(iv 12B→16 字符).base64(data≥17B→≥24 字符) 三段，
 * SALT_LENGTH/IV_LENGTH 自引入未变（见 crypto.ts 历史），故按段长 + base64 字形收紧判定：
 * 真密文全通过，普通三段文本（段长非 4 倍数/含非 base64 字符）全排除，零误伤。
 */
export function isThreePartCipher(s: string): boolean {
  if (typeof s !== 'string' || !s) return false
  const parts = s.split('.')
  if (parts.length !== 3) return false
  const [salt, iv, data] = parts
  if (!salt || !iv || !data) return false
  if (salt.length !== 44 || iv.length !== 16 || data.length < 24 || data.length % 4 !== 0) return false
  return B64_SEGMENT_RE.test(salt) && B64_SEGMENT_RE.test(iv) && B64_SEGMENT_RE.test(data)
}

function _toBuffer(str: string): Uint8Array {
  if (typeof str !== 'string') return new Uint8Array(0)
  return new TextEncoder().encode(str)
}

/**
 * 把 Uint8Array 规整为 Web Crypto 可接受的 BufferSource。
 *
 * 两路约束冲突的折中：
 * - 运行时：Node 24 / CI 的 SubtleCrypto 拒绝由 TypedArray 派生的 ArrayBuffer
 *   （.buffer.slice 出来的 ArrayBuffer-instanceof 检测会失败），但接受
 *   TypedArray 本身。故运行时必须返回 Uint8Array。
 * - 类型层：TS 5.7+ 把 TypedArray 泛型化，`Uint8Array<ArrayBufferLike>`
 *   含 SharedArrayBuffer，不满足 `BufferSource<ArrayBuffer>`，TS 报错。
 *
 * 因此运行时 `new Uint8Array(u)` 拷贝一份（底层必为纯 ArrayBuffer），
 * 类型上断言为 ArrayBuffer 以满足 Web Crypto 的 BufferSource 约束。
 */
function _bs(u: Uint8Array): ArrayBuffer {
  return new Uint8Array(u) as unknown as ArrayBuffer
}

function _fromBuffer(buf: ArrayBuffer | Uint8Array): string {
  return new TextDecoder().decode(buf)
}

function _bufToBase64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  let binary = ''
  const chunk = 8192
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)))
  }
  return btoa(binary)
}

function _base64ToBuf(b64: string): Uint8Array {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * PBKDF2 从主密码派生 AES-256 密钥
 * @param onRaw 需要把钥匙放进钥匙串时取原始字节（见 lib/masterKey.ts）；钥匙对象本身始终不可导出
 * @param iterations 可选迭代数——密文生成时的值（升级常量后旧密文需用其原始值才能解。
 *   见 PBKDF2_DEFAULT_ITERATIONS 注释）。未传则用当前默认常量，等价于历史行为。
 */
export async function deriveKey(masterPassword: string, salt: Uint8Array | ArrayLike<number> | Record<string, number>, iterations: number = PBKDF2_ITERATIONS, onRaw?: (raw: ArrayBuffer) => void): Promise<CryptoKey> {
  if (!salt) throw new Error('deriveKey: salt is required')
  const saltBytes = salt instanceof Uint8Array ? salt : new Uint8Array(Array.isArray(salt) ? salt : Object.values(salt))
  if (saltBytes.length === 0) throw new Error('deriveKey: salt must not be empty')
  const keyMaterial = await crypto.subtle.importKey(
    'raw', _bs(_toBuffer(typeof masterPassword === 'string' && masterPassword.length > 512 ? masterPassword.slice(0, 512) : (masterPassword || ''))), 'PBKDF2', false, onRaw ? ['deriveBits'] : ['deriveKey'],
  )
  const it = typeof iterations === 'number' && Number.isFinite(iterations) && iterations > 0 ? Math.floor(iterations) : PBKDF2_ITERATIONS
  if (onRaw) {
    const raw = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: _bs(saltBytes), iterations: it, hash: 'SHA-256' }, keyMaterial, 256)
    onRaw(raw)
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  }
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: _bs(saltBytes), iterations: it, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/** 改主密码前用过的旧钥匙（见 lib/masterKey.ts）：当前钥匙打不开时依次尝试 */
const _oldKeys = new WeakMap<CryptoKey, readonly CryptoKey[]>()
export const setOldKeys = (key: CryptoKey, olds: readonly CryptoKey[]): void => { _oldKeys.set(key, olds) }
export const getOldKeys = (key: CryptoKey): readonly CryptoKey[] => _oldKeys.get(key) ?? []

/** 解开一段密文；当前钥匙与旧钥匙都打不开则抛错 */
async function _open(ivB64: string, dataB64: string, key: CryptoKey): Promise<string> {
  const iv = _bs(_base64ToBuf(ivB64))
  const data = _bs(_base64ToBuf(dataB64))
  try {
    return _fromBuffer(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data))
  } catch (e) {
    for (const old of getOldKeys(key)) {
      try { return _fromBuffer(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, old, data)) } catch { /* 试下一把 */ }
    }
    throw e
  }
}

/** 这段密文是否就是用当前钥匙（而不是旧钥匙）加密的 */
export async function isCurrentCipher(ciphertext: string, key: CryptoKey): Promise<boolean> {
  const [, iv, data] = ciphertext.split('.')
  try {
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: _bs(_base64ToBuf(iv)) }, key, _bs(_base64ToBuf(data)))
    return true
  } catch {
    return false
  }
}

/** AES-256-GCM 加密，返回 base64 编码的 salt:iv:ciphertext */
export async function encrypt(plaintext: string, key: CryptoKey): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH))
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH))
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: _bs(iv) },
    key,
    _bs(_toBuffer(plaintext)),
  )
  // 格式: base64(salt) + "." + base64(iv) + "." + base64(ciphertext)
  const out = _bufToBase64(salt) + '.' + _bufToBase64(iv) + '.' + _bufToBase64(encrypted)
  // S6：防御性校验 —— base64 字母表不含 "."，输出必须恰好 3 段；若不是，说明基础假设被打破，
  // 立即抛错而非返回可被误解析的密文（saveBm 依赖此契约走 EncryptedPassword 切片）。
  if (!isThreePartCipher(out)) {
    throw new Error('加密输出格式异常：期望 salt.iv.data 三段')
  }
  return out
}

/** AES-256-GCM 解密 */
export async function decrypt(ciphertext: string, key: CryptoKey): Promise<string> {
  if (typeof ciphertext !== 'string') return ''
  if (!key) return ciphertext
  if (!isThreePartCipher(ciphertext)) return ciphertext
  const parts = ciphertext.split('.')
  try {
    return await _open(parts[1], parts[2], key)
  } catch {
    return ciphertext
  }
}

/**
 * 展示专用解密：与 decrypt 的唯一差异是「三段但解不开」时返 '' 而非返原 ciphertext。
 *
 * decrypt 的「返原值」降级服务于同步管线（单条坏字段别污染整批 pull/Realtime merge），
 * 不能动。但展示链路（decryptItem / decryptStoreItems → BookmarkCard 渲染 notes/username）
 * 的需求相反：解不开要返空、绝不把密文长串回吐 UI。改密码/reset 后旧 key 加密的历史
 * 密文用新 key 解、或异 E2E 状态下密文进 store 后用错 key 解，都会走这条「三段 + GCM
 * 失败」分支——decrypt 会返回完整 salt.iv.data 串，模板 {{ bookmark.notes }} 直接渲染
 * 出长串密文乱码。此处独立走一次 crypto.subtle.decrypt 并 catch 返 ''，对齐
 * decryptPasswordWithKey 对象分支语义（解不开即空，与锁定态一致）。
 *
 * 非三段输入（明文 / 旧 base64 / 空）原样返回——展示语境下「非密文」本就该原样显示，
 * 这与 decrypt 对非密文的处理一致，差异仅在「三段 + 失败」分支。
 */
export async function decryptForDisplay(ciphertext: string, key: CryptoKey): Promise<string> {
  if (typeof ciphertext !== 'string') return ''
  if (!key) return ''
  if (!isThreePartCipher(ciphertext)) return ciphertext
  const parts = ciphertext.split('.')
  try {
    return await _open(parts[1], parts[2], key)
  } catch {
    // GCM 认证失败 / base64 非法 / key 不匹配 —— 一律返 ''，绝不回吐密文给 UI。
    return ''
  }
}

/** 密码是密文、却用手里的钥匙打不开。表单里它显示为空，保存时必须沿用原值，不能当成用户清空了 */
export async function isUnreadablePassword(stored: string | EncryptedPassword | null | undefined, key: CryptoKey | null): Promise<boolean> {
  const cipher = typeof stored === 'string' ? isThreePartCipher(stored) : !!stored?.encrypted
  return cipher && (await decryptPasswordWithKey(stored, key)) === ''
}

/** 生成 canary 明文（用于验证主密码是否正确） */
export async function generateCanary(key: CryptoKey): Promise<string> {
  return encrypt('linkvault-canary-v1', key)
}

/**
 * 验证 canary：直接做 GCM 解密，靠 AES-GCM 认证标签判定真伪，而非「解出明文是否等于固定串」。
 *
 * 旧实现走 decrypt()，但 decrypt() 对 3 段但非法/被篡改的输入做了优雅降级——catch 后
 * 返回原输入串（见 decrypt 注释，单条坏字段不应污染整次 pull）。canary 验证若复用这条
 * 吞错路径，判定就退化为「返回串 !== 'linkvault-canary-v1'」即认为假，这本也能拦住篡改，
 * 但耦合了 decrypt 的降级行为：一旦某平台 SubtleCrypto 对特定篡改的 base64/GCM 走的
 * 分支不同（如 CI Linux Node 与本地 Windows jsdom 在 atob 容错、buffer 对齐上的差异），
 * 可能误把篡改辩过。canary 的语义是「密钥是否正确」，该用 GCM 认证本身回答——解密抛错即
 * 密钥不匹配，绝不依赖返回值串比较。故此处独立走一次 crypto.subtle.decrypt，不吞错。
 */
export async function verifyCanary(encrypted: string, key: CryptoKey): Promise<boolean> {
  try {
    if (!isThreePartCipher(encrypted)) return false
    const parts = encrypted.split('.')
    const iv = new Uint8Array(_base64ToBuf(parts[1]))
    const data = _base64ToBuf(parts[2])
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: _bs(iv) },
      key,
      _bs(data),
    )
    return _fromBuffer(decrypted) === 'linkvault-canary-v1'
  } catch (_) {
    // GCM 认证失败 / base64 非法 / 段数不对 —— 一律视为认证不通过
    return false
  }
}

// ══════════════════════════════════════════════════
// 密码加密/解密（兼容旧版 base64）
// ══════════════════════════════════════════════════

import type { EncryptedPassword } from './types.js'

/**
 * 用已就绪的 E2E cryptoKey 解密 EncryptedPassword 对象为明文。
 *
 * 卡片/详情面板展示密码用：saveBm 在 E2E 解锁时用 e2eStore.cryptoKey（全局 E2E 密钥）
 * 加密密码 → 存为 EncryptedPassword 对象（见 useBookmark.saveBm）。展示时拿同一把
 * cryptoKey 解密即可，无需主密码重新派生（与加密侧一致）。
 *
 * 与 autoMigratePassword 对象分支的区别：后者用 deriveKey(masterPassword, salt) 重新派生
 * key——那是为「迁移旧数据」设计的独立路径，本函数面向「运行时已解锁、key 在内存」的展示场景。
 *
 * 非 EncryptedPassword 对象（如 string/null）直接返回原值，交由调用方分支处理。
 */
export async function decryptPasswordWithKey(
  stored: string | EncryptedPassword | null | undefined,
  cryptoKey: CryptoKey | null,
): Promise<string> {
  if (!stored) return ''
  if (typeof stored === 'object' && stored.encrypted === true) {
    if (!cryptoKey) return ''
    if (typeof stored.iv !== 'string' || typeof stored.data !== 'string' || stored.iv.length !== 16) return ''
    // 解不开即不显示，绝不把密文回吐 UI。
    //
    // 旧实现此处走 decrypt(ciphertext, cryptoKey)：decrypt 对「三段但 GCM 认证失败」
    // 的输入做了优雅降级——catch 后返回原 ciphertext 串（见 decrypt 注释，单条坏字段
    // 不该污染整次 pull，那是它服务于 ENCRYPT_FIELDS 通用字段的正确语义）。
    // 但 password 展示端复用这条降级路径会泄漏密文：本机主密码 A 解锁（key_A），某设备
    // 用主密码 B 改了密码并 push，Realtime 拉到用 key_B 加密的 EncryptedPassword 对象
    //（decryptItem 不解 password——它不在 ENCRYPT_FIELDS，见 useE2E 注释），BookmarkCard
    // 用 key_A 去解 → GCM 认证失败 → decrypt 回退返回完整 ciphertext=b64(salt).b64(iv).b64(data)
    // → decodedPw 被写成这串长密文 → 模板渲染出「长串无意义字符」（即用户报的小眼睛乱码）。
    //
    // password 的展示语义与 ENCRYPT_FIELDS 不同：后者服务于同步（同步管线要容单条坏字段，
    // 宁可保留原文回写也不让一条拖垮整批）；password 展示只关心「能否正确解出明文」，
    // 解不出就空——等价于锁定态的『不显示』，安全性不降（GCM 保证非本系统密文不会误解成
    // 有意义明文，故正确 key 永远能解、错 key 必返空，UI 绝不暴露密文形态）。此处独立走一次
    // crypto.subtle.decrypt 并 catch 返 ''，不复用 decrypt 的降级。base64 解析亦在 try 内——
    // 损坏盐/iv 的非法 base64 同样 catch 返空，不抛 InvalidCharacterError 污染展示。
    try {
      return await _open(stored.iv, stored.data, cryptoKey)
    } catch {
      return ''
    }
  }
  // A1-004：E2E 已启用且未解锁时，禁止把旧 base64/string 解码进 UI（锁定态应与对象密文一致为空）
  // 调用方应在 isE2EEnabled && !isUnlocked 时不传 cryptoKey 且期望 ''；此处 string 仅在「无 E2E 或已解锁」语义下由调用方保证。
  // 为双保险：cryptoKey 显式为 null 且 string 时仍 decode 是旧路径——由 BookmarkCard 在锁定时跳过调用。
  if (typeof stored === 'string') {
    if (isThreePartCipher(stored)) {
      if (!cryptoKey) return ''
      return decryptForDisplay(stored, cryptoKey)
    }
    return safeDecodePassword(stored)
  }
  return ''
}
