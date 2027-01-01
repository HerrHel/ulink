/**
 * searchScroll.ts — 搜索前后的浏览位置：开始搜索时从结果顶部看起，清空后回到搜索前的地方
 */
import { nextTick } from 'vue'
import { useUIStore } from '../../stores/ui.js'

/** place：搜索前所在的空间 + 分类；搜索途中换了地方就不再跳回 */
let saved: { top: number; place: string } | null = null
/** 手机点放大镜会先滚到顶部露出搜索框，真正的位置要在那之前记下 */
let beforeToggle = 0

const scroller = () => document.getElementById('panelContent')
const searchInput = () => document.getElementById('searchInput')
const place = () => { const ui = useUIStore(); return `${ui.curSpace}:${ui.curCat}` }

export function rememberBeforeSearch(): void {
  beforeToggle = scroller()?.scrollTop ?? 0
  // 点开又没搜就离开：这个位置作废
  searchInput()?.addEventListener('blur', () => { beforeToggle = 0 }, { once: true })
}

export function onSearchStart(): void {
  const el = scroller()
  if (!el) return
  // 手机上清空后还没离开输入框又接着搜：沿用最初的位置
  saved ??= { top: el.scrollTop || beforeToggle, place: place() }
  beforeToggle = 0
  el.scrollTop = 0
}

export async function onSearchEnd(): Promise<void> {
  const ui = useUIStore()
  const input = searchInput()
  // 手机上往下滚会收起搜索框：光标还在里面时先不动，离开后再回去；期间用户自己滚走了就不拉回
  if (ui.isMobile && input && document.activeElement === input) {
    input.addEventListener('blur', () => {
      if (ui.searchQuery.trim()) return
      if ((scroller()?.scrollTop ?? 0) > 200) saved = null
      else void restore()
    }, { once: true })
    return
  }
  await restore()
}

async function restore(): Promise<void> {
  const ui = useUIStore()
  const target = saved
  await nextTick() // 等完整列表画回来，也等打开笔记等后续动作落定
  if (!target || saved !== target || ui.searchQuery.trim()) return
  saved = null
  if (ui.focusedGroupId || ui.activeView !== 'bookmarks' || target.place !== place()) return
  const el = scroller()
  if (el) el.scrollTop = target.top
}
