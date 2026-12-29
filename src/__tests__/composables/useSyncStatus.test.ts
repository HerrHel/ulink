/**
 * useSyncStatus — useSyncState 离线语义单测
 *
 * 锁定收敛点：
 * 1. 删除旧版 useSyncDotClass 死导出（导出面仅留 useSyncState）。
 * 2. useSyncState offline 分支取消 pending>0 前置门槛：断网但无积压
 *    也应报 offline（而非落到 ok 报绿点）—— #4-B 盲区。
 *
 * mock useCloudSync 返回可控 ref 对象；navigator.onLine 用 defineProperty 在 case 间 reset。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { ref } from 'vue'
import { setActivePinia, createPinia } from 'pinia'

// ── 可控 mock 状态 ──
let _onLine = true
let _syncStatus = 'idle'
let _syncErrorKind: 'network' | 'quota' | 'auth' | 'server' | null = null
let _realtimeStatus: 'disconnected' | 'connecting' | 'connected' | 'error' = 'disconnected'
let _pendingCount = 0
let _pendingLockedCount = 0
let _unqueuedCount = 0
let _conflicts: unknown[] = []
let _syncLabel = '已同步'

vi.mock('../../composables/domain/useCloudSync.js', () => ({
  useCloudSync: () => ({
    syncStatus: ref(_syncStatus),
    syncErrorKind: ref(_syncErrorKind),
    realtimeStatus: ref(_realtimeStatus),
    pendingCount: ref(_pendingCount),
    pendingLockedCount: ref(_pendingLockedCount),
    unqueuedCount: ref(_unqueuedCount),
    conflicts: ref(_conflicts),
    syncLabel: ref(_syncLabel),
  }),
}))

import * as mod from '../../composables/ui/useSyncStatus.js'
import { useSyncState } from '../../composables/ui/useSyncStatus.js'

const _origOnLine = navigator.onLine
function setOnLine(v: boolean) {
  Object.defineProperty(navigator, 'onLine', { value: v, configurable: true, writable: true })
}

function state() {
  return (useSyncState() as any).value
}

function setCtx(opts: {
  onLine?: boolean
  syncStatus?: string
  syncErrorKind?: 'network' | 'quota' | 'auth' | 'server' | null
  realtime?: 'disconnected' | 'connecting' | 'connected' | 'error'
  pending?: number
  pendingLocked?: number
  unqueued?: number
  conflicts?: unknown[]
}) {
  _onLine = opts.onLine ?? true
  _syncStatus = opts.syncStatus ?? 'idle'
  _syncErrorKind = opts.syncErrorKind ?? null
  _realtimeStatus = opts.realtime ?? 'connected'
  _pendingCount = opts.pending ?? 0
  _pendingLockedCount = opts.pendingLocked ?? 0
  _unqueuedCount = opts.unqueued ?? 0
  _conflicts = opts.conflicts ?? []
  setOnLine(_onLine)
}

describe('useSyncState 离线语义', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setCtx({})
  })
  afterEach(() => {
    setOnLine(_origOnLine === undefined ? true : _origOnLine)
  })

  it('断网 + 有积压 → offline·带 count·badge', () => {
    setCtx({ onLine: false, realtime: 'connected', pending: 3 })
    const s = state()
    expect(s.level).toBe('offline')
    expect(s.label).toBe('离线 · 3 项待同步')
    expect(s.count).toBe(3)
    expect(s.showBadge).toBe(true)
    expect(s.dotClass).toBe('dot-offline')
  })

  it('断网 + 无积压 → offline（非 ok），label="离线"，无 badge（#4-B 核心）', () => {
    setCtx({ onLine: false, realtime: 'connected', pending: 0 })
    const s = state()
    expect(s.level).toBe('offline')
    expect(s.label).toBe('离线')
    expect(s.count).toBe(0)
    expect(s.showBadge).toBe(false)
    expect(s.dotClass).toBe('dot-offline')
  })

  it('联网 + realtime error → offline', () => {
    setCtx({ onLine: true, realtime: 'error', pending: 0 })
    expect(state().level).toBe('offline')
  })

  it('联网 + realtime disconnected + pending → offline·带 count', () => {
    setCtx({ onLine: true, realtime: 'disconnected', pending: 5 })
    const s = state()
    expect(s.level).toBe('offline')
    expect(s.count).toBe(5)
    expect(s.label).toBe('离线 · 5 项待同步')
  })

  it('联网 + realtime disconnected + pending=0 → ok（防止 offline 过宽，回归护栏）', () => {
    setCtx({ onLine: true, realtime: 'disconnected', pending: 0 })
    expect(state().level).toBe('ok')
  })

  it('联网恢复后离开 offline（无粘滞）', () => {
    setCtx({ onLine: false, realtime: 'connected', pending: 0 })
    expect(state().level).toBe('offline')
    setCtx({ onLine: true, realtime: 'connected', pending: 0 })
    expect(state().level).toBe('ok')
  })

  it('syncStatus=error 优先于 offline', () => {
    setCtx({ onLine: false, syncStatus: 'error', realtime: 'error', pending: 0 })
    expect(state().level).toBe('error')
  })

  it('error + kind=quota → level "quota"，label 明示云端已满（触顶归因，安抚本地数据安全）', () => {
    setCtx({ syncStatus: 'error', syncErrorKind: 'quota' })
    const s = state()
    expect(s.level).toBe('quota')
    expect(s.label).toBe('云端空间已满')
  })

  it('error + kind=network → 仍为 error（仅 quota 分流，不放大归因面）', () => {
    setCtx({ syncStatus: 'error', syncErrorKind: 'network' })
    expect(state().level).toBe('error')
    expect(state().label).toBe('同步失败')
  })

  it('conflict 优先于一切（含 error 与 offline）', () => {
    setCtx({ onLine: false, syncStatus: 'error', realtime: 'error', pending: 0, conflicts: [{ id: 'c1' }] })
    const s = state()
    expect(s.level).toBe('conflict')
    expect(s.count).toBe(1)
  })

  it('联网 + pending>0 + realtime 正常 → pending（非 offline）', () => {
    setCtx({ onLine: true, realtime: 'connected', pending: 2 })
    expect(state().level).toBe('pending')
  })

  it('联网 + pendingLocked>0 → pending，label 明示「等待解锁后同步」', () => {
    // E2E 锁定期积压：敏感字段 op 静默留队列待解锁重推，徽章应归因为「锁着所以没推」
    // 而非笼统的「N 项待同步」。Unlock 后 pushFromQueue 重推清空，pendingLocked 归零。
    setCtx({ onLine: true, realtime: 'connected', pending: 81, pendingLocked: 81 })
    const s = state()
    expect(s.level).toBe('pending')
    expect(s.label).toBe('81 项等待解锁后同步')
    expect(s.count).toBe(81)
    expect(s.showBadge).toBe(true)
  })

  it('pendingLocked 优先级低于离线（断网仍报 offline）', () => {
    setCtx({ onLine: false, realtime: 'connected', pending: 81, pendingLocked: 81 })
    // 离线分支在前：断网这件事比「锁着没推」更该先告诉用户
    expect(state().level).toBe('offline')
  })

  it('联网 + syncing → syncing', () => {
    setCtx({ onLine: true, syncStatus: 'syncing', realtime: 'connected', pending: 0 })
    expect(state().level).toBe('syncing')
  })

  it('联网 + 全空 → ok，label 取 syncLabel', () => {
    setCtx({ onLine: true, syncStatus: 'idle', realtime: 'connected', pending: 0 })
    const s = state()
    expect(s.level).toBe('ok')
    expect(s.label).toBe(_syncLabel)
  })
})

describe('导出面：死导出 useSyncDotClass 已删除', () => {
  it('模块不再导出 useSyncDotClass，仅留 useSyncState', () => {
    expect((mod as any).useSyncDotClass).toBeUndefined()
    expect(typeof mod.useSyncState).toBe('function')
  })
})

describe('useSyncState 刚改完、还没排进队列', () => {
  beforeEach(() => { setActivePinia(createPinia()) })
  afterEach(() => { setOnLine(_origOnLine) })

  it('文字说待同步时圆点是待同步色，不弹角标；推走后回到正常', () => {
    setCtx({ unqueued: 1 })
    expect(state()).toMatchObject({ level: 'pending', dotClass: 'dot-pending', label: '1 项待同步', showBadge: false })
    setCtx({})
    expect(state().dotClass).toBe('dot-ok')
  })
})
