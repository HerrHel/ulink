/** 电脑版 Edge：商店扩展只在这里能装（手机版 UA 是 EdgA / EdgiOS，不匹配） */
export function isDesktopEdge(): boolean {
  return /\bEdg\//.test(navigator.userAgent)
}
