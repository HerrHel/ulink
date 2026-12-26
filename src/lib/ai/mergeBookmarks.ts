/**
 * mergeBookmarks — 合并重复书签的唯一实现（直接合并与预览后应用共用）
 *
 * 只合并「同一页且账号不冲突」的两条：副本里主书签没有的内容先并过去，再把副本放进回收站。
 * 账号不同、密码不同或看不出是否相同（加密 / 未解锁）时两条都留。
 * 撤销逐步倒放，且只还原合并之后没再动过的内容，用户后来的修改不会被旧值盖掉。
 */
import type { Bookmark, SiblingGroup } from '../../types.js'
import type { useDataStore } from '../../stores/data.js'
import { CAT_UNCATEGORIZED } from '../../config/constants.js'
import { inlineCardHTML } from '../../composables/useInlineCard.js'
import { decryptPasswordWithKey, isThreePartCipher, safeDecodePassword } from '../../crypto.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useUIStore } from '../../stores/ui.js'
import { _getUserId } from '../../composables/domain/useSyncHistory.js'
import { _isPendingSync } from '../../composables/domain/syncPending.js'
import { getSyncRemotePort } from '../../composables/domain/syncRemotePort.js'
import { t, tN } from '../../i18n/index.js'
import { isSyncAllowedFor } from '../dataOwner.js'
import { EditorManager } from '../editor.js'
import { fieldKey, MERGED_AWAY, sameValue } from '../fieldBase.js'
import { hasCard, isPlainNotes, patchCards } from '../groupCards.js'
import { samePageKey } from '../samePage.js'

type Store = ReturnType<typeof useDataStore>
export type Account = Pick<Bookmark, 'username' | 'password'>

/** 与 schemas.ts 的备注上限一致：超出会在下次加载时被截断 */
const NOTES_MAX = 131_072
/** 「图标反色」关闭是明确选择，不是没打标签 */
const TRI_STATE = 'dark-invert'

const isCipher = (v: unknown) => typeof v === 'string' && isThreePartCipher(v)

/** 密文（或存储原文）→ 编号，编号相同即密码相同。只记编号，不留明文 */
let passwordIds = new Map<string, number>()
let idsRun = 0
const storedKey = (p: Account['password']) => (typeof p === 'string' ? p : fieldKey('password', p))

/**
 * 同一个密码每次加密的结果都不同，比对前先在本机解开认一遍；没解锁或解不开的不登记，按「可能不同」处理。
 * 查找、合并之前调用；之后改过的密码认不出来，同样按不同处理。
 */
export async function preparePasswordCompare(bookmarks: Bookmark[]): Promise<void> {
  const run = ++idsRun
  const key = useE2EStore().cryptoKey as CryptoKey | null
  const pages = new Map<string, Bookmark[]>()
  for (const b of bookmarks) {
    if (!b.password || !isComparable(b)) continue
    const page = samePageKey(b.url)
    pages.set(page, [...(pages.get(page) || []), b])
  }
  const next = new Map<string, number>()
  if (key) {
    const seen = new Map<string, number>()
    const todo = [...pages.values()].filter(l => l.length > 1 && l.some(b => typeof b.password !== 'string' || isCipher(b.password))).flat()
    await Promise.all(todo.map(async ({ password }) => {
      const plain = await decryptPasswordWithKey(password, key)
      if (!plain) return
      if (!seen.has(plain)) seen.set(plain, seen.size)
      next.set(storedKey(password), seen.get(plain)!)
    }))
  }
  if (run === idsRun) passwordIds = next
}

function samePassword(a: Account['password'], b: Account['password']): boolean {
  if (sameValue('password', a, b)) return true
  const id = passwordIds.get(storedKey(a))
  if (id !== undefined && id === passwordIds.get(storedKey(b))) return true
  return typeof a === 'string' && typeof b === 'string' && !isCipher(a) && !isCipher(b)
    && safeDecodePassword(a) === safeDecodePassword(b)
}

/** 两份登录信息合起来是什么；可能是两个账号时返回 null */
export function joinAccount(a: Account, b: Account): Account | null {
  if (!b.username && !b.password) return { username: a.username, password: a.password }
  if (!a.username && !a.password) return { username: b.username, password: b.password }
  if ((a.username || '') !== (b.username || '')) return null
  if (a.password && b.password && !samePassword(a.password, b.password)) return null
  return { username: a.username, password: a.password || b.password }
}

