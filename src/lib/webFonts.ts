/**
 * 网页字体样式表延后加载（2026-12-22）。
 *
 * 两份样式表只有 @font-face 声明，gf.css 有 208 个切片约 200KB；放在 <head> 会挡住首次绘制。
 * 字体本身就是 font-display: swap（先用系统字体），改为应用脚本启动时再挂，画面不必等它。
 * 分享页由 SSR 自带这两个 <link>，已存在则跳过。
 */
const FONT_STYLESHEETS = ['/fonts/fonts.css', '/fonts/gf.css']

export function loadWebFonts(): void {
  for (const href of FONT_STYLESHEETS) {
    if (document.querySelector(`link[rel="stylesheet"][href="${href}"]`)) continue
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = href
    document.head.appendChild(link)
  }
}
