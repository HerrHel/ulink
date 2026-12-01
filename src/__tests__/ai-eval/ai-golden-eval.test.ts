/**
 * ai-golden-eval.test.ts — 真模型 golden 回归评测（手动触发，不进默认 CI）
 *
 * 目的：提示词 / 检索 / 工具 schema 的改动后，用固定输入打真实 MiMo，比对关键要素
 * （非全文），防止「结构断言全绿但真实模型答非所问」的假闭环回归；同时出分组分数与
 * token / 延迟统计，供 Prompt 改动做前后对比。
 *
 * 运行：`npm run test:ai-eval`（走 vitest.ai-eval.config.ts，自动注入 AI_EVAL_REQUIRE=1）。
 * 默认 `npm run test` 下真模型部分整体跳过（不产生网络调用与费用）。
 *
 * 两种通道（请求体都由生产函数 buildMiMoChatRequestBody / buildLlmClassifyMessages /
 * buildIntakePrompt 组装，与线上逐字一致）：
 *   - AI_EVAL_TOKEN：CloudBase access token → 打线上 `${VITE_CLOUDBASE_FN_BASE}/mimo-chat`
 *     （含真实 mimo-guard、计费；智能预填用例无此通道，会如实 FAIL）
 *   - 否则直连 MiMo（密钥取 AI_EVAL_MIMO_KEY / MIMO_API_KEY / .env.local 的 MIMO_API_KEY）：
 *     发送前在本地跑同一份 mimo-guard（validateChatBody），线上会 413 的请求在这里同样判 FAIL。
 * 缺凭据时如实 FAIL 并给出指引，绝不静默跳过（防假绿）。
 *
 * 报告：AI_EVAL_REPORT=<路径.json> 时写出逐条结果、分组得分、token 与延迟汇总。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { getMiMoConfig, buildMiMoChatRequestBody, DEFAULT_MIMO_MODEL } from '../../lib/ai/mimoStream.js'
import { ULINK_AGENT_TOOLS } from '../../lib/ai/tools.js'
import { buildLlmClassifyMessages, parseLlmClassifyReply } from '../../lib/ai/inboxLlmClassify.js'
import { buildIntakePrompt, buildIntakeChoiceClauses, resolveIntakeChoices } from '../../../functions/api/extract-metadata.js'
import { validateChatBody } from '../../../cloudbase/_shared/mimo-guard.js'
import {
  GOLDEN_CASES, checkGoldenExpectation, hasAnyExpectation, scoreClassification,
  type GoldenCase, type GoldenReply, type GoldenSuite,
} from './goldenCases.js'
import { buildAuditLibrary, buildChatContext } from './tokenAudit.js'

const ENABLED = !!process.env.AI_EVAL_REQUIRE

/** 与生产同一个 HTTP 函数网关；允许 AI_EVAL_FN_BASE 覆盖（联调自测用） */
export function evalFnUrl(): string {
  const base =
    (import.meta.env.VITE_CLOUDBASE_FN_BASE as string | undefined) ||
    process.env.AI_EVAL_FN_BASE ||
    'https://ulink.ren'
  return `${String(base).replace(/\/+$/, '')}/mimo-chat`
}

/** 单条用例最大尝试次数：首跑失败再复跑一次区分采样波动与真实回归（两次全败才判 FAIL） */
const MAX_ATTEMPTS = 2
const MIMO_BASE = (process.env.MIMO_BASE_URL || 'https://api.xiaomimimo.com/v1').replace(/\/+$/, '')

function readDirectKey(): string {
  const env = process.env.AI_EVAL_MIMO_KEY || process.env.MIMO_API_KEY
  if (env) return env.trim()
  if (existsSync('.env.local')) {
    const m = readFileSync('.env.local', 'utf8').match(/^MIMO_API_KEY=(.*)$/m)
    if (m) return m[1].trim().replace(/^"|"$/g, '')
  }
  return ''
}

interface Usage { promptTokens: number; completionTokens: number; reasoningTokens: number; ms: number }
interface CallResult { message: { content?: string; tool_calls?: any[] }; usage: Usage }