/** 能否拿来比对：未解锁的内容看不出是否相同 */
export function isComparable(b: Bookmark | undefined): b is Bookmark {
  return !!b && !b.deletedAt && !!samePageKey(b.url) && ![b.title, b.username, b.notes].some(isCipher)
}

/** 能否参与合并：子书签依附于上级卡片，只提示不合并 */
export const isMergeable = (b: Bookmark | undefined): b is Bookmark => isComparable(b) && !b.parentId

/** 同一页的两种写法里留哪个：优先 https，其次不带跟踪参数的 */
function betterUrl(a: string, b: string): string {
  const parse = (u: string) => { try { return new URL(u) } catch { return null } }
  const x = parse(a), y = parse(b)
  if (!y || (y.protocol !== 'https:' && x?.protocol === 'https:')) return a
  if (!x || (y.protocol === 'https:' && x.protocol !== 'https:')) return b
  return y.search.length < x.search.length ? b : a
}

/** 副本的备注已完整出现在主书签里才算重复（按整行比，「AI」不算包含在「AIGC」里） */
function joinNotes(a: string, b: string): string {
  const has = (x: string, y: string) => `\n${x}\n`.includes(`\n${y.trim()}\n`)
  if (!b.trim() || has(a, b)) return a
  if (!a.trim() || has(b, a)) return b
  return `${a}\n${b}`
}

/** 主书签要补上的字段；没有变化的不列 */
function fillPatch(main: Bookmark, dup: Bookmark, account: Account, keepUrl: boolean): Partial<Bookmark> {
  const next: Partial<Bookmark> = { ...account, notes: joinNotes(main.notes || '', dup.notes || '') }
  if (!keepUrl) next.url = betterUrl(main.url, dup.url)
  if (dup.useCount) next.useCount = (main.useCount || 0) + dup.useCount
  if (!main.pinnedAt && dup.pinnedAt) next.pinnedAt = dup.pinnedAt
  if (!main.title?.trim() && dup.title) next.title = dup.title
  // 深色图标跟着浅色那张走，不能把两套图标混在一起
  if (!main.icon && dup.icon) Object.assign(next, { icon: dup.icon, iconDark: main.iconDark || dup.iconDark })
  else if (!main.iconDark && dup.iconDark && main.icon === dup.icon) next.iconDark = dup.iconDark
  if ((!main.categoryId || main.categoryId === CAT_UNCATEGORIZED) && dup.categoryId) next.categoryId = dup.categoryId
  const attrs = { ...main.attributes }
  for (const [k, v] of Object.entries(dup.attributes || {})) {
    if (attrs[k] === undefined || (v && k !== TRI_STATE)) attrs[k] = v
  }
  next.attributes = attrs
  const cur = main as Record<string, unknown>
  return Object.fromEntries(Object.entries(next).filter(([k, v]) =>
    k === 'attributes' ? JSON.stringify(v) !== JSON.stringify(main.attributes || {}) : !sameValue(k, v, cur[k])))
}

/** 依次并入后，保留的那条哪些字段会变、网址是什么（只看不改，给预览用） */
export function previewMerge(main: Bookmark, dups: Bookmark[], keepUrl = false): { fields: string[]; url: string } {
  const fields = new Set<string>()
  let cur = main
  for (const dup of dups) {
    const account = joinAccount(cur, dup)
    if (!account) continue
    const patch = fillPatch(cur, dup, account, keepUrl)
    for (const f of Object.keys(patch)) fields.add(f)
    cur = { ...cur, ...patch }
  }
  return { fields: [...fields], url: cur.url }
}

