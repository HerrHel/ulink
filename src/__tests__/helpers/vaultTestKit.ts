/**
 * vaultTestKit.ts — 私密空间加密 2.0 的单测辅助
 *
 * 私密数据集落盘后是信封密文（不再写 localStorage），测试要读回内容需真实解密。
 * - unlockVaultForTest：生成真实 VDEK，置「已启用 + 已解锁」（与用户解锁后的状态一致）
 * - decryptStoredVault：把内存版 IDB 里存的信封解回数据集
 */
import { useVaultStore } from '../../stores/vault.js'
import { generateVdek, decryptSnapshot, isVaultEnvelope, type VaultDataKey } from '../../lib/vaultCrypto.js'

export const VAULT_IDB_KEY = 'linkvault_vault_v1'

let _dk: VaultDataKey | null = null

export async function unlockVaultForTest(): Promise<VaultDataKey> {
  const v = await generateVdek()
  v.raw.fill(0)
  _dk = { key: v.key, kid: v.kid }
  const store = useVaultStore()
  store.setEnabled(true)
  store.setKey(_dk)
  store.setUnlocked(true)
  return _dk
}

/** 解密内存 IDB 中的私密数据集；不存在返回 null */
export async function decryptStoredVault(stored: unknown): Promise<any | null> {
  if (stored == null) return null
  if (!isVaultEnvelope(stored)) throw new Error('私密数据集不是密文信封（明文落盘回归）')
  if (!_dk) throw new Error('unlockVaultForTest 未调用')
  return decryptSnapshot(_dk, stored)
}
