import type { DataPatch } from './types.js'

// 只保存一份可丢弃的数字倒排表，绝不写入原文、拼音或 RAG 切片。
// 相邻槽位存差值。限制缓存大小，避免挤占主数据的存储配额。
const MAX_BYTES = 48 * 1024 * 1024
/**
 * 索引算法版本。改了分词、入库字段或升级 pinyin-pro 后必须加一，否则旧缓存照样命中、静默漏搜。
 * postingCache.test.ts 用固定样本核对倒排结果，算法变了没加版本会红。
 */
export const POSTINGS_VERSION = 1
export function pack(postings: Map<number, number[]>): Uint8Array<ArrayBuffer> {
  let bytes = new Uint8Array(65536)
  let n = 0
  const write = (value: number) => {
    if (n + 5 > bytes.length) {
      if (bytes.length >= MAX_BYTES) throw Error('cache limit')
      const next = new Uint8Array(Math.min(MAX_BYTES, bytes.length * 2))
      next.set(bytes)
      bytes = next
    }
    while (value >= 128) {
      bytes[n++] = (value & 127) | 128
      value = Math.floor(value / 128)
    }
    bytes[n++] = value
  }
  write(postings.size)
  for (const [key, slots] of postings) {
    write(key)
    write(slots.length)
    let prev = -1
    for (const slot of slots) { write(slot - prev); prev = slot }
  }
  return bytes.subarray(0, n)
}

export function unpack(bytes: Uint8Array, docs: number): Map<number, number[]> {
  let n = 0
  function read() {
    let v = 0
    for (let mul = 1; mul <= 2 ** 28 && n < bytes.length; mul *= 128) {
      const b = bytes[n++]
      v += (b & 127) * mul
      if (b < 128) return v
    }
    throw Error('bad cache')
  }
  const out = new Map<number, number[]>()
  for (let count = read(); count > 0; count--) {
    const key = read()
    const size = read()
    if (out.has(key) || !size || size > docs || size > bytes.length - n) throw Error('bad list')
    const slots = new Array<number>(size)
    let slot = -1
    for (let i = 0; i < size; i++) {
      const delta = read()
      slot += delta
      if (!delta || slot >= docs) throw Error('bad slot')
      slots[i] = slot
    }
    out.set(key, slots)
  }
  if (n !== bytes.length) throw Error('trailing data')
  return out
}

interface Stored {
  key: CryptoKey
  iv: Uint8Array<ArrayBuffer>
  data: ArrayBuffer
  stamp: string
}

function access(save?: Stored, current?: () => boolean): Promise<Stored | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('ulink-search-cache', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('index')
    open.onerror = open.onblocked = () => reject(Error('cache unavailable'))
    open.onsuccess = () => {
      const db = open.result
      try {
        if (current && !current()) throw Error('stale cache')
        const tx = db.transaction('index', save ? 'readwrite' : 'readonly')
        const store = tx.objectStore('index')
        const req = save ? store.put(save, 1) : store.get(1)
        tx.oncomplete = () => resolve(save ? undefined : req.result)
        tx.onabort = () => reject(Error('cache aborted'))
      } catch (err) { reject(err) }
      finally { db.close() }
    }
  })
}

export async function openPostings(owner: string, patch: DataPatch, docs: number) {
  const encoded = new TextEncoder().encode(JSON.stringify([POSTINGS_VERSION, location.pathname, owner, patch]))
  const additionalData = await crypto.subtle.digest('SHA-256', encoded)
  const stamp = Array.from(new Uint8Array(additionalData)).join('.')
  async function save(postings: Map<number, number[]>, current: () => boolean) {
    const bytes = pack(postings)
    const estimate = await navigator.storage?.estimate?.()
    if (!current() || (estimate?.quota && estimate.quota - (estimate.usage ?? 0) < bytes.length * 2 + MAX_BYTES)) return false
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, bytes)
    if (!current()) return false
    await access({ data, iv, key, stamp }, current)
    return true
  }
  const hit = await access()
  if (hit?.stamp === stamp && hit.data.byteLength <= MAX_BYTES + 16) {
    try {
      const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: hit.iv, additionalData }, hit.key, hit.data)
      return { postings: unpack(new Uint8Array(raw), docs), save }
    } catch { /* 不可读时覆盖旧缓存 */ }
  }
  return { postings: undefined, save }
}
