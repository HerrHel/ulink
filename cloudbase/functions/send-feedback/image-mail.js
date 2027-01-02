/** 带截图的反馈邮件：正文下面直接显示图片。不带图的仍用 smtp.js 的纯文本邮件（那份与 admin-console 共用，这里不改它） */
const crypto = require('crypto')
const { b64 } = require('./smtp.js')

const wrap = (s) => (s.match(/.{1,76}/g) || []).join('\r\n')
const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

/** images: [{ mime, data(base64) }] */
function buildImageMime({ subject, body, from, to, replyTo, domain, images }) {
  const boundary = 'ulink-' + crypto.randomUUID()
  const list = images.map((img, i) => ({ ...img, cid: `shot${i + 1}.${crypto.randomUUID()}@${domain}`, name: `screenshot-${i + 1}.${img.mime.split('/')[1].replace('jpeg', 'jpg')}` }))
  const html = '<!DOCTYPE html><html><body><div style="white-space:pre-wrap;font:14px/1.7 sans-serif">' + escapeHtml(body).replace(/\r\n/g, '\n') + '</div>'
    + list.map((m, i) => `<p><img src="cid:${m.cid}" alt="截图 ${i + 1}" style="max-width:100%"></p>`).join('') + '</body></html>'
  const headers = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/related; type="text/html"; boundary="${boundary}"`,
  ]
  if (replyTo) headers.push(`Reply-To: ${replyTo}`)
  const part = (head, data) => `--${boundary}\r\n${head.join('\r\n')}\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(data)}\r\n`
  return headers.join('\r\n') + '\r\n\r\n'
    + part(['Content-Type: text/html; charset=UTF-8'], b64(html))
    + list.map((m) => part([`Content-Type: ${m.mime}; name="${m.name}"`, `Content-ID: <${m.cid}>`, `Content-Disposition: inline; filename="${m.name}"`], m.data)).join('')
    + `--${boundary}--\r\n`
}

module.exports = { buildImageMime }
