/** 反馈截图：压到 300KB 以内再转 base64（与 send-feedback 的 MAX_IMAGE_BYTES 一致）。比笔记图片清楚些，小字要看得清；用 JPEG，部分邮箱打不开 WebP */
import { compressImage } from './imageCompress.js'

const MAX_BYTES = 300 * 1024
const TYPES = /^image\/(png|jpeg|webp)$/
const STEPS = [[1600, 0.85], [1600, 0.7], [1280, 0.6], [960, 0.5]] as const

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(blob)
  })
}

/** 返回 data: 地址；不是支持的图片、打不开或怎么压都太大时返回 null */
export async function feedbackImage(file: File): Promise<string | null> {
  if (!TYPES.test(file.type)) return null
  for (const [maxSize, quality] of STEPS) {
    const r = await compressImage(file, { maxSize, quality, format: 'jpeg' })
    if (!r.width) return null
    if (r.blob.size <= MAX_BYTES && TYPES.test(r.blob.type)) return toDataUrl(r.blob)
  }
  return null
}
