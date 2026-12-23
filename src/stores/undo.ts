import { defineStore } from 'pinia'
import type { SiblingGroup } from '../types.js'

export interface UndoSnapshot {
  notes: string
  bookmarkIds: string[]
  /** 该 snapshot 被 push 进栈的时刻（ms）。仅用于字节超限时按「最久远」驱逐，
   *  不参与持久化（undo 栈为内存态）。可选以兼容旧手造 snapshot（缺省视为 0=最老）。 */
  pushedAt?: number
}

interface UndoStack {
  undo: UndoSnapshot[]
  redo: UndoSnapshot[]
}

interface UndoState {
  stacks: Record<string, UndoStack>
  timers: Record<string, ReturnType<typeof setTimeout>>
  onPushCallback: ((gid: string) => void) | null
}

/**
 * Undo store — manages undo/redo stacks per group.
 */
export const useUndoStore = defineStore('undo', {
  state: (): UndoState => ({
    stacks: {},
    timers: {},
    onPushCallback: null,
  }),

  getters: {
    canUndo: (state) => (gid: string): boolean => {
      const s = state.stacks[gid]
      return !!(s && s.undo && s.undo.length > 0)
    },
    canRedo: (state) => (gid: string): boolean => {
      const s = state.stacks[gid]
      return !!(s && s.redo && s.redo.length > 0)
    },
  },

  actions: {
    ensureStack(gid: string): UndoStack {
      if (!this.stacks[gid]) this.stacks[gid] = { undo: [], redo: [] }
      return this.stacks[gid]
    },

    clearAllStacks() {
      for (const gid in this.stacks) {
        if (this.timers[gid]) clearTimeout(this.timers[gid])
      }
      this.timers = {}
      this.stacks = {}
    },

    clearStack(gid: string) {
      delete this.stacks[gid]
      if (this.timers[gid]) { clearTimeout(this.timers[gid]); delete this.timers[gid] }
    },

    cleanStale(groups: Readonly<Record<string, SiblingGroup>>) {
      for (const gid in this.stacks) {
        const g = groups[gid]
        if (!g || g.deletedAt) {
          this.clearStack(gid)
        }
      }
    },
  },
})
