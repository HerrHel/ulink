/**
 * 分享密码门 PoW（P-4，2026-12-01）——页面端解题器与密码门渲染
 *
 * 1. POW_SOLVER_JS 是内联进分享页的 ES5 字符串：直接执行它，SHA-256 与 node:crypto 逐位对拍；
 * 2. 用它解**真实服务端**签发的 share-pass 挑战，换出的通行证必须能被服务端验过（端到端契约）；
 * 3. 普通密码门不带任何 PoW 内容；needPass 时带 data-pow 表单、隐藏字段、说明文案与脚本。
 */
import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { POW_SOLVER_JS, PASS_GATE_JS } from '../../../functions/_lib/share-render-client'
import { renderPasswordGate } from '../../../functions/_lib/share-render'
import {
  issuePassChallenge,
  readPassSecrets,
  redeemPass,
  verifyPass,
  type PassSecrets,
} from '../../../cloudbase/_shared/abuse-guard'

type Solver = {
  lvSha256Hex: (s: string) => string
  lvLz: (h: string) => number
  lvSolve: (ch: string, d: number, done: (nonce: string | null) => void) => void
}
const solver = new Function(`${POW_SOLVER_JS}; return { lvSha256Hex: lvSha256Hex, lvLz: lvLz, lvSolve: lvSolve };`)() as Solver

const nodeHex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

describe('POW_SOLVER_JS（ES5 SHA-256）', () => {
  const vectors = [
    '',
    'abc',
    'The quick brown fox jumps over the lazy dog',
    'y'.repeat(55),
    'z'.repeat(56),
    'w'.repeat(64),
    'x'.repeat(1000),
    '与链 ulink 中文 🚀',
    '0123456789abcdef0123456789abcdef:123456789',
  ]
  for (const v of vectors) {
    it(`与 node:crypto 一致（len=${v.length}）`, () => {
      expect(solver.lvSha256Hex(v)).toBe(nodeHex(v))
    })
  }

  it('前导零位数语义与服务端一致', () => {
    expect(solver.lvLz('0000ffff')).toBe(16)
    expect(solver.lvLz('1fff')).toBe(3)
    expect(solver.lvLz('3fff')).toBe(2)
    expect(solver.lvLz('7fff')).toBe(1)
    expect(solver.lvLz('8fff')).toBe(0)
  })

  it('端到端：解真实服务端的 share-pass 挑战，换出的通行证服务端可验', async () => {
    const secrets = readPassSecrets({ ABUSE_PASS_SECRET: 'g'.repeat(40) }) as PassSecrets
    const ch = issuePassChallenge(secrets, 'share-pass', 10)
    const nonce = await new Promise<string | null>((done) => solver.lvSolve(ch.challenge, ch.difficulty, done))
    expect(nonce).toMatch(/^[0-9]{1,12}$/)

    const counts = new Map<string, number>()
    const consume = async (k: string, limit: number) => {
      const n = (counts.get(k) || 0) + 1
      counts.set(k, n)
      return n <= limit
    }
    const r = await redeemPass(secrets, 'share-pass', { ...ch, nonce }, consume)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.q).toBe(3)
    expect(verifyPass(secrets, r.pass, 'share-pass').ok).toBe(true)
  })

  it('PASS_GATE_JS 内含解题器，且只向同源 /account 发请求', () => {
    expect(PASS_GATE_JS).toContain('function lvSha256Hex')
    expect(PASS_GATE_JS).toContain("x.open('POST','/account')")
    expect(PASS_GATE_JS).toContain("scope:'share-pass'")
    // ES5：不得出现箭头函数 / 模板插值（老浏览器与 CSP 约束）
    expect(PASS_GATE_JS).not.toMatch(/=>|\$\{/)
  })
})

describe('renderPasswordGate', () => {
  it('普通密码门不带 PoW 内容', () => {
    const html = renderPasswordGate('zh-CN')
    expect(html).not.toContain('data-pow')
    expect(html).not.toContain('name="pass"')
    expect(html).not.toContain('lvSha256Hex')
  })

  it('needPass：data-pow 表单 + 隐藏字段 + 说明 + 脚本（中英文）', () => {
    const zh = renderPasswordGate('zh-CN', { needPass: true })
    expect(zh).toContain('data-pow="1"')
    expect(zh).toContain('<input type="hidden" name="pass" value="">')
    expect(zh).toContain('安全校验')
    expect(zh).toContain('lvSha256Hex')
    expect(zh).toMatch(/data-pow-working="[^"]+"/)
    expect(zh).toMatch(/data-pow-failed="[^"]+"/)
    // 不能出现内联事件属性（分享页 CSP：script-src-attr 'none'）
    expect(zh).not.toMatch(/\son[a-z]+=/i)

    const en = renderPasswordGate('en-US', { needPass: true })
    expect(en).toContain('security check')
  })
})