interface Transport { mode: 'cloud' | 'direct'; token: string; key: string }

/** 发一次非流式请求；cloud 走线上 mimo-chat，direct 先过本地 mimo-guard 再直连 */
async function send(body: Record<string, any>, t: Transport, opts?: { skipGuard?: boolean }): Promise<CallResult> {
  if (t.mode === 'direct' && !opts?.skipGuard) {
    const guard = validateChatBody(body, { defaultModel: DEFAULT_MIMO_MODEL, allowedModels: [] })
    if (!guard.ok) throw new GuardRejected(`生产 mimo-guard 会拒收（${guard.status}：${guard.error}）`)
  }
  const t0 = Date.now()
  const res = await fetch(t.mode === 'cloud' ? evalFnUrl() : `${MIMO_BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t.mode === 'cloud' ? t.token : t.key}` },
    body: JSON.stringify({ ...body, stream: false }),
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    if (res.status === 413) throw new GuardRejected(`线上 mimo-guard 拒收（413）：${errText.slice(0, 120)}`)
    throw new Error(`请求失败 (${res.status}): ${errText.slice(0, 300)}`)
  }
  const json = await res.json()
  const message = json?.choices?.[0]?.message
  if (!message) throw new Error(`响应缺少 choices[0].message：${JSON.stringify(json).slice(0, 300)}`)
  const u = json.usage || {}
  return {
    message,
    usage: {
      promptTokens: u.prompt_tokens || 0,
      completionTokens: u.completion_tokens || 0,
      reasoningTokens: u.completion_tokens_details?.reasoning_tokens || 0,
      ms: Date.now() - t0,
    },
  }
}

class GuardRejected extends Error {}

/** 对话用例：与生产同一组装函数 */
function buildChatBody(c: GoldenCase): Record<string, any> {
  const model = getMiMoConfig().model
  if (c.library) {
    const lib = buildAuditLibrary()
    const lastUser = [...(c.history || [])].reverse().find((m) => m.role === 'user')
    const ragQuery = c.query || (typeof lastUser?.content === 'string' ? lastUser.content : '')
    const ctx = buildChatContext(lib, ragQuery, c.isZh !== false)
    return buildMiMoChatRequestBody(c.query, {
      categories: lib.categories,
      customAttributes: lib.attributes,
      isZh: c.isZh !== false,
      history: c.history,
      contextSlice: { ...ctx.contextSlice, ...(c.contextSlice || {}) },
      profilePrompt: c.profilePrompt ?? ctx.profilePrompt,
    }, model)
  }
  return buildMiMoChatRequestBody(c.query, {
    categories: c.categories || [],
    customAttributes: c.customAttributes || [],
    isZh: c.isZh !== false,
    history: c.history,
    contextSlice: c.contextSlice,
    profilePrompt: c.profilePrompt,
  }, model)
}

interface CaseOutcome { failures: string[]; usage: Usage; requests: number; detail?: string }

const sumUsage = (a: Usage, b: Usage): Usage => ({
  promptTokens: a.promptTokens + b.promptTokens,
  completionTokens: a.completionTokens + b.completionTokens,
  reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  ms: a.ms + b.ms,
})
const ZERO: Usage = { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, ms: 0 }

async function runChatCase(c: GoldenCase, t: Transport): Promise<CaseOutcome> {
  const body = buildChatBody(c)
  const raw = JSON.stringify(body)
  const leaks = (c.requestMustNotContain || []).filter((s) => raw.includes(s))
  if (leaks.length) return { failures: leaks.map((s) => `请求体含未脱敏原文「${s.slice(0, 12)}…」`), usage: ZERO, requests: 0 }
  const { message, usage } = await send(body, t)
  const toolCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls.map((tc: { function?: { name?: string; arguments?: string } }) => {
        let args: Record<string, any> = {}
        try { args = JSON.parse(tc?.function?.arguments || '{}') } catch { /* 参数解析失败按空参数比对 */ }
        return { name: tc?.function?.name || '', arguments: args }
      })
    : []
  const reply: GoldenReply = { content: String(message.content || ''), toolCalls }
  const failures = checkGoldenExpectation(reply, c.expect, { categories: c.categories, attributes: c.customAttributes })
  const calls = toolCalls.map((x) => `${x.name}(${JSON.stringify(x.arguments).slice(0, 80)})`).join(' ')
  return { failures, usage, requests: 1, detail: `${calls} | ${reply.content.slice(0, 160).replace(/\s+/g, ' ')}` }
}

