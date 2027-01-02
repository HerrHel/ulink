/**
 * deviceSessions.ts — 登录过本账号的设备：列表、退出、「同时清除本机书签」标记
 *
 * 设备列表与退出走平台身份接口 `/v1/user/authorized/devices`。官方文档没有写这组接口，
 * 2027-01-02 用临时账号在线上实测过，行为如下（可能变动，出错时一律按「暂时无法获取」处理，不影响登录与同步）：
 * - 退出某台设备后它不能再续期，但手里的访问令牌到期前（最长约 2 小时）仍可用；
 * - 退出一台不存在的设备同样返回成功 → 必须重新读列表核对；
 * - 平台的「全部下线」会连当前设备一起退掉 → 退出其他设备只能逐台来。
 *
 * 清除标记存在自己的库里（迁移 20270102000006）；被退出的设备由 deviceGuard.ts 发现并处理。
 */
import { ensureCbReady, getCbOAuthClient } from './cloudbase.js'
import { dbRpc } from './dbApi.js'

export interface DeviceSession {
  id: string
  userAgent: string
  /** 毫秒；平台没给或认不出为 0 */
  createdAt: number
  updatedAt: number
}

interface OAuthClient {
  request<T>(url: string, opts: Record<string, unknown>): Promise<T>
  getDeviceId(): Promise<string>
}

const DEVICES_URL = '/v1/user/authorized/devices'

async function client(): Promise<OAuthClient> {
  await ensureCbReady()
  const c = getCbOAuthClient() as Partial<OAuthClient> | null
  if (typeof c?.request !== 'function' || typeof c.getDeviceId !== 'function') throw new Error('identity client unavailable')
  return c as OAuthClient
}

function toMs(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n
  return (typeof v === 'string' && Date.parse(v)) || 0
}

/** 返回 null 表示回包形状认不出：不能当成「没有设备」，否则会误判自己被退出 */
export function parseDevices(raw: unknown): DeviceSession[] | null {
  const rows = Array.isArray(raw) ? raw
    : raw && typeof raw === 'object' ? Object.values(raw).find(Array.isArray) as unknown[] | undefined : undefined
  if (!rows) return null
  const out: DeviceSession[] = []
  for (const r of rows as Array<Record<string, unknown> | null>) {
    if (typeof r?.device_id !== 'string' || !r.device_id) continue
    const createdAt = toMs(r.created_at)
    out.push({
      id: r.device_id, userAgent: typeof r.user_agent === 'string' ? r.user_agent : '',
      createdAt, updatedAt: toMs(r.updated_at) || createdAt,
    })
  }
  return rows.length && !out.length ? null : out
}

/** 本机的设备编号（SDK 首次使用时生成，随 localStorage 保留） */
export async function getThisDeviceId(): Promise<string> {
  return (await client()).getDeviceId()
}

/** 读取失败抛错 */
export async function listDevices(): Promise<DeviceSession[]> {
  const list = parseDevices(await (await client()).request(DEVICES_URL, { method: 'GET', withCredentials: true }))
  if (!list) throw new Error('unexpected device list')
  return list
}

/** 该设备的清除标记已存在多少秒；没有标记返回 null，查询失败抛错 */
export async function getWipeAge(uid: string, deviceId: string): Promise<number | null> {
  const { data, error } = await dbRpc<number | null>('device_wipe_age', { p_uid: uid, p_device_id: deviceId })
  if (error) throw new Error(error.message)
  return typeof data === 'number' ? data : null
}

export async function cancelWipe(ids: string[]): Promise<void> {
  if (!ids.length) return
  const { error } = await dbRpc('cancel_my_device_wipe', { p_device_ids: ids })
  if (error) throw new Error(error.message)
}

export type SignOutDevicesResult =
  | { ok: true; devices: DeviceSession[] }
  /** wipe：清除标记没写成，一台都没退出；partial：仍有设备没退掉；unknown：退出请求已发，但没能核对结果 */
  | { ok: false; reason: 'wipe' | 'partial' | 'unknown'; devices?: DeviceSession[] }

/**
 * 退出指定设备。要清除时先写标记再退出：反过来的话，对方可能在两步之间发现自己被退出，就不会清除了。
 */
export async function signOutDevices(ids: string[], wipe: boolean): Promise<SignOutDevicesResult> {
  if (wipe) {
    for (let i = 0; i < ids.length; i += 100) {
      const part = ids.slice(0, i + 100)
      const { data, error } = await dbRpc<boolean>('request_my_device_wipe', { p_device_ids: ids.slice(i, i + 100) })
      if (error || data !== true) {
        await cancelWipe(part).catch(() => {})
        return { ok: false, reason: 'wipe' }
      }
    }
  }
  const queue = [...ids]
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      try {
        await (await client()).request(`${DEVICES_URL}/${encodeURIComponent(id)}`, { method: 'DELETE', withCredentials: true })
      } catch { /* 以重新读到的列表为准 */ }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  let devices: DeviceSession[]
  try {
    devices = await listDevices()
  } catch {
    return { ok: false, reason: 'unknown' }
  }
  const left = ids.filter((id) => devices.some((d) => d.id === id))
  if (!left.length) return { ok: true, devices }
  // 没退掉的设备不该在以后被清除
  if (wipe) await cancelWipe(left).catch(() => {})
  return { ok: false, reason: 'partial', devices }
}

const BROWSERS: Array<[RegExp, string]> = [
  [/MicroMessenger/i, 'WeChat'], [/\bQQ\//i, 'QQ'], [/Edg(?:e|A|iOS)?\//, 'Edge'], [/OPR\/|Opera/, 'Opera'],
  [/SamsungBrowser/, 'Samsung Internet'], [/Firefox\/|FxiOS/, 'Firefox'], [/Chrome\/|CriOS/, 'Chrome'], [/Safari\//, 'Safari'],
]
const SYSTEMS: Array<[RegExp, string]> = [
  [/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/HarmonyOS|OpenHarmony/i, 'HarmonyOS'], [/Android/, 'Android'],
  [/Windows/, 'Windows'], [/Mac OS X|Macintosh/, 'Mac'], [/CrOS/, 'ChromeOS'], [/Linux/, 'Linux'],
]

/** 「Edge · Windows」；认不出返回空串 */
export function describeUserAgent(ua: string): string {
  const pick = (list: Array<[RegExp, string]>) => list.find(([re]) => re.test(ua))?.[1]
  return [pick(BROWSERS), pick(SYSTEMS)].filter(Boolean).join(' · ')
}
