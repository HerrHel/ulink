/** 带截图的反馈邮件：图片按 cid 嵌在正文里、内容完整；用户写的标签只当文字 */
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'

const { buildImageMime } = createRequire(import.meta.url)(resolve('cloudbase/functions/send-feedback/image-mail.js'))

it('正文转义、图片与 cid 一一对应、单行不超 76 字符', () => {
  const images = [{ mime: 'image/jpeg', data: Buffer.alloc(5000, 1).toString('base64') }, { mime: 'image/png', data: Buffer.alloc(90, 2).toString('base64') }]
  const mail: string = buildImageMime({ subject: '反馈', body: '第一行\r\n<img src=x>', from: 'a@x.test', to: 'b@x.test', replyTo: '', domain: 'x.test', images })
  const boundary = /boundary="(.+?)"/.exec(mail)![1]
  const parts = mail.split(`--${boundary}`).slice(1, -1).map((p) => {
    const at = p.indexOf('\r\n\r\n')
    const data = p.slice(at + 4).trimEnd()
    expect(Math.max(...data.split('\r\n').map((l) => l.length))).toBeLessThanOrEqual(76)
    return { head: p.slice(0, at), data: data.replace(/\r\n/g, '') }
  })
  expect(parts).toHaveLength(3)
  const html = Buffer.from(parts[0].data, 'base64').toString('utf8')
  expect(html).toContain('第一行\n&lt;img src=x&gt;')
  images.forEach((img, i) => {
    expect(parts[i + 1].head).toContain(`Content-Type: ${img.mime}`)
    expect(parts[i + 1].data).toBe(img.data)
    expect(html).toContain(`cid:${/Content-ID: <(.+?)>/.exec(parts[i + 1].head)![1]}`)
  })
  expect(mail.endsWith(`--${boundary}--\r\n`)).toBe(true)
  expect(mail).not.toContain('Reply-To')
})
