/**
 * imageParts.ts — 挑出可发给模型的图片地址（首轮与 Agent 续轮共用）
 *
 * 两类来源：用户贴的图片是内联 data URL（进请求体，最多 4 张，受网关入站上限约束）；
 * 长视频抽出的关键帧是云存储 https 地址（ai-chat 云函数代拉后内联，拉不到的才由模型端自行拉取）。合计最多 24 张，与 chat-guard 一致。
 */
const MAX_INLINE_IMAGES = 4
const MAX_TOTAL_IMAGES = 24

export function pickImageUrls(images: readonly unknown[] | undefined): string[] {
  const picked: string[] = []
  let inline = 0
  for (const url of images || []) {
    if (picked.length >= MAX_TOTAL_IMAGES) break
    if (typeof url !== 'string') continue
    if (/^data:image\//i.test(url)) {
      if (inline >= MAX_INLINE_IMAGES) continue
      inline++
    } else if (!/^https:\/\//i.test(url)) {
      continue
    }
    picked.push(url)
  }
  return picked
}