/** 把笔记里 from 的卡片换成 to；to 已有卡片时只去掉 from 的。编辑器开着就改编辑器，保留光标 */
function swapCard(gid: string, html: string, from: string, to: Bookmark): string {
  const ed = EditorManager.get(gid)
  if (ed) {
    EditorManager.withSilent(() => ed.commands.command(({ tr }) => {
      const found: Array<{ pos: number; attrs: Record<string, unknown> }> = []
      tr.doc.descendants((node, pos) => {
        if (node.type.name === 'inlineCard' && node.attrs['data-bm-id'] === from) found.push({ pos, attrs: node.attrs })
      })
      const keep = hasCard(html, to.id) ? undefined : found[0]
      for (const f of found.reverse()) {
        if (f === keep) tr.setNodeMarkup(f.pos, undefined, { ...f.attrs, 'data-bm-id': to.id })
        else tr.delete(f.pos, f.pos + 1)
      }
      tr.setMeta('addToHistory', false)
      return true
    }))
    return ed.getHTML()
  }
  if (hasCard(html, to.id)) return patchCards(html, { remove: [from] })
  const body = new DOMParser().parseFromString(html, 'text/html').body
  const first = [...body.querySelectorAll('.group-inline-card')].find(c => c.getAttribute('data-bm-id') === from)
  if (first) first.outerHTML = inlineCardHTML(to)
  return patchCards(body.innerHTML, { remove: [from] })
}

const notesOf = (g: SiblingGroup) => (isPlainNotes(g.notes) && EditorManager.getContentHTML(g.id)) || g.notes || ''

/**
 * 这些书签里，哪些已在其他设备上彻底删除：云端不会再收回它们，还原了也留不住。
 * 查不到（离线等）返回 null；都还没上传过的不用查，别的设备还不知道这次合并。
 */
async function purgedElsewhere(ds: Store, ids: string[]): Promise<Set<string> | null> {
  const uid = _getUserId()
  if (!uid || !isSyncAllowedFor(uid) || useUIStore().curSpace !== 'main') return new Set()
  const local = ids.every(id => ds._dirtyIds.has(id) || _isPendingSync(id))
  try {
    const { data, error } = await getSyncRemotePort().selectGraveyardIds(uid)
    if (!error) return new Set((data || []).filter(r => r.table_name === 'bookmarks').map(r => r.item_id))
  } catch { /* 按查不到处理 */ }
  return local ? new Set() : null
}

/** restored：还原了几条；kept：副本已在别处彻底删除、补过来的内容原样留着的有几条 */
export interface RevertResult { restored: number; kept: number }

/** 撤回结果里要补充的话；查不到云端情况时整句就是它 */
export const revertNote = (r: RevertResult | null): string =>
  !r ? t('settings.dedupUndoOffline') : r.kept ? tN('settings.dedupUndoKept', r.kept) : ''

