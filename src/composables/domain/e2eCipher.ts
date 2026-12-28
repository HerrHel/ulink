/**
 * e2eCipher.ts — 端到端加密的字段加解密
 *
 * 2026-12-23 从 useE2E 原样拆出。同步推送 / 拉取 / 版本历史只需要「是否已解锁」与字段加解密，
 * 而 useE2E 的解锁、改主密码要反过来触发同步，合在一个文件里就成了循环引用。
 * 本文件只读 e2eStore 的密钥与状态，不得引用 useE2E 或任何同步模块。
 */
import { computed } from 'vue'
import { useE2EStore } from '../../stores/e2e.js'
import { encrypt, decryptForDisplay, isThreePartCipher, safeDecodePassword } from '../../crypto.js'
import { ENCRYPT_FIELDS, LEGACY_DECRYPT_FIELDS, _fieldsNeedUnlock, isPlainPassword } from '../../lib/e2eFields.js'
import type { EntityType } from '../../types.js'

export function useE2ECipher() {
  const e2eStore = useE2EStore()
  const isE2EEnabled = computed(() => e2eStore.isE2EEnabled)
  const isUnlocked = computed(() => e2eStore.isUnlocked)

  /** 获取缓存的密钥（仅在 isUnlocked=true 时有效） */
  function _getKey(): CryptoKey | null {
    // e2e.ts 通过 readonly() 暴露 cryptoKey，TS 上其 usages 为 readonly KeyUsage[]，
    // 与目标 CryptoKey（可变 KeyUsage[]）类型不兼容；这里只丢弃 readonly 标记，运行时无影响。
    return e2eStore.cryptoKey as CryptoKey | null
  }

  async function encryptField(value: string): Promise<string> {
    const key = _getKey()
    if (!key || !value || isThreePartCipher(value)) return value
    return encrypt(value, key)
  }

  async function decryptField(value: string): Promise<string> {
    const key = _getKey()
    if (!value) return value
    if (!key) {
      // 未解锁兜底：key 不在内存时报不出明文。明文（非三段）原样穿透给 UI 显示；
      // 三段密文（salt.iv.data）一旦原样进模板 {{ bookmark.notes }}/{{ bookmark.username }}
      // 会渲染成长串乱码——返空，与"已解锁但用错 key 解不开"语义一致（见下），UI 显空不显乱码。
      // 解锁后 decryptStoreItems 仍能用真 key 把真密文补解成明文，故不会丢数据。
      return isThreePartCipher(value) ? '' : value
    }
    // 走展示专用解密：解不开（三段但 GCM 认证失败 / key 不匹配）返 '' 而非返原密文。
    // decryptField 服务于 decryptItem / decryptStoreItems 还原视图给 UI 的展示语境——
    // decrypt（同步管线容错版）对"三段+失败"返原 ciphertext，会被模板 {{ bookmark.notes }}
    // 直接渲染成长串密文乱码（改密码后旧 key 密文用新 key 解、或异 E2E 状态密文进 store
    // 后用错 key 解时即落入此分支）。改走 decryptForDisplay 后解不开返空，与 password
    // 路径 decryptPasswordWithKey 语义一致。同步管线本身不调用本函数（先 decryptItem 再
    // merge，merge 不再解密），故此处改严格不影响同步容错。
    return decryptForDisplay(value, key)
  }

  async function encryptItem<T extends Record<string, unknown>>(
    type: EntityType,
    item: T,
    opts?: { changedFields?: string[] | null },
  ): Promise<T> {
    const key = _getKey()
    // E2E 启用但未解锁时禁止静默返回明文：若本次确有非空敏感字段需加密，则 throw，
    // 由调用方（_pushFromQueue）判定该条目静默排队等解锁。若敏感字段全空（如只改了
    // title/url 的书签、或无所谓敏感的 category），无需 key 即可明文推送——支持锁定态
    // 同步普通内容。未启用 E2E 时无 key 属正常路径，原样透传。
    // LOCK-FIX：判定与 syncPush._opNeedsUnlock 共用 _fieldsNeedUnlock，基于「本次真实
    // 变更字段」（opts.changedFields）而非「数据当前值」。全量 patch（saveBm）携带未改动
    // 的 username 时，仅移动/改标题的变更不再被误判需解锁；partial update 只上云
    // changedFields，username 明文不出本地，锁定态可安全推送。
    if (!key) {
      if (isE2EEnabled.value) {
        if (_fieldsNeedUnlock(type, item, opts?.changedFields)) {
          throw new Error('E2E 已启用但未解锁，无法加密后推送')
        }
      }
      return item
    }
    const fields = ENCRYPT_FIELDS[type]
    const result = { ...item } as Record<string, unknown>
    for (const f of fields) {
      const val = result[f]
      if (typeof val === 'string' && val) result[f] = await encryptField(val)
    }
    // 旧备份导入等途径带进来的 base64 密码：本机那份解锁时会换掉，上云的这份现在就得是密文
    if (type === 'bookmark' && isE2EEnabled.value && isPlainPassword(result.password)) {
      const [salt, iv, data] = (await encrypt(safeDecodePassword(result.password) || result.password, key)).split('.')
      result.password = { encrypted: true, salt, iv, data }
    }
    return result as T
  }

  /** 返回浅拷贝后的解密对象，不 mutate 入参；调用方必须使用返回值。 */
  async function decryptItem<T extends Record<string, unknown>>(type: EntityType, item: T): Promise<T> {
    const key = _getKey()
    if (!key) return item
    // 加密字段 + 旧密文遗留字段并集：前者是当前仍会加密的敏感字段，后者是云端已改明文
    // 但历史行里可能仍是密文的字段。crypto.decrypt 对非三段/解不开的输入原样返回，
    // 故明文串安全穿透，只有真旧密文被解开。两组并集去重逐字段 try decrypt。
    const fields = new Set<string>([...ENCRYPT_FIELDS[type], ...LEGACY_DECRYPT_FIELDS[type]])
    const result = { ...item } as Record<string, unknown>
    for (const f of fields) {
      const val = result[f]
      if (typeof val === 'string' && val) {
        const decrypted = await decryptField(val)
        // 解不开（decryptField 对三段但 GCM 认证失败 / 错 key 返 ''）时保留原密文，绝不置空：
        // 置空会经 merge assign 用空串覆盖本地 url/notes 并 saveAppData 落盘，push 再把空值
        // 推回云端覆盖明文，造成不可逆丢失（真实事故：登录后一批书签 url 变空白）。
        result[f] = decrypted !== '' ? decrypted : val
      }
    }
    return result as T
  }

  return { isE2EEnabled, isUnlocked, getKey: _getKey, encryptField, decryptField, encryptItem, decryptItem }
}
