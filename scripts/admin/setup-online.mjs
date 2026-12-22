#!/usr/bin/env node
/**
 * 线上只读后台的绑定：生成密钥写入 .env.local（不进仓库），在终端显示二维码供验证器扫描。
 *
 *   node scripts/admin/setup-online.mjs <管理员邮箱>
 *   node scripts/admin/setup-online.mjs <管理员邮箱> --reset   # 换手机 / 怀疑泄露：重新生成，旧设备与旧验证器失效
 *
 * 改完必须重新注入云函数才生效：node scripts/deploy-cloudbase-fn.mjs admin-console --env-only
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import QRCode from 'qrcode'
import { openCloud } from './db.mjs'
import { lit } from './queries.mjs'

const args = process.argv.slice(2)
const email = (args.find((a) => !a.startsWith('--')) || '').trim().toLowerCase()
const reset = args.includes('--reset')
const FILE = resolve(import.meta.dirname, '../../.env.local')

function base32(buf) {
  const bits = [...buf].map((b) => b.toString(2).padStart(8, '0')).join('')
  return bits.match(/.{5}/g).map((x) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(x, 2)]).join('')
}

async function findUid() {
  const db = openCloud()
  try {
    const rows = JSON.parse(await db.run(
      `SELECT coalesce(json_agg(sub), '[]'::json)::text FROM auth.users WHERE lower(email) = ${lit(email)}`))
    if (!rows.length) throw new Error('没有用这个邮箱注册的与链账号，请先在网站注册')
    if (rows.length > 1) throw new Error('这个邮箱对应多个账号，无法确定管理员')
    return rows[0]
  } finally {
    db.close()
  }
}

async function main() {
  if (!email.includes('@')) throw new Error('用法: node scripts/admin/setup-online.mjs <管理员邮箱> [--reset]')
  if (!existsSync(FILE)) throw new Error('找不到 .env.local')
  const uid = await findUid()

  let text = readFileSync(FILE, 'utf8')
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const get = (k) => new RegExp(`^${k}=(.*)$`, 'm').exec(text)?.[1].trim()
  const set = (k, v) => {
    const re = new RegExp(`^${k}=[^\\r\\n]*`, 'm')
    if (re.test(text)) text = text.replace(re, () => `${k}=${v}`)
    else text += `${text === '' || text.endsWith('\n') ? '' : nl}${k}=${v}${nl}`
  }
  if (!reset && get('ADMIN_UID') && get('ADMIN_UID') !== uid) throw new Error('已绑定其他管理员；确认要更换请加 --reset')
  if (reset || !get('ADMIN_TOTP_SECRET')) set('ADMIN_TOTP_SECRET', base32(randomBytes(20)))
  if (reset || !get('ADMIN_SESSION_SECRET')) set('ADMIN_SESSION_SECRET', randomBytes(48).toString('base64url'))
  set('ADMIN_UID', uid)
  set('ADMIN_EMAIL', email)
  writeFileSync(FILE, text)

  const issuer = encodeURIComponent('与链后台')
  const uri = `otpauth://totp/${issuer}:admin?secret=${get('ADMIN_TOTP_SECRET')}&issuer=${issuer}`
  console.log(await QRCode.toString(uri, { type: 'terminal', small: true }))
  console.log('用手机验证器（如 Microsoft Authenticator）扫描上面的二维码。它等同于密码，请勿截图外传。')
}

main().catch((e) => { console.error(`✖ ${e.message}`); process.exitCode = 1 })
