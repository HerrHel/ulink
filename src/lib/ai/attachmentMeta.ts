/**
 * attachmentMeta.ts — AI 输入框附件的展示元信息（自 ChatInputDock.vue 拆出，纯函数可单测）
 *
 * - 卡片附件副标题：书签「域名 • 分类」、笔记「笔记 • N 项 • 分类」；
 * - 文件附件分类（决定托盘里的图标与配色）；
 * - 从剪贴板提取文件（files 优先，退回 items）。
 */
import type { AttachedMediaFile } from './attachmentHelper.js'
import { displayText } from '../../utils.js'

/** 拖拽附加的卡片胶囊（组 / 书签 / 分类） */
export interface DockCard { type: 'group' | 'bm' | 'cat'; id: string; title: string; url: string }

export type AttachmentFileCategory = 'image' | 'video' | 'pdf' | 'code' | 'doc'

const CODE_EXTS = new Set(['js', 'ts', 'jsx', 'tsx', 'vue', 'json', 'py', 'java', 'c', 'cpp', 'rs', 'go', 'html', 'css', 'scss', 'sql', 'sh', 'md'])

export function fileCategory(file: Pick<AttachedMediaFile, 'type' | 'name' | 'mimeType'>): AttachmentFileCategory {
  if (file.type === 'image') return 'image'
  if (file.type === 'video' || file.type === 'audio') return 'video'
  const ext = file.name.split('.').pop()?.toLowerCase() || ''
  if (ext === 'pdf' || file.mimeType.includes('pdf')) return 'pdf'
  if (CODE_EXTS.has(ext)) return 'code'
  return 'doc'
}

/** 元信息推导所需的最小数据视图（useDataStore 满足该形状） */
export interface AttachmentDataView {
  bookmarkMap: Record<string, { url?: string; icon?: string; categoryId?: string; deletedAt?: number | null } | undefined>
  groupMap: Record<string, { bookmarkIds?: string[]; categoryId?: string } | undefined>
  categoryMap: Record<string, { name?: string } | undefined>
}

type Translate = (key: string) => string

export function createAttachmentMeta(ds: AttachmentDataView, t: Translate) {
  const catName = (id?: string) => (id ? displayText(ds.categoryMap[id]?.name) || '' : '')

  return {
    bookmarkIcon(id: string): string | undefined {
      return ds.bookmarkMap[id]?.icon
    },
    bookmarkDomain(id: string): string {
      const b = ds.bookmarkMap[id]
      if (!b?.url) return catName(b?.categoryId)
      try {
        const host = new URL(b.url).hostname.replace(/^www\./, '')
        const cat = catName(b.categoryId)
        return cat ? `${host} • ${cat}` : host
      } catch {
        return ''
      }
    },
    noteMeta(id: string): string {
      const g = ds.groupMap[id]
      if (!g) return t('cards.note')
      const count = (g.bookmarkIds || []).filter(bid => !ds.bookmarkMap[bid]?.deletedAt).length
      const cat = catName(g.categoryId)
      const parts: string[] = [t('cards.note')]
      if (count > 0) parts.push(`${count} ${t('common.items')}`)
      if (cat && cat !== 'all' && cat !== 'uncategorized') parts.push(cat)
      return parts.join(' • ')
    },
  }
}

/** 剪贴板里的文件（clipboardData.files 优先；部分浏览器只在 items 里给） */
export function extractClipboardFiles(clipboardData: Pick<DataTransfer, 'files' | 'items'>): File[] {
  const files: File[] = []
  if (clipboardData.files && clipboardData.files.length > 0) {
    for (let i = 0; i < clipboardData.files.length; i++) files.push(clipboardData.files[i])
  } else if (clipboardData.items && clipboardData.items.length > 0) {
    for (let i = 0; i < clipboardData.items.length; i++) {
      const item = clipboardData.items[i]
      if (item.kind === 'file') {
        const f = item.getAsFile()
        if (f) files.push(f)
      }
    }
  }
  return files
}
