// @vitest-environment node
// 使用独立的 Vitest 配置运行。真实 WebCrypto、客户端同步流程和本地 PG，替换设备存储与传输层。
import { expect, it, vi } from 'vitest'
import type {} from '../../../cloudbase/tests/global-setup'
import { makeUser, replayAll, rpc, su } from '../../../cloudbase/tests/harness'
import { generateVdek } from '../../lib/vaultCrypto'
import { setVaultKey } from '../../lib/vaultKeyRing'
import { runVaultSync, vaultStatus } from '../../composables/domain/vaultSync'
import type { AppData } from '../../types'

const state = vi.hoisted(() => ({
  local: { bookmarks: [], categories: [], customAttributes: [], siblingGroups: [] } as AppData,
  config: '', transport: vi.fn(),
}))
vi.mock('../../lib/dbApi.js', () => ({ dbRpc: state.transport }))
vi.mock('../../lib/storageSafe.js', () => ({
  safeGetItem: () => state.config, safeSetItem: (_: string, s: string) => { state.config = s; return true },
  safeJsonParse: (s: string) => s ? JSON.parse(s) : null,
}))
vi.mock('../../lib/dataOwner.js', () => ({ getDataOwner: () => 'stress', isSyncAllowedFor: () => true }))
vi.mock('../../stores/auth.js', () => ({ useAuthStore: () => ({ user: { id: 'stress' } }) }))
vi.mock('../../stores/ui.js', () => ({ useUIStore: () => ({ curSpace: 'vault' }) }))
vi.mock('../../stores/data.js', () => ({ useDataStore: () => ({
  _dataSnapshot: () => state.local, importFromData: (data: AppData) => { state.local = data },
}) }))
vi.mock('../../stores/app.js', () => ({ useAppStore: () => ({ save: async () => true }) }))
vi.mock('../../composables/domain/useVault.js', () => ({ confirmVaultRecovery: async () => {} }))

it('5000 条接近 50 MiB，丢失提交响应、拉取中断、增量修改、删除与容量拒绝', async () => {
  const db = await replayAll()
  const { key, kid, raw } = await generateVdek()
  raw.fill(0)
  const a = { key, kid }, b = { key, kid }
  const uid = 'stress'
  const scale = Number(process.env.LV_NET_SCALE ?? 1)
  let calls = 0, bytes = 0, largest = 0, puts = 0, pulls = 0, dropped = 0
  try {
    await makeUser(db,uid)
    await su(db, `insert into user_security(user_id,vault_canary) values ($1,$2::jsonb)`,
      [uid, JSON.stringify({ v:2, kid, wrapped_pw:{}, wrapped_rk:{} })])
    await su(db, "insert into entitlements(user_id,plan_id,status,expires_at) values ('stress','plus_monthly','active',now()+interval '1 day')")
    state.transport.mockImplementation(async (name, args) => {
      const request = JSON.stringify(args)
      if (request.includes('private-marker')) throw new Error('plaintext')
      calls++
      let data
      if (name === 'vault_enable') data = await rpc(db,'authenticated',uid,'vault_enable($1)',[kid])
      else if (name === 'vault_put') {
        data = await rpc(db,'authenticated',uid,'vault_put($1,$2,$3)',[args.p_epoch,args.p_version,JSON.stringify(args.p_items)])
        puts++
      } else {
        data = await rpc(db,'authenticated',uid,'vault_pull($1,$2,$3)',[args.p_epoch,args.p_cursor,args.p_since])
        pulls++
      }
      const size = request.length + JSON.stringify(data).length
      bytes += size
      largest = Math.max(largest, size)
      // RTT 180–260 ms，带宽 6 Mbit/s。固定故障序列便于回归。
      if (scale) await new Promise(resolve => setTimeout(resolve, scale * (180 + calls % 5 * 20 + size / 750)))
      if ((name === 'vault_put' && puts === 8) || (name === 'vault_pull' && [4,5,64,123].includes(pulls))) {
        dropped++
        throw new Error('disconnected')
      }
      return { data, error: null }
    })
    const source = Array.from({length:5000}, (_,i) => {
      const item = { id: String(i), title: 'private-marker', notes: '', url: 'https://example.org/'+i, username:'',
        password:'', icon:'', categoryId:'uncategorized', parentId:null, order:i, useCount:0, attributes:{},
        isExpanded:false, createdAt:1, updatedAt:1 }
      item.notes = 'a'.repeat((i<4487 ? 41 : 40)*256 - JSON.stringify({table:'bookmarks',data:item}).length - 8)
      return item
    })
    const report = (stage: string) => process.stdout.write(JSON.stringify({ stage, calls, bytes, largest, dropped, puts, pulls }) + '\n')
    state.local.bookmarks = source
    setVaultKey(a)
    await runVaultSync('enable')
    expect(vaultStatus.value).toBe('failed')
    expect(puts).toBe(8)
    await runVaultSync('sync')
    report('resumed')
    expect(vaultStatus.value).toBe('done')
    expect(await su(db,'select count(*)::int as n,sum(size)::int as bytes from vault_items')).toEqual([{n:5000,bytes:52428672}])
    const first = state.local
    state.local = { ...first, bookmarks: [] }
    setVaultKey(b)
    await runVaultSync('sync')
    report('replicated')
    expect(vaultStatus.value).toBe('done')
    expect(dropped).toBe(5)
    expect(largest).toBeLessThan(524288)
    expect(state.local.bookmarks).toHaveLength(5000)
    for (const item of state.local.bookmarks) expect(item).toEqual(source[Number(item.id)])
    const second = state.local
    const prev = bytes
    setVaultKey(a)
    state.local = first
    source[1].title = 'private-marker-B'
    await runVaultSync('sync')
    expect(vaultStatus.value).toBe('done')
    setVaultKey(b)
    state.local = second
    await runVaultSync('sync')
    expect(state.local.bookmarks.find(x => x.id === '1')?.title).toBe('private-marker-B')
    expect(bytes-prev).toBeLessThan(32000)
    report('delta')
    state.local.bookmarks[0].notes += 'x'.repeat(256)
    await runVaultSync('sync')
    expect(vaultStatus.value).toBe('failed')
    state.local.bookmarks.shift()
    await runVaultSync('sync')
    expect(vaultStatus.value).toBe('done')
    state.local = first
    setVaultKey(a)
    await runVaultSync('sync')
    expect(state.local.bookmarks).toHaveLength(4999)
    report('deleted')
  } finally {
    setVaultKey(null)
    await db.close()
  }
},600000)