async function runInboxCase(c: GoldenCase, t: Transport): Promise<CaseOutcome> {
  const lib = buildAuditLibrary()
  const items = (c.items || []).map((it, i) => ({ id: `eval_${i}`, title: it.title, url: it.url }))
  const { messages, sendable, byName } = buildLlmClassifyMessages(items, lib.categories, c.isZh !== false)
  const body = { model: getMiMoConfig().model, messages, temperature: 0.1 }
  const { message, usage } = await send(body, t)
  const idToName = new Map(lib.categories.map((x) => [x.id, x.name]))
  const got = new Map<string, string>()
  for (const { i, c: name } of parseLlmClassifyReply(String(message.content || ''))) {
    const target = sendable[i - 1]
    const catId = name ? byName.get(name.toLowerCase()) : undefined
    if (target && catId) got.set(target.id, idToName.get(catId) || '')
  }
  const { accuracy, errors } = scoreClassification(c.items || [], items.map((it) => got.get(it.id)))
  const min = c.minAccuracy ?? 0.85
  const failures = accuracy >= min ? [] : [`准确率 ${(accuracy * 100).toFixed(0)}% < ${(min * 100).toFixed(0)}%：${errors.join('；')}`]
  return { failures, usage, requests: 1, detail: `accuracy=${accuracy.toFixed(2)} ${errors.join('；')}` }
}

async function runIntakeCase(c: GoldenCase, t: Transport): Promise<CaseOutcome> {
  if (t.mode !== 'direct') return { failures: ['智能预填用例需直连密钥（AI_EVAL_MIMO_KEY / MIMO_API_KEY）'], usage: ZERO, requests: 0 }
  const lib = buildAuditLibrary()
  // 与 extract-metadata 同一份选项清单与解析（生产真源）
  const { attrClause, catClause, catIds, attrIds } = buildIntakeChoiceClauses(lib.categories, lib.attributes)
  const idToName = new Map(lib.categories.map((x) => [x.id, x.name]))
  const predicted: string[] = []
  const titles: string[] = []
  let usage = ZERO
  for (const it of c.items || []) {
    const prompt = buildIntakePrompt({ url: it.url || '', title: it.title, attrClause, catClause })
    // 与 extract-metadata 线上调用同参数（直连上游，不经 mimo-guard）
    const r = await send({ model: 'mimo-v2.6-flash', messages: [{ role: 'user', content: prompt }], temperature: 0.4, max_tokens: 300, thinking: { type: 'disabled' } }, t, { skipGuard: true })
    usage = sumUsage(usage, r.usage)
    let parsed: any = null
    try {
      parsed = JSON.parse(String(r.message.content || '').trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim())
    } catch { /* 非法 JSON：线上同样判 AI 失败 */ }
    const choice = resolveIntakeChoices(parsed, catIds, attrIds)
    predicted.push(choice.categoryId ? idToName.get(choice.categoryId) || '' : '')
    titles.push(parsed?.title || '(解析失败)')
  }
  const { accuracy, errors } = scoreClassification(c.items || [], predicted)
  const min = c.minAccuracy ?? 0.85
  const failures = accuracy >= min ? [] : [`准确率 ${(accuracy * 100).toFixed(0)}% < ${(min * 100).toFixed(0)}%：${errors.join('；')}`]
  return { failures, usage, requests: (c.items || []).length, detail: `titles=${titles.join(' / ')} ${errors.join('；')}` }
}

