/**
 * saveNotice.ts — 存书签后的提示文字：存到哪个分类、在不在云端；以及已有书签的「分类 · 多久前存的」
 */
import { useDataStore } from '../stores/data.js'
import { useUIStore } from '../stores/ui.js'
import { useAuthStore } from '../stores/auth.js'
import { getDataOwner, GUEST_OWNER } from './dataOwner.js'
import { catLabel } from '../utils.js'
import { agoText } from './agoText.js'
import { t } from '../i18n/index.js'
import type { Bookmark } from '../types.js'

function catName(id: string | undefined): string {
  const cat = id ? useDataStore().categoryMap[id] : undefined
  const name = (cat && !cat.deletedAt && catLabel(cat)) || t('cat.uncategorized')
  return name.length > 16 ? name.slice(0, 16) + '…' : name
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
