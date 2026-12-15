/**
 * vaultKeyRing.ts — 私密空间数据密钥（VDEK）的进程内持有点
 *
 * 为什么不直接读 vaultStore：persist.ts 处在 Store 之下，反向 import Pinia store 会成环，
 * 也让持久化层的单测必须起 Pinia。这里只是一个模块级槽位，由 vaultStore.setKey / lock 维护。
 *
 * 「退役」窗口：锁定（超时 / 后台 60 秒 / 手动）发生时，App.vue 的 watch 随即 switchSpace('main')，
 * 而 switchSpace 第一步要把私密空间当前内存数据落盘——此刻若密钥已清空，未保存的编辑会丢，
 * 且切换会因落盘失败而中止，用户卡在「已锁定却仍显示私密数据」的状态。
 * 所以锁定时密钥先转入退役槽：只允许持久化层用它完成最后一次落盘，switchSpace 离开私密空间后
 * 立即清除；兜底 RETIRE_MS 后自动清除。退役期间 isVaultKeyActive() 为 false（对外已是锁定态）。
 */
import type { VaultDataKey } from './vaultCrypto.js'
import type { VaultBase } from './vaultMerge.js'

// 基线与私密快照一起加密提交，随账号换仓。每次解锁使用新的密钥对象，
// 不从其他标签页读取晚于本页内存快照的基线，否则可能误判本页缺项为删除。
export const vaultBases = new WeakMap<VaultDataKey, VaultBase & { epoch: string }>()

const RETIRE_MS = 10_000

let _active: VaultDataKey | null = null
let _retiring: VaultDataKey | null = null
let _retireTimer: ReturnType<typeof setTimeout> | null = null

function _clearRetireTimer(): void {
  if (_retireTimer) { clearTimeout(_retireTimer); _retireTimer = null }
}

export function setVaultKey(dk: VaultDataKey | null): void {
  _clearRetireTimer()
  _retiring = null
  _active = dk
}

/** 锁定：当前密钥转入退役槽，RETIRE_MS 后自动清除 */
export function retireVaultKey(): void {
  if (!_active) return
  _retiring = _active
  _active = null
  _clearRetireTimer()
  _retireTimer = setTimeout(() => { _retiring = null; _retireTimer = null }, RETIRE_MS)
}

/** 离开私密空间后调用：立刻丢弃退役密钥 */
export function dropRetiredVaultKey(): void {
  _clearRetireTimer()
  _retiring = null
}

/** 持久化层取密钥：当前密钥优先，其次退役中的密钥（仅用于最后一次落盘） */
export function getVaultKeyForPersist(): VaultDataKey | null {
  return _active ?? _retiring
}

/** 是否处于真正的解锁态（退役窗口不算） */
export function isVaultKeyActive(): boolean {
  return _active !== null
}

/** 测试专用 */
export function __resetVaultKeyRingForTest(): void {
  _clearRetireTimer()
  _active = null
  _retiring = null
}