export function createBookmarkMerger(ds: Store) {
  const undos: Array<{ id: string; undo: () => boolean }> = []
  const live = (id: string) => ds.bookmarkMap[id]
  const group = (id: string) => ds.siblingGroups.find(g => g.id === id && !g.deletedAt)

  /** 组成员与笔记卡片从副本改到主书签，返回撤销函数 */
  function moveInGroup(g: SiblingGroup, main: Bookmark, dup: Bookmark): () => void {
    const ids = g.bookmarkIds || []
    const notes = notesOf(g)
    const member = ids.includes(dup.id), mainMember = ids.includes(main.id)
    const card = hasCard(notes, dup.id), mainCard = hasCard(notes, main.id)
    const nextIds = member ? [...new Set(ids.map(id => (id === dup.id ? main.id : id)))] : ids
    const nextNotes = card ? swapCard(g.id, notes, dup.id, main) : g.notes
    ds.updateGroup(g.id, { ...(member ? { bookmarkIds: nextIds } : {}), ...(card ? { notes: nextNotes } : {}) })

    return () => {
      const cur = group(g.id), back = live(dup.id)
      if (!cur || !back) return
      const patch: Partial<SiblingGroup> = {}
      const now = cur.bookmarkIds || []
      if (member && !now.includes(dup.id)) {
        if (JSON.stringify(now) === JSON.stringify(nextIds)) patch.bookmarkIds = ids
        else if (!mainMember && now.includes(main.id)) patch.bookmarkIds = now.map(id => (id === main.id ? dup.id : id))
        else patch.bookmarkIds = [...now, dup.id]
      }
      const html = notesOf(cur)
      if (card && (!html || isPlainNotes(html)) && !hasCard(html, dup.id)) {
        if (html === nextNotes) {
          patch.notes = notes
          EditorManager.silentSetContent(g.id, notes)
        } else if (!mainCard && hasCard(html, main.id)) {
          patch.notes = swapCard(g.id, html, main.id, back)
        } else {
          // 合并后正文又改过：补一张卡片，不动用户新写的内容
          const add = { remove: [], add: [inlineCardHTML(back)] }
          patch.notes = EditorManager.patchCards(g.id, add) ?? patchCards(html, add)
        }
      }
      if (Object.keys(patch).length) ds.updateGroup(g.id, patch)
    }
  }

  function undoFill(mainId: string, before: Bookmark, patch: Partial<Bookmark>) {
    const cur = live(mainId)
    if (!cur) return
    const was = before as Record<string, unknown>, now = cur as Record<string, unknown>
    const back: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'useCount') back[k] = Math.max(0, (cur.useCount || 0) - (Number(v) - (before.useCount || 0)))
      else if (k === 'attributes') {
        const attrs = { ...cur.attributes }
        for (const [a, on] of Object.entries(patch.attributes!)) {
          if (on === before.attributes?.[a] || attrs[a] !== on) continue
          if (before.attributes?.[a] === undefined) delete attrs[a]
          else attrs[a] = before.attributes[a]
        }
        back[k] = attrs
      } else if (sameValue(k, now[k], v)) back[k] = was[k]
    }
    // 账号与密码是一对：其中一个后来改过，两个都不动
    const pair = ['username', 'password'].filter(k => k in patch)
    if (pair.some(k => !(k in back))) for (const k of pair) delete back[k]
    if (Object.keys(back).length) ds.updateBookmark(mainId, back as Partial<Bookmark>)
  }

  return {
    /** 把 dup 并入 main；现在已不满足合并条件时什么都不做，返回 false。keepUrl：用户指定了保留哪条，网址不换 */
    merge(mainRef: Bookmark, dupRef: Bookmark, keepUrl = false): boolean {
      const main = live(mainRef.id) ?? mainRef, dup = live(dupRef.id) ?? dupRef
      if (main.id === dup.id || !isMergeable(main) || !isMergeable(dup)) return false
      if (samePageKey(main.url) !== samePageKey(dup.url)) return false
      const account = joinAccount(main, dup)
      if (!account) return false
      const patch = fillPatch(main, dup, account, keepUrl)
      if ((patch.notes?.length ?? 0) > NOTES_MAX) return false
      const groups = (ds.siblingGroups || []).filter(g => !g.deletedAt
        && (g.bookmarkIds?.includes(dup.id) || (g.notes?.includes(dup.id) && hasCard(notesOf(g), dup.id))))
      // 组笔记还没解锁，里面的卡片改不了
      if (groups.some(g => isCipher(g.notes))) return false

      const before = { ...main }
      if (Object.keys(patch).length) ds.updateBookmark(main.id, patch)
      const merged = live(main.id) ?? { ...main, ...patch }
      const groupUndos = groups.map(g => moveInGroup(g, merged, dup))
      const kids = (ds.bookmarks || []).filter(b => !b.deletedAt && b.parentId === dup.id).map(b => b.id)
      for (const id of kids) ds.updateBookmark(id, { parentId: main.id })
      ds.deleteBookmark(dup.id)
      // 只给同步看：这次删除是合并带来的，其他设备同时改过这条就让它留下（见 syncLocalMerge）
      ds._trackChange(dup.id, MERGED_AWAY, '')

      undos.push({ id: dup.id, undo: () => {
        ds.restoreBookmark(dup.id)
        ds._changedFields.get(dup.id)?.delete(MERGED_AWAY)
        // 副本已被彻底删除：主书签里那份是唯一的了，不能再撤
        if (!live(dup.id) || live(dup.id).deletedAt) return false
        for (const id of kids) {
          const kid = live(id)
          if (kid && !kid.deletedAt && kid.parentId === main.id) ds.updateBookmark(id, { parentId: dup.id })
        }
        undoFill(main.id, before, patch)
        for (const undo of groupUndos) undo()
        return true
      } })
      return true
    },
    /** 倒着撤销。连不上云端、无法确认副本还在不在时什么都不做，返回 null，可以稍后再撤 */
    async revert(): Promise<RevertResult | null> {
      const space = useUIStore().curSpace
      const gone = undos.length ? await purgedElsewhere(ds, undos.map(u => u.id)) : new Set<string>()
      if (!gone || useUIStore().curSpace !== space) return null
      const out: RevertResult = { restored: 0, kept: 0 }
      while (undos.length) {
        const { id, undo } = undos.pop()!
        if (!gone.has(id) && undo()) out.restored++
        else out.kept++
      }
      return out
    },
  }
}
