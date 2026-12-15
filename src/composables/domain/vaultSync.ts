import { ref } from 'vue'
import { dbRpc } from '../../lib/dbApi.js'
import { getDataOwner, isSyncAllowedFor } from '../../lib/dataOwner.js'
import { withLock } from '../../lib/withLock.js'
import { safeGetItem, safeSetItem, safeJsonParse } from '../../lib/storageSafe.js'
import { getVaultKeyForPersist, isVaultKeyActive, vaultBases } from '../../lib/vaultKeyRing.js'
import { mergeVault, type VaultRow } from '../../lib/vaultMerge.js'
import { useAppStore } from '../../stores/app.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useAuthStore } from '../../stores/auth.js'
import { confirmVaultRecovery } from './useVault.js'

const KEY = 'lv_vault_sync'
type Config = { uid: string; kid: string; epoch: string; enabled: boolean }
export const vaultStatus = ref('')
export const vaultBusy = ref(false)
export const vaultConflict = ref<{ count: number; token: string } | null>(null)
export const vaultConfig = ref(readConfig())
function readConfig() { return safeJsonParse<Config | null>(safeGetItem(KEY), null) }
function saveConfig(value: Config | null) {
  if (!safeSetItem(KEY, JSON.stringify(value))) throw new Error('storage')
  vaultConfig.value = value
  vaultConflict.value = null
}

type Action = 'enable' | 'sync' | 'pause' | 'clear' | 'local' | 'cloud'
export async function runVaultSync(action: Action, recovery = '') {
  if (vaultBusy.value) return
  const uid = useAuthStore().user?.id
  const dk = getVaultKeyForPersist()
  const ui = useUIStore()
  const ds = useDataStore()
  if (!uid || !dk) return
  let config = readConfig()
  function guard() {
    if (!isVaultKeyActive() || dk !== getVaultKeyForPersist() || ui.curSpace !== 'vault' || ui.shareMode ||
        uid !== useAuthStore().user?.id || !isSyncAllowedFor(uid) || getDataOwner() !== uid ||
        JSON.stringify(readConfig()) !== JSON.stringify(config)) throw new Error('stopped')
  }
  async function rpc(name: string, args: Record<string, unknown>) {
    // 请求断开时写入可能已提交，只对只读分页重试，写入靠下一次拉取对账。
    async function request() {
      for (let attempt = 0; ; attempt++) {
        guard()
        try {
          const result = await dbRpc(name, args)
          if (!result.error || result.error.code || name !== 'vault_pull' || attempt >= 2) return result
        } catch {
          if (name !== 'vault_pull' || attempt >= 2) throw new Error('failed')
        }
        await new Promise(resolve => setTimeout(resolve, 300 * 2 ** attempt))
      }
    }
    const { data, error } = await request()
    guard()
    if (error || !data || data.error) {
      const reason = String(error?.message ?? data?.error ?? '')
      throw new Error(['quota','not_entitled','disabled','conflict'].find(k => reason.includes(k)) ?? 'failed')
    }
    return data
  }
  vaultBusy.value = true
  vaultStatus.value = 'busy'
  try {
    await withLock('linkvault-vault-sync', async () => {
      guard()
      if (action === 'enable') {
        await confirmVaultRecovery(uid, dk, recovery, guard)
        const { epoch } = await rpc('vault_enable', { p_kid: dk.kid })
        if (typeof epoch !== 'string') throw new Error('failed')
        config = { uid, kid: dk.kid, epoch, enabled: true }
        saveConfig(config)
      }
      if (!config || config.uid !== uid || config.kid !== dk.kid) throw new Error('stopped')
      const { epoch } = config
      if (action === 'pause' || action === 'clear') {
        if (action === 'clear') {
          await rpc('vault_clear', { p_epoch: epoch })
          saveConfig(null)
          vaultBases.delete(dk)
        } else saveConfig({ ...config, enabled: false })
        vaultStatus.value = action
        return
      }
      if (!config.enabled) throw new Error('stopped')
      const stored = vaultBases.get(dk)
      const base = stored?.epoch === epoch ? stored : { version: 0, rows: [] }
      const remote: VaultRow[] = []
      let version: number | undefined
      let writable = false
      for (;;) {
        const cursor = remote[remote.length - 1]?.id ?? null
        const page = await rpc('vault_pull', { p_epoch: epoch, p_cursor: cursor, p_since: base.version })
        if (!Array.isArray(page.items) || !Number.isSafeInteger(page.version) ||
            (version !== undefined && version !== page.version)) throw new Error('conflict')
        version = Number(page.version)
        writable = page.writable === true
        if (!page.items.length) break
        if (cursor && page.items[0].id <= cursor) throw new Error('invalid')
        remote.push(...page.items)
      }
      guard()
      const original = JSON.stringify(ds._dataSnapshot())
      const check = () => {
        guard()
        if (JSON.stringify(ds._dataSnapshot()) !== original) throw new Error('conflict')
      }
      const choice = (action === 'local' || action === 'cloud') && vaultConflict.value
        ? { token: vaultConflict.value.token, side: action } : undefined
      const plan = await mergeVault({ uid, dk, epoch, writable, delta: true }, JSON.parse(original), base, remote, version, choice)
      check()
      vaultConflict.value = plan.conflict
      if (plan.conflict) { vaultStatus.value = 'choose'; return }
      // 已确认的批次即使响应丢失，下次也会按内容相等收敛。
      for (let i = 0; i < plan.changes.length;) {
        const start = i
        let bytes = 0
        while (i < plan.changes.length && i - start < 128) {
          const size = plan.changes[i].payload.ct.length + 256
          if (i > start && bytes + size > 512 * 1024) break
          bytes += size
          i++
        }
        const result = await rpc('vault_put', { p_epoch: epoch, p_version: version, p_items: plan.changes.slice(start, i) })
        if (result.version !== version + 1) throw new Error('conflict')
        version++
      }
      check()
      const before = JSON.parse(original)
      const changed = Object.entries(plan.next).some(([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k]))
      if (changed) ds.importFromData(plan.next, true)
      if (changed || stored?.epoch !== epoch || stored.version !== version) {
        vaultBases.set(dk, { epoch, version, rows: plan.rows })
        if (!await useAppStore().save(true)) {
          vaultBases.delete(dk)
          throw new Error('storage')
        }
      }
      guard()
      vaultStatus.value = plan.deferred ? 'not_entitled' : 'done'
    })
  } catch (e) {
    const reason = e instanceof Error ? e.message : ''
    vaultStatus.value = ['recovery','mismatch','storage','quota','not_entitled','disabled','conflict','stopped'].includes(reason)
      ? reason : 'failed'
  } finally { vaultBusy.value = false }
}
