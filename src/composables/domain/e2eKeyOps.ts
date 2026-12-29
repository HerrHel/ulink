/**
 * e2eKeyOps.ts — 主密码的设置、恢复密钥重置、修改与跟随、旧密码找回
 * 由 useE2E 按需加载；与安全弹窗打在同一个分包里，弹窗打开时它已经在了，断网也能用。
 */
import { watch } from 'vue'
import { useE2EStore } from '../../stores/e2e.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { generateCanary, verifyCanary, encrypt, decryptForDisplay, isThreePartCipher, isCurrentCipher, getOldKeys, safeDecodePassword, PBKDF2_ITERATIONS } from '../../crypto.js'
import { deriveMasterKey, openMasterKey, loadKeychain, addOldKeys, chainOpens, toLost, mergeLost, type MasterCanary } from '../../lib/masterKey.js'
import { readLocalCanary, writeLocalCanary, removeLocalCanary, getCloudCanary, saveCloudCanary, sameCanary, mergeCanary, stageCanary, flushPendingCanary, setRecoveryCarry } from './masterCanary.js'
import { useSyncStore } from '../../stores/sync.js'
import { enqueueDirtyAsOps, pushFromQueue } from './syncPush.js'
import { pullChanges } from './syncPull.js'
import { subscribeRealtime, unsubscribeRealtime } from './useSyncRealtime.js'
import { _getUserId } from './useSyncHistory.js'
import { withLock } from '../../lib/withLock.js'
import { flushSaveAppData } from '../../stores/app.js'
import { sealCloudHistory, sealLocalHistory } from './historySeal.js'
import { notifyLocked } from '../../lib/crossInstance.js'
import { safeGetItem, safeSetItem, safeRemoveItem } from '../../lib/storageSafe.js'
import { openRecoveryKey, newRecovery, bindRecovery, rebindRecovery, openWithRecovery, carryRecovery } from '../../lib/masterRecovery.js'

interface Resealed { id: string; before: unknown; after: unknown; updatedAt: number | undefined }

/** 账号要用新钥匙重传、还没做完：设置时正开着私密空间，或中途关了页面，回到主页 / 下次解锁时接着做 */
const K_RESEND = 'lv_e2e_resend_names'
let _stopHome: (() => void) | null = null

setRecoveryCarry(async (cloud, local) => {
  const key = useE2EStore().cryptoKey as CryptoKey | null
  return key && await verifyCanary(local.canary, key) ? carryRecovery(cloud, key) : null
})

interface KeyOpsContext {
  getKey: () => CryptoKey | null
  setKey: (key: CryptoKey) => void
  activate: (key: CryptoKey) => void
  /** 留住切换前的钥匙，下次解锁时并入钥匙串 */
  carry: (key: CryptoKey | null) => void
  countLost: () => Promise<void>
  releasePending: () => void
  forgetBiometric: () => Promise<void>
  decryptStoreItems: () => Promise<void>
}

