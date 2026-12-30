/**
 * 书签栏按钮「存到与链」：给装不了 Edge 扩展的电脑浏览器用。
 * 点它会在新标签打开主站的 ext_save 入口（与扩展的退路同一条，见 App.vue），由主站保存。
 * noopener：不让被收藏的网页拿到与链标签页的引用。
 */
export function webSaveBookmarklet(origin = window.location.origin): string {
  return `javascript:void open('${origin}/app?ext_save=1&ext_save_url='+encodeURIComponent(location.href)+'&ext_save_title='+encodeURIComponent(document.title.slice(0,300)),'_blank','noopener')`
}
