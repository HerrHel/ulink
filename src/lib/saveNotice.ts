/**
 * saveNotice.ts — 存书签后的提示文字：存到哪个分类、在不在云端；以及已有书签的「分类 · 多久前存的」
 */
import { useDataStore } from '../stores/data.js'
import { useUIStore } from '../stores/ui.js'
import { useAuthStore } from '../stores/auth.js'
import { getDataOwner, GUEST_OWNER } from './dataOwner.js'
import { catLabel, displayText } from '../utils.js'
import { agoText } from './agoText.js'
import { itemFingerprint } from './itemFingerprint.js'
import { showConfirm, toast } from './toast.js'
import { debouncedSaveAppData } from '../stores/app.js'
import { t } from '../i18n/index.js'
import type { Bookmark } from '../types.js'

function catName(id: string | undefined): string {
  const cat = id ? useDataStore().categoryMap[id] : undefined
  const name = (cat && !cat.deletedAt && catLabel(cat)) || t('cat.uncategorized')
  return name.length > 16 ? name.slice(0, 16) + '…' : name
}

/** 记下现在是哪个账号、哪个空间的数据；之后调用返回是否仍是同一份。换过就不能再按旧 id 改删 */
export function pinPlace(): () => boolean {
  const owner = getDataOwner()
  const space = useUIStore().curSpace
  return () => getDataOwner() === owner && useUIStore().curSpace === space
}

/** 「已保存到「设计工具」」；没登录、断网时说明还只在本机 */
export function savedMessage(categoryId: string | undefined): string {
  const name = catName(categoryId)
  // 私密空间是否上云由它自己的开关决定，这里不替它说
  if (useUIStore().curSpace === 'vault') return t('msg.savedTo', { name })
  const auth = useAuthStore()
  if (!auth.isLoggedIn) {
    // 登录态还在恢复时先不下结论：老用户一打开就存，不该被说成「只在本机」
    return getDataOwner() === GUEST_OWNER || !auth.loading ? t('msg.savedToLocal', { name }) : t('msg.savedTo', { name })
  }
  return navigator.onLine === false ? t('msg.savedToOffline', { name }) : t('msg.savedTo', { name })
}

/** 「设计工具 · 3个月前」；没记收藏时间的只写分类 */
export function savedWhere(bm: Pick<Bookmark, 'categoryId' | 'createdAt'>): string {
  const ago = agoText(bm.createdAt)
  return ago ? `${catName(bm.categoryId)} · ${ago}` : catName(bm.categoryId)
}

/**
 * 提示里的「撤回」：刚存下就反悔直接删；存下后用户又补过内容的先问，免得连补的一起没了。
 * autoEdit 包住程序自己的补写（后台读到网页标题），不算用户改过。
 */
export function undoSave(id: string): { run: () => Promise<void>; autoEdit: (fn: () => void) => void } {
  const ds = useDataStore()
  const print = () => { const bm = ds.bookmarkMap[id]; return bm ? itemFingerprint(bm) : 0 }
  let saved = print()
  const here = pinPlace()
  const gone = () => { const bm = ds.bookmarkMap[id]; return !here() || !bm || !!bm.deletedAt }
  return {
    autoEdit(fn) {
      const untouched = print() === saved
      fn()
      if (untouched) saved = print()
    },
    async run() {
      if (gone()) { toast(t('msg.savedGone'), false); return }
      // 确认框开着时又变了（如同步进来新内容）：按最新的再问一次
      for (let seen = saved; print() !== seen;) {
        seen = print()
        if (!await showConfirm(t('msg.confirmDeleteBookmark', { title: displayText(ds.bookmarkMap[id].title) }), true)) return
        if (gone()) { toast(t('msg.savedGone'), false); return }
      }
      ds.deleteBookmark(id)
      debouncedSaveAppData()
      toast(t('msg.undone'))
    },
  }
}
