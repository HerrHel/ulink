/**
 * 取其他设备改过的昵称 / 头像。由 auth.refreshProfile() 用到才加载，不占首屏。
 * 依赖由调用方传入：这里直接引用登录驱动 / 数据归属模块，会让打包器给首屏多拆一个分包。
 */
import type { Ref } from 'vue'
import type { AuthSession, AuthUser } from '../lib/authDriver.js'
import { safeGetItem, safeRemoveItem, safeSetItem } from '../lib/storageSafe.js'

export interface ProfileField {
  /** 界面显示的值 */
  readonly cur: Ref<string>
  /** 落盘键；加 云端后缀的键记上次见到的云端值 */
  readonly key: string
  readonly read: (u: AuthUser | null) => string
}

/**
 * 只有云端值与上次见到的不同才采用：头像可能被平台拒收、保存也可能失败，
 * 这时云端仍是旧值，不能拿它盖掉本机的。
 */
export async function pullProfile(o: {
  uid: string
  fetchUser: () => Promise<AuthUser | null | undefined>
  /** 本机数据是否属于该账号 */
  ownsLocal: () => boolean
  user: Ref<AuthUser | null>
  session: Ref<AuthSession | null>
  fields: readonly ProfileField[]
  cloudSuffix: string
  /** 期间没有退出 / 换号，本机也没有保存过资料 */
  current: () => boolean
}): Promise<void> {
  const u = await o.fetchUser()
  if (u?.id !== o.uid || !o.current()) return
  const persist = o.ownsLocal()
  for (const { cur, key, read } of o.fields) {
    const cloud = read(u)
    // 本机现场还是别的账号的：只改显示，不落盘
    if (!persist) { cur.value = cloud; continue }
    const seen = safeGetItem(key + o.cloudSuffix)
    // 没有记录（旧版本留下的资料）：云端有值才以云端为准
    const changed = seen === null ? !!cloud : cloud !== seen
    if (changed) {
      if (cloud) safeSetItem(key, cloud)
      else safeRemoveItem(key)
    }
    safeSetItem(key + o.cloudSuffix, cloud)
    // 未变也重读一次：可能是同一浏览器的其他标签页改的
    cur.value = changed ? cloud : safeGetItem(key) || ''
  }
  if (o.fields.some(({ read }) => read(u) !== read(o.user.value))) {
    o.user.value = u
    if (o.session.value) o.session.value.user = u
  }
}
