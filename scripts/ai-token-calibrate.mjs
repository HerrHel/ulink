/**
 * ai-token-calibrate.mjs — 用 MiMo 真实 prompt_tokens 标定 tokenAudit 的估算系数（手动运行，会产生少量计费）
 *
 * 步骤：
 *   1. AI_AUDIT_DUMP=<文件> npx vitest run src/__tests__/ai-eval/tokenAudit.test.ts  （导出真实组装的请求体）
 *   2. node scripts/ai-token-calibrate.mjs <文件>
 * 密钥：读环境变量 LLM_API_KEY，缺省读 .env.local（不打印、不落盘）。
 * 每段只发 1 条极短 user 消息 + max_tokens=1，读 usage.prompt_tokens 后做差分。
 */
import fs from 'node:fs'

const file = process.argv[2]
if (!file) { console.error('用法：node scripts/ai-token-calibrate.mjs <dump.json>'); process.exit(2) }
const dump = JSON.parse(fs.readFileSync(file, 'utf8'))
let key = process.env.LLM_API_KEY || process.env.MIMO_API_KEY || ''
if (!key && fs.existsSync('.env.local')) {
  const m = fs.readFileSync('.env.local', 'utf8').match(/^(?:LLM|MIMO)_API_KEY=(.*)$/m)
  key = m ? m[1].trim().replace(/^"|"$/g, '') : ''
}
if (!key) { console.error('缺少 LLM_API_KEY'); process.exit(2) }
const BASE = (process.env.LLM_BASE_URL || 'https://api.xiaomimimo.com/v1').replace(/\/+$/, '')

async function promptTokens(body) {
  const r = await fetch(BASE + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'mimo-v2.6-flash', max_tokens: 1, stream: false, thinking: { type: 'disabled' }, ...body }),
  })
  const j = await r.json()
  if (!j.usage) throw new Error(JSON.stringify(j).slice(0, 200))
  return j.usage.prompt_tokens
}
const CJK_RE = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/g
const est = (s) => { const c = (s.match(CJK_RE) || []).length; return Math.round(c * 0.76 + (s.length - c) * 0.36) }

const u = [{ role: 'user', content: 'hi' }]
const base = await promptTokens({ messages: u })
const rows = []
const sysTok = (await promptTokens({ messages: [{ role: 'system', content: dump.system }, ...u] })) - base
rows.push(['对话 system prompt', dump.system.length, sysTok, est(dump.system)])
const withTools = await promptTokens({ messages: [{ role: 'system', content: dump.system }, ...u], tools: dump.tools })
rows.push(['工具定义（tools 参数）', JSON.stringify(dump.tools).length, withTools - base - sysTok, est(JSON.stringify(dump.tools))])
const intakeTok = (await promptTokens({ messages: [{ role: 'user', content: dump.intake }] }))
rows.push(['预填 prompt', dump.intake.length, intakeTok, est(dump.intake)])
const inboxTok = await promptTokens({ messages: dump.inbox })
const inboxText = dump.inbox.map((m) => m.content).join('')
rows.push(['整理未分类 80 条', inboxText.length, inboxTok, est(inboxText)])
console.log('段落 | 字符 | MiMo 实测 tokens | 估算 tokens | 误差')
for (const [n, c, real, e] of rows) console.log(`${n} | ${c} | ${real} | ${e} | ${(((e - real) / real) * 100).toFixed(1)}%`)
