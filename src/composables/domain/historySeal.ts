/**
 * historySeal.ts — 把开启加密前留下的历史版本补上加密
 *
 * 那时的快照里账号是明文、密码只做了 base64。云端的两样都换成密文；本机的只换密码
 * （账号在本机本来就是明文）。每次解锁后跑一遍，没有要换的就只有一次很小的查询。
 */
import { encrypt, isThreePartCipher, safeDecodePassword } from '../../crypto.js'
import { dbRpc } from '../../lib/dbApi.js'
import { safeGetItem, safeSetItem, safeJsonParse } from '../../lib/storageSafe.js'
import { localHistoryKey, type LocalHistoryVersion } from '../../stores/storage.js'

const PAGE = 200

const isPlain = (v: unknown): v is string => typeof v === 'string' && !!v && !isThreePartCipher(v)

/** 最早的版本把密文对象存成了 JSON 文字：里面已经是密文，只换成三段写法，不能再加密一层 */
function sealedJson(v: string): string {
  if (!v.startsWith('{')) return ''
  const o = safeJsonParse<{ encrypted?: boolean; salt?: string; iv?: string; data?: string } | null>(v, null)
  const s = o?.encrypted === true ? `${o.salt}.${o.iv}.${o.data}` : ''
  return isThreePartCipher(s) ? s : ''
}
const sealPassword = async (v: string, key: CryptoKey) => sealedJson(v) || encrypt(safeDecodePassword(v) || v, key)

/** 返回换好的行数；中途出错就停，下次解锁接着来 */
export async function sealCloudHistory(key: CryptoKey, current: () => boolean): Promise<number> {
  let after = 0
  let sealed = 0
  while (current()) {
    const { data, error } = await dbRpc('my_plain_history', { p_after: after, p_limit: PAGE })
    if (error) throw new Error(error.message)
    const rows = (Array.isArray(data) ? data : []) as Array<{ id: number; username: string | null; password: string | null }>
    if (!rows.length) break
    const items = await Promise.all(rows.map(async r => ({
      id: r.id,
      ...(isPlain(r.username) ? { username: await encrypt(r.username, key) } : {}),
      ...(isPlain(r.password) ? { password: await sealPassword(r.password, key) } : {}),
    })))
    // 加密期间可能锁定、换了主密码或换了账号
    if (!current()) break
    const res = await dbRpc('seal_my_history', { p_items: items })
    if (res.error) throw new Error(res.error.message)
    sealed += Number(res.data) || 0
    after = rows[rows.length - 1].id
    if (rows.length < PAGE) break
  }
  return sealed
}

export async function sealLocalHistory(key: CryptoKey, current: () => boolean): Promise<void> {
  const prefix = localHistoryKey('')
  const names = Object.keys(localStorage).filter(k => k.startsWith(prefix))
  for (const name of names) {
    const raw = safeGetItem(name)
    const list = safeJsonParse<LocalHistoryVersion[] | null>(raw, null)
    if (!Array.isArray(list) || !list.some(v => isPlain(v?.data?.password))) continue
    for (const v of list) {
      const pw = v?.data?.password
      if (!isPlain(pw)) continue
      const [salt, iv, data] = (await sealPassword(pw, key)).split('.')
      v.data.password = { encrypted: true, salt, iv, data }
    }
    // 期间又存了新版本就不覆盖，下次解锁再换
    if (current() && safeGetItem(name) === raw) safeSetItem(name, JSON.stringify(list))
  }
}
