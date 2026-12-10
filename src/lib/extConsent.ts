/**
 * extConsent.ts — 扩展「保存网站密码」的单独同意记录（云端）
 *
 * 对应迁移 cloudbase/migrations/20261210000001_ext_consents.sql：只追加，每次同意 / 撤回记一笔，
 * 附当时的隐私政策版本与扩展版本，需要时能出示完整的同意历史。
 */
import { dbRpc } from './dbApi.js'

/**
 * 同意时依据的隐私政策版本（= 隐私政策「更新日期」）。
 * 隐私政策里浏览器扩展 / 网站密码相关的条款有实质变化时同步改这里，旧版同意不会自动沿用到新版本。
 */
export const SITE_CREDENTIALS_POLICY_VERSION = '2026-12-10'

/** 记录一次同意或撤回；成功返回 true（网络 / 服务端失败返回 false，调用方据此回滚或提示） */
export async function recordSiteCredentialsConsent(granted: boolean, extVersion: string): Promise<boolean> {
  try {
    const { data, error } = await dbRpc<{ ok: boolean }>('record_my_ext_consent', {
      p_kind: 'site_credentials',
      p_granted: granted,
      p_policy_version: SITE_CREDENTIALS_POLICY_VERSION,
      p_ext_version: extVersion || '',
    })
    return !error && !!(data as { ok?: boolean } | null)?.ok
  } catch {
    return false
  }
}