export function createKeyOps(ctx: KeyOpsContext) {
  const { getKey, setKey, activate, carry, countLost, releasePending, forgetBiometric, decryptStoreItems } = ctx
  const e2eStore = useE2EStore()

  /**
   * 把主页里还是明文 / base64，或仍用旧钥匙锁着的密码换成当前钥匙加密。逐条核对后原地替换，期间被
   * 编辑过的以新值为准；每条独立可读，中途关页不丢。私密空间打开时不做：那里的内容另有一层加密，
   * 旧钥匙在钥匙串里照样能打开。调用方负责落盘与推云。
   */
  async function sealPasswords(key: CryptoKey): Promise<Resealed[]> {
    const ds = useDataStore()
    const ui = useUIStore()
    const done: Resealed[] = []
    if (ui.curSpace !== 'main') return done
    const chained = getOldKeys(key).length > 0
    const cipherOf = (p: unknown): string => {
      if (typeof p === 'string') return isThreePartCipher(p) ? p : ''
      const e = p as { encrypted?: boolean; salt?: string; iv?: string; data?: string } | null
      return e?.encrypted && e.salt && e.iv && e.data ? `${e.salt}.${e.iv}.${e.data}` : ''
    }
    const targets = ds.bookmarks.filter(b => b.password && (cipherOf(b.password) ? chained : typeof b.password === 'string'))
    for (let i = 0; i < targets.length && ui.curSpace === 'main'; i += 200) {
      await Promise.all(targets.slice(i, i + 200).map(async ({ id, password: before }) => {
        const c = cipherOf(before)
        if (c && await isCurrentCipher(c, key)) return
        const plain = c ? await decryptForDisplay(c, key) : safeDecodePassword(before as string)
        if (!plain) return // 哪把钥匙都打不开：原样保留
        const [salt, iv, data] = (await encrypt(plain, key)).split('.')
        const cur = ds.bookmarkMap[id] as unknown as Record<string, unknown> | undefined
        if (!cur || cur.password !== before) return
        const after = { encrypted: true, salt, iv, data }
        const updatedAt = cur.updatedAt as number | undefined
        ds._trackChange(id, 'password', before)
        cur.password = after
        cur.updatedAt = Math.max(Number(updatedAt || 0), Date.now())
        ds._markDirty(id)
        done.push({ id, before, after: cur.password, updatedAt })
      }))
    }
    return done
  }

  /**
   * 账号在本机是明文、上云时才加密：换了钥匙就得重传一遍。只推这一个字段，不碰他端改的其他内容。
   * 返回 true 表示已标记，落盘后调用方用 namesDone 销掉「还没做完」。
   */
  function touchUsernames(): boolean {
    const ds = useDataStore()
    const ui = useUIStore()
    safeSetItem(K_RESEND, '1')
    if (ui.curSpace !== 'main') {
      // 主页的数据此刻不在内存里，回去再做；那时若已锁定，留给下次解锁
      _stopHome?.()
      const stop = _stopHome = watch(() => ui.curSpace, (space) => {
        if (space !== 'main') return
        stop()
        const key = getKey()
        if (key) void refreshAfterUnlock(key, true)
      })
      return false
    }
    for (const b of ds.bookmarks) {
      if (!b.username || isThreePartCipher(b.username)) continue
      ds._trackChange(b.id, 'username', b.username)
      b.updatedAt = Math.max(Number(b.updatedAt || 0), Date.now())
      ds._markDirty(b.id)
    }
    return true
  }
  const namesDone = () => safeRemoveItem(K_RESEND)

  /** 开启加密前的历史版本补上加密；失败不影响使用，下次解锁再来 */
  async function sealHistory(key: CryptoKey): Promise<void> {
    const uid = _getUserId()
    const current = () => getKey() === key && _getUserId() === uid
    try {
      await sealLocalHistory(key, current)
      if (uid) await sealCloudHistory(key, current)
    } catch (e) {
      console.warn('[e2e] 历史版本补加密未完成，下次解锁再试:', e)
    }
  }

  /** 解锁后：拉取 → 把还用旧钥匙锁着的密码换成当前钥匙 → 推送 */
  async function refreshAfterUnlock(key: CryptoKey, usernames = false): Promise<void> {
    try {
      await withLock('linkvault-sync', async () => {
        const online = !!_getUserId()
        const names = usernames || !!safeGetItem(K_RESEND)
        // 拉取失败也要先把账号标记好；推送前还会再核对一次云端，不会盖掉他端的修改
        if (online && !(await pullChanges()) && !names) return
        const done = await sealPasswords(key)
        const touched = names && touchUsernames()
        if ((done.length || touched) && await flushSaveAppData() && touched) namesDone()
        if (!online) return
        if (done.length || touched) await enqueueDirtyAsOps()
        await flushPendingCanary()
        await pushFromQueue()
      })
    } catch (e) {
      console.warn('[e2e] 解锁后同步未完成，待下次同步重试:', e)
    }
    await sealHistory(key)
  }

  /** 设置主密码（首次）。云端已有或查不到时不设置：覆盖后其他设备的密码就再也打不开了 */
  async function setupMasterPassword(password: string, recoveryKey: string | undefined, cancelled: () => boolean): Promise<boolean | 'cancelled' | 'exists'> {
    const checked = await getCloudCanary('setupMasterPassword')
    if (cancelled()) return 'cancelled'
    if (!checked.ok) return false
    if (checked.canary) { e2eStore.setEnabled(true); return 'exists' }

    const salt = crypto.getRandomValues(new Uint8Array(32))
    const it = PBKDF2_ITERATIONS
    const key = await deriveMasterKey(password, salt, it)
    const next: MasterCanary = { canary: await generateCanary(key), salt: Array.from(salt), it }
    if (recoveryKey) {
      if (cancelled()) return 'cancelled'
      Object.assign(next, await newRecovery(recoveryKey, key))
    }
    if (cancelled()) return 'cancelled'

    const saved = await saveCloudCanary(next)
    if (cancelled() || !saved || !writeLocalCanary(next)) {
      if (saved) await saveCloudCanary(null)
      return cancelled() ? 'cancelled' : false
    }

    activate(key)
    e2eStore.setCloudCanaryStale(false)
    await countLost()
    // 存量明文密码 / 账号换成密文：先落盘再推云，中途关页时本地已是密文态
    try {
      await sealPasswords(key)
      const touched = touchUsernames()
      if (await flushSaveAppData() && touched) namesDone()
      await _pushResealed()
    } catch (e) {
      console.warn('[e2e] setup 后存量数据加密推云未完成，待下次同步重试:', e)
      const syncStore = useSyncStore()
      syncStore.setSyncStatus('error')
      syncStore.setSyncError('E2E 启用后存量数据重加密待重试')
    }
    void sealHistory(key)
    return true
  }

  /**
   * 用恢复密钥重设主密码。绑定过（设置时自动绑定，老用户在设置里补绑）就能取回原钥匙，密码照常可读；
   * 没绑定的，原校验数据留在 lost 里，想起旧主密码还能找回。
   */
  async function resetWithRecoveryKey(recoveryKey: string, newPassword: string): Promise<boolean> {
    if (newPassword.length < 8) return false
    const local = readLocalCanary()
    const checked = await getCloudCanary('resetWithRecoveryKey')
    if (!checked.ok) return false
    const cloud = checked.canary
    const list = cloud && local
      ? (sameCanary(local, cloud) ? [mergeCanary(local, cloud)] : local.unsynced?.base === cloud.canary ? [local, cloud] : [cloud, local])
      : [cloud ?? local]
    let cur: MasterCanary | null = null
    let rk: CryptoKey | null = null
    for (const c of list) {
      rk = c && await openRecoveryKey(recoveryKey, c)
      if (rk) { cur = c; break }
    }
    if (!cur || !rk) return false

    const mem = getKey()
    const old = await openWithRecovery(cur, rk) ?? (mem && await verifyCanary(cur.canary, mem) ? mem : null)
    const salt = crypto.getRandomValues(new Uint8Array(32))
    const it = PBKDF2_ITERATIONS
    const key = await deriveMasterKey(newPassword, salt, it)
    const keys = old ? await addOldKeys(key, old) : []
    const lost = mergeLost(cur.lost)
    for (const c of list) if (c && !(await chainOpens(key, c.canary))) lost.push(...mergeLost([toLost(c)]).filter(l => !lost.some(x => x.canary === l.canary)))
    const next: MasterCanary = {
      canary: await generateCanary(key), salt: Array.from(salt), it,
      ...(keys.length ? { keys } : {}), ...(lost.length ? { lost } : {}),
      prev_canary: cur.canary, prev_salt: cur.salt, prev_it: cur.it,
      recovery_canary: cur.recovery_canary, recovery_salt: cur.recovery_salt, recovery_it: cur.recovery_it,
      ...await bindRecovery(rk, key),
    }
    // 先写云端：失败时本机什么都没动，原主密码照常可用
    if (!(await saveCloudCanary(next))) return false
    if (!writeLocalCanary(next)) {
      if (cloud) await saveCloudCanary(cloud)
      return false
    }

    activate(key)
    notifyLocked('e2e')
    e2eStore.setCloudCanaryStale(false)
    await forgetBiometric()
    await countLost()
    releasePending()
    try { await decryptStoreItems() } catch (e) { console.warn('[e2e] decryptStoreItems after reset failed:', e) }
    void refreshAfterUnlock(key, true)
    return true
  }

  /** 老用户补绑恢复密钥：之后忘记主密码也能找回已存的密码 */
  async function bindRecoveryKey(recoveryKey: string): Promise<boolean> {
    const c = readLocalCanary()
    const key = getKey()
    if (!c || !key || !(await verifyCanary(c.canary, key))) return false
    const rk = await openRecoveryKey(recoveryKey, c)
    if (!rk) return false
    const bound = await bindRecovery(rk, key)
    if (!bound.rk_priv || !stageCanary({ ...c, ...bound }, c)) return false
    void flushPendingCanary()
    return true
  }

  /** 想起了旧主密码：把对应的旧钥匙并进来，用它加密的内容重新可读 */
  async function recoverLostKey(password: string): Promise<boolean> {
    const c = readLocalCanary()
    const key = getKey()
    if (!c || !key) return false
    for (const l of c.lost ?? []) {
      const old = await openMasterKey(password, l)
      if (!old) continue
      if (!stageCanary({ ...c, keys: await addOldKeys(key, old) }, c)) return false
      await countLost()
      await decryptStoreItems()
      void flushPendingCanary()
      void refreshAfterUnlock(key)
      return true
    }
    return false
  }

  /**
   * 修改主密码。旧钥匙并入新钥匙的钥匙串，因此先记下新校验数据、再逐条换密文，任何一步中断都打得开；
   * 私密空间与历史版本里的旧密文也一样。返回 false 时一切保持原样。
   */
  async function changeMasterPassword(oldPw: string, newPw: string): Promise<boolean> {
    if (newPw.length < 8) return false
    const c = readLocalCanary() ?? (await getCloudCanary('changeMasterPassword')).canary
    if (!c) return false
    const mem = e2eStore.isUnlocked ? getKey() : null
    const oldKey = mem ? (await verifyCanary(c.canary, mem) ? mem : null) : oldPw ? await openMasterKey(oldPw, c) : null
    if (!oldKey) return false
    // 其他设备已经改过：先跟上再改，否则会盖掉那边的
    const { canary: cloud } = await getCloudCanary('changeMasterPassword')
    if (cloud && !sameCanary(cloud, c) && cloud.canary !== c.unsynced?.base) return false

    const salt = crypto.getRandomValues(new Uint8Array(32))
    const it = PBKDF2_ITERATIONS
    const newKey = await deriveMasterKey(newPw, salt, it)
    // 其他设备可能刚绑定了恢复密钥、找回了旧钥匙，本机还不知道
    const all = cloud && sameCanary(cloud, c) ? mergeCanary(c, cloud) : c
    await loadKeychain(oldKey, all.keys)
    const keys = await addOldKeys(newKey, oldKey)
    if (!keys.length) return false
    const { rk_pub: _p, rk_priv: _r, rk_key: _k, ...rest } = all
    const next: MasterCanary = {
      ...rest,
      canary: await generateCanary(newKey), salt: Array.from(salt), it, keys,
      // 供其他设备认出「这是改了主密码」，走跟随而不是冲突
      prev_canary: c.canary, prev_salt: c.salt, prev_it: c.it,
      ...await rebindRecovery(all, oldKey, newKey),
    }
    return _switchKey(oldKey, newKey, next, c, true)
  }

  /**
   * 跟随其他设备的主密码修改。先用云端校验数据核对新主密码；旧主密码只在云端钥匙串里
   * 没有本机这把时才需要（那台设备是旧版本，或两边原本就不是同一个主密码）。
   */
  async function followMasterPasswordChange(oldPw: string, newPw: string): Promise<boolean | 'wrong-new'> {
    const { canary: cloud } = await getCloudCanary('followMasterPasswordChange')
    const local = readLocalCanary()
    if (!cloud?.prev_canary || !local) return false
    const newKey = await openMasterKey(newPw, cloud)
    if (!newKey) return 'wrong-new'
    const mem = e2eStore.isUnlocked ? getKey() : null
    let oldKey = mem && await verifyCanary(local.canary, mem) ? mem : oldPw ? await openMasterKey(oldPw, local) : null
    const known = await chainOpens(newKey, local.canary)
    if (!oldKey && !known) return false
    const keys = await addOldKeys(newKey, ...(oldKey ? [oldKey] : []))
    const lost = mergeLost(cloud.lost, local.lost)
    const next: MasterCanary = { ...cloud, ...(keys.length ? { keys } : {}), ...(lost.length ? { lost } : {}) }
    oldKey ??= newKey
    return _switchKey(oldKey, newKey, next, cloud, false)
  }

  /** 换钥匙。mine：本机发起的修改，账号要重新加密上云；跟随时云端已是新的，只补推还没换的 */
  async function _switchKey(oldKey: CryptoKey, newKey: CryptoKey, next: MasterCanary, prev: MasterCanary, mine: boolean): Promise<boolean> {
    const wasUnlocked = e2eStore.isUnlocked
    // 全程持有同步锁：换钥匙期间不能有拉取、推送穿插进来
    const ok = await withLock('linkvault-sync', async (): Promise<boolean> => {
      const before = readLocalCanary()
      if (!stageCanary(next, prev)) return false
      activate(newKey)
      // 其他标签页手里还是旧钥匙，读不了新密文：让它们锁上，重新输入主密码
      notifyLocked('e2e')
      if (_getUserId()) {
        try { await pullChanges() } catch { /* 离线照样能改，合并留到下次同步 */ }
      }
      await decryptStoreItems()
      const done = await sealPasswords(newKey)
      const touched = mine && touchUsernames()
      if (!(await flushSaveAppData())) {
        const ds = useDataStore()
        for (const d of done) {
          const b = ds.bookmarkMap[d.id] as unknown as Record<string, unknown> | undefined
          if (b && b.password === d.after) { b.password = d.before; b.updatedAt = d.updatedAt }
        }
        if (before) writeLocalCanary(before)
        else removeLocalCanary()
        e2eStore.setUnlocked(wasUnlocked)
        if (wasUnlocked) setKey(oldKey)
        else e2eStore.setKey(null)
        return false
      }
      if (touched) namesDone()
      const synced = await flushPendingCanary()
      e2eStore.setCloudCanaryStale(!synced)
      try {
        await _pushResealed(true)
      } catch (e) {
        console.warn('[e2e] 换主密码后推云异常，待下次同步重试:', e)
        const syncStore = useSyncStore()
        syncStore.setSyncStatus('error')
        syncStore.setSyncError('E2E 改主密码后存量数据重加密待重试')
      }
      return true
    })
    if (!ok) return false
    await countLost()
    await forgetBiometric()
    releasePending()
    return true
  }

  /** 把换过密文的条目推上云。lockHeld：调用方已持有 linkvault-sync（不可重入） */
  async function _pushResealed(lockHeld = false): Promise<boolean> {
    if (!_getUserId()) return true
    const syncStore = useSyncStore()
    const wasAutoSync = syncStore.autoSync
    syncStore.setAutoSync(false)
    syncStore.setReencrypting(true)
    unsubscribeRealtime()
    try {
      await enqueueDirtyAsOps()
      return !!(lockHeld ? await pushFromQueue() : await withLock('linkvault-sync', () => pushFromQueue()))
    } finally {
      syncStore.setReencrypting(false)
      syncStore.setAutoSync(wasAutoSync)
      // 不论自动同步开没开都恢复订阅；不传回调，沿用 useCloudSync 注册的定时同步
      subscribeRealtime()
    }
  }

  /**
   * 切到云端主密码（与其他设备统一）：换成云端校验数据并回到锁定态，由 UI 引导输入那边的主密码。
   * 本机原来的校验数据留在 lost 里；此刻若已解锁，钥匙留到下次解锁时直接并入。
   */
  async function adoptCloudCanary(): Promise<boolean> {
    const checked = await getCloudCanary('adoptCloudCanary')
    if (!checked.ok || !checked.canary) return false
    const cloud = checked.canary
    const local = readLocalCanary()
    const next = local && !sameCanary(local, cloud)
      ? { ...cloud, lost: mergeLost(cloud.lost, local.lost, [toLost(local)]) }
      : cloud
    if (!(next === cloud ? writeLocalCanary(next) : stageCanary(next, cloud))) return false
    if (next !== cloud && e2eStore.isUnlocked) carry(getKey())
    notifyLocked('e2e')
    e2eStore.setEnabled(true)
    e2eStore.setUnlocked(false)
    e2eStore.setKey(null)
    e2eStore.setCloudCanaryStale(false)
    await forgetBiometric()
    await flushPendingCanary()
    return true
  }

  return { adoptCloudCanary, setupMasterPassword, resetWithRecoveryKey, bindRecoveryKey, recoverLostKey, changeMasterPassword, followMasterPasswordChange, refreshAfterUnlock }
}