async function runCase(c: GoldenCase, t: Transport): Promise<CaseOutcome> {
  if (c.kind === 'inbox') return runInboxCase(c, t)
  if (c.kind === 'intake') return runIntakeCase(c, t)
  return runChatCase(c, t)
}

/**
 * #55（审计 2026-11-14）：「golden expectation 可解析性」做成不受 AI_EVAL_REQUIRE 门控的结构性
 * 检查，纳入默认 `npm run test`：零网络、零凭据、零费用，挡住配置写错导致真模型评测永远失败、
 * 而默认套件全绿却无人发现的假绿。真模型调用由下方 describe.skipIf 门控，绝不在 CI 跑。
 */
describe('真模型评测通道与生产一致（零网络）', () => {
  it('打 CloudBase 同域 mimo-chat，不再指向 Supabase /functions/v1/', () => {
    const url = evalFnUrl()
    expect(url).toMatch(/\/mimo-chat$/)
    expect(url).not.toMatch(/\/functions\/v1\//)
  })

  it('对话用例请求体由生产 buildMiMoChatRequestBody 组装（含 tools 与 system）', () => {
    const body = buildChatBody(GOLDEN_CASES[0])
    expect(body.messages[0].role).toBe('system')
    expect(body.tools).toBe(ULINK_AGENT_TOOLS)
  })
})

describe('golden expectation 结构性校验（默认套件常跑，零网络）', () => {
  const toolNames = new Set(ULINK_AGENT_TOOLS.map((t) => t.function.name))

  it('每条用例 id 唯一、note 非空，对话用例有提问或续轮历史', () => {
    const ids = GOLDEN_CASES.map((c) => c.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const c of GOLDEN_CASES) {
      expect(c.id.trim(), '用例 id 不能为空').not.toBe('')
      expect(c.note.trim(), `用例 ${c.id} 的 note 不能为空`).not.toBe('')
      expect(!!c.query.trim() || !!c.history?.length, `用例 ${c.id} 既无 query 也无 history`).toBe(true)
    }
  })

  it('对话用例至少含一项有效判据；归类用例有条目', () => {
    for (const c of GOLDEN_CASES) {
      if (c.kind === 'inbox' || c.kind === 'intake') {
        expect(c.items?.length, `用例 ${c.id} 缺归类条目`).toBeGreaterThan(0)
        continue
      }
      expect(hasAnyExpectation(c.expect), `用例 ${c.id} 缺少关键要素期望（空期望会恒真通过）`).toBe(true)
      for (const key of ['allOf', 'anyOf', 'anyOfUnlessToolCall', 'noneOf', 'noneOfExact', 'forbidToolCalls', 'anyToolCall'] as const) {
        const arr = c.expect[key]
        if (arr === undefined) continue
        expect(Array.isArray(arr), `用例 ${c.id} 的 ${key} 必须是数组`).toBe(true)
        for (const item of arr) {
          expect(typeof item, `用例 ${c.id} 的 ${key} 元素必须是字符串`).toBe('string')
          expect((item as string).trim(), `用例 ${c.id} 的 ${key} 元素不能为空串`).not.toBe('')
        }
      }
    }
  })

  it('期望的工具名必须真实存在（真跑才可能命中；forbid 允许已下线工具）', () => {
    for (const c of GOLDEN_CASES) {
      // anyToolCall 是「任一」：至少一个存在即可
      if (c.expect.anyToolCall?.length) {
        expect(c.expect.anyToolCall.some((s) => toolNames.has(s.split(':')[0])), `用例 ${c.id} 的 anyToolCall 全不存在`).toBe(true)
      }
      for (const n of [c.expect.expectToolCall, c.expect.toolArg?.tool].filter(Boolean) as string[]) {
        expect(toolNames.has(n), `用例 ${c.id} 期望的工具 ${n} 不在 ULINK_AGENT_TOOLS 中`).toBe(true)
      }
    }
  })

  it('每条对话期望对「空回复」有区分度（空回复必至少 1 条失败）', () => {
    for (const c of GOLDEN_CASES) {
      if (c.kind === 'inbox' || c.kind === 'intake') continue
      const failures = checkGoldenExpectation({ content: '', toolCalls: [] }, c.expect, {
        categories: c.categories,
        attributes: c.customAttributes,
      })
      expect(failures.length, `用例 ${c.id} 的期望对空回复无区分度（恒真）`).toBeGreaterThan(0)
    }
  })
})

interface ReportRow {
  id: string
  suite: GoldenSuite
  note: string
  passAt1: boolean
  pass: boolean
  attempts: number
  failures: string[]
  usage: Usage
  requests: number
  detail?: string
}
const report: ReportRow[] = []

describe.skipIf(!ENABLED)('AI 真模型 golden 回归评测（手动门控）', () => {
  let transport: Transport = { mode: 'direct', token: '', key: '' }

  beforeAll(() => {
    const token = process.env.AI_EVAL_TOKEN || ''
    const key = readDirectKey()
    if (!token && !key) {
      throw new Error(
        '缺少凭据：设置 AI_EVAL_TOKEN（CloudBase access token，打线上 mimo-chat），' +
          '或 AI_EVAL_MIMO_KEY / MIMO_API_KEY（直连 MiMo，本地复跑 mimo-guard）。评测不会静默跳过。',
      )
    }
    transport = token ? { mode: 'cloud', token, key } : { mode: 'direct', token: '', key }
  }, 60000)

  afterAll(() => {
    const out = process.env.AI_EVAL_REPORT
    if (!out || report.length === 0) return
    const suites = [...new Set(report.map((r) => r.suite))]
    const bySuite = Object.fromEntries(suites.map((s) => {
      const rows = report.filter((r) => r.suite === s)
      return [s, {
        cases: rows.length,
        passAt1: rows.filter((r) => r.passAt1).length,
        pass: rows.filter((r) => r.pass).length,
      }]
    }))
    const total = report.reduce((u, r) => sumUsage(u, r.usage), ZERO)
    writeFileSync(out, JSON.stringify({
      at: new Date().toISOString(),
      transport: transport.mode,
      model: getMiMoConfig().model,
      score: { cases: report.length, passAt1: report.filter((r) => r.passAt1).length, pass: report.filter((r) => r.pass).length },
      bySuite,
      usage: { ...total, requests: report.reduce((n, r) => n + r.requests, 0) },
      rows: report,
    }, null, 2), 'utf8')
  })

  for (const c of GOLDEN_CASES) {
    it(
      `[${c.suite}] ${c.id} — ${c.note}`,
      async () => {
        const attemptFailures: string[][] = []
        let usage = ZERO
        let requests = 0
        let detail = ''
        let passAt1 = false
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
          let outcome: CaseOutcome
          try {
            outcome = await runCase(c, transport)
          } catch (e) {
            // 请求体超出生产 guard：确定性失败，复跑无意义
            if (e instanceof GuardRejected) {
              attemptFailures.push([e.message])
              break
            }
            throw e
          }
          usage = sumUsage(usage, outcome.usage)
          requests += outcome.requests
          detail = outcome.detail || ''
          if (outcome.failures.length === 0) {
            if (attempt === 1) passAt1 = true
            report.push({ id: c.id, suite: c.suite, note: c.note, passAt1, pass: true, attempts: attempt, failures: attemptFailures.flat(), usage, requests, detail })
            return
          }
          attemptFailures.push(outcome.failures)
          console.warn(`[ai-eval] ${c.id} 第 ${attempt} 次未达关键要素：${outcome.failures.join('；')}`)
        }
        report.push({ id: c.id, suite: c.suite, note: c.note, passAt1: false, pass: false, attempts: attemptFailures.length, failures: attemptFailures.flat(), usage, requests, detail })
        // 两次全败才判 FAIL（区分采样波动与真实回归），报告如实列出每次的缺失要素
        const text = attemptFailures.map((f, i) => `第 ${i + 1} 次：${f.join('；')}`).join('\n')
        expect.fail(`用例 ${c.id}（${c.note}）关键要素未达标：\n${text}`)
      },
      240000,
    )
  }
})
