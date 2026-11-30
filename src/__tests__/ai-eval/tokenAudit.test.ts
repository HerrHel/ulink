/**
 * tokenAudit.test.ts — 三条 AI 主链路的上下文预算守卫（零网络，默认套件常跑）
 *
 * - 预算断言：防 2026-11-29 瘦身成果回退（工具定义 / 固定规则 / 系统提示词总长）。
 * - `npm run test:ai-audit`：AI_AUDIT_OUT=<文件> 写出分段表；AI_AUDIT_DUMP=<文件> 导出真实请求体，
 *   再用 `node scripts/ai-token-calibrate.mjs <文件>` 打 MiMo 读实测 prompt_tokens。
 * 审计结论见 docs/AI_TOKEN_AUDIT.md。
 */
import { describe, it, expect } from 'vitest'
import { writeFileSync } from 'node:fs'
import { auditChat, auditIntake, auditInbox, auditIntakePrompt, buildAuditLibrary, buildChatContext, formatAudit } from './tokenAudit.js'
import { buildUlinkSystemPrompt, fitSystemPromptBudget, MAX_SYSTEM_PROMPT_CHARS } from '../../lib/ai/mimoPrompt.js'
import { ULINK_AGENT_TOOLS } from '../../lib/ai/tools.js'
import { buildLlmClassifyMessages } from '../../lib/ai/inboxLlmClassify.js'
import { buildMiMoChatRequestBody } from '../../lib/ai/mimoStream.js'
import type { Category, CustomAttribute } from '../../types.js'

/** 设了 AI_AUDIT_OUT（文件路径）就把分段表写出去，供文档与前后对比 */
const OUT = process.env.AI_AUDIT_OUT

describe('AI 上下文 token 审计', () => {
  const lib = buildAuditLibrary()

  it('分段表可生成（AI_AUDIT_OUT 时写出）', () => {
    const rows = [
      auditChat(lib, '推荐几个好用的免费图标素材网站'),
      auditChat(lib, '帮我把书签数据导出备份'),
      auditIntake(lib),
      auditInbox(lib, 40),
      auditInbox(lib, 80),
    ]
    if (OUT) writeFileSync(OUT, rows.map(formatAudit).join('\n') + '\n', 'utf8')
    expect(rows.every((r) => r.totalTokens > 0)).toBe(true)
  })

  // 标定用：把真实组装出的请求体写出去，交给 scripts/ai-token-calibrate.mjs 打 MiMo 读 prompt_tokens
  it.skipIf(!process.env.AI_AUDIT_DUMP)('导出请求体（标定 token 估算用）', () => {
    const q = '推荐几个好用的免费图标素材网站'
    const { contextSlice, profilePrompt } = buildChatContext(lib, q)
    const system = buildUlinkSystemPrompt({ categories: lib.categories, customAttributes: lib.attributes, contextSlice, profilePrompt })
    const intake = auditIntakePrompt(lib)
    const inbox = buildLlmClassifyMessages(lib.bookmarks.slice(0, 80), lib.categories, true).messages
    writeFileSync(process.env.AI_AUDIT_DUMP!, JSON.stringify({ system, query: q, tools: ULINK_AGENT_TOOLS, intake, inbox }), 'utf8')
  })
})

describe('瘦身预算守卫（防回退）', () => {
  const lib = buildAuditLibrary()
  it('工具定义 ≤ 6500 字符（瘦身前 9115，MiMo 实测 3733 → 2427 tokens）', () => {
    expect(JSON.stringify(ULINK_AGENT_TOOLS).length).toBeLessThanOrEqual(6500)
    // 已下线 / 重复工具不得回到 schema（每次请求都要整份发送）
    const names = ULINK_AGENT_TOOLS.map((t) => t.function.name)
    for (const gone of ['deep_read_video', 'toggle_theme', 'change_view']) expect(names).not.toContain(gone)
    // reason 参数执行层从不读取，只拖慢出字
    expect(JSON.stringify(ULINK_AGENT_TOOLS)).not.toContain('"reason"')
  })

  it('固定规则：中文 ≤ 1500、英文 ≤ 2700 字符（英文旧稿 4521 字，单独就超 mimo-guard 上限）', () => {
    const zh = buildUlinkSystemPrompt({ categories: [], customAttributes: [], isZh: true })
    const en = buildUlinkSystemPrompt({ categories: [], customAttributes: [], isZh: false })
    expect(zh.length).toBeLessThanOrEqual(1500)
    expect(en.length).toBeLessThanOrEqual(2700)
  })

  it('最坏情况（60 分类 / 60 标签 / RAG 2200 / 偏好 550 / 习惯 / 心智 / 未打标 15）压进预算后 ≤ 3800 字', () => {
    const cats: Category[] = Array.from({ length: 80 }, (_, i) => ({ id: `c${i}`, name: `很长的分类名称第${i}号`, icon: '', color: '', order: i }))
    const attrs: CustomAttribute[] = Array.from({ length: 80 }, (_, i) => ({ id: `a${i}`, name: `标签属性${i}`, type: 'boolean' }))
    const rag = '【全库关联知识参考】:\n' + Array.from({ length: 12 }, (_, i) => `• [书签] 站点${i} (https://example${i}.com/very/long/path) [分类: 开发工具]\n  内容: ${'很长的备注内容'.repeat(10)}`).join('\n')
    for (const isZh of [true, false]) {
      const opts = {
        categories: cats,
        customAttributes: attrs,
        isZh,
        contextSlice: {
          retrievedVaultKnowledge: rag.slice(0, 2200),
          mentalModelPrompt: '【用户隐式心智模型】\n' + '画像'.repeat(120),
          habitPrompt: '【用户习惯】\n- ' + '习惯'.repeat(200),
          untaggedBookmarks: Array.from({ length: 15 }, (_, i) => ({ title: `未打标书签${i}`.repeat(3), url: `https://u${i}.example.com` })),
        },
        profilePrompt: '【用户个人记忆】:\n' + Array.from({ length: 10 }, (_, i) => `- [记住] 第${i}条偏好写得比较长一些`).join('\n'),
      }
      const fitted = fitSystemPromptBudget(opts)
      const sys = buildUlinkSystemPrompt({ ...opts, contextSlice: fitted.contextSlice, profilePrompt: fitted.profilePrompt })
      expect(sys.length, isZh ? 'zh' : 'en').toBeLessThanOrEqual(MAX_SYSTEM_PROMPT_CHARS)
      // 先裁 RAG，用户亲自写下的偏好最后才动
      expect(fitted.trimmed[0]).toBe('vault_rag')
      // 请求组装层用的是压过预算的同一份
      const body = buildMiMoChatRequestBody('你好', { ...opts }, 'mimo-v2.6-flash')
      expect(String(body.messages[0].content).length).toBeLessThanOrEqual(MAX_SYSTEM_PROMPT_CHARS)
    }
  })

  it('预算内不裁剪（典型用户请求原样发出）', () => {
    const { contextSlice, profilePrompt } = buildChatContext(lib, '推荐几个好用的免费图标素材网站')
    const fitted = fitSystemPromptBudget({ categories: lib.categories, customAttributes: lib.attributes, contextSlice, profilePrompt })
    expect(fitted.trimmed).toEqual([])
    expect(fitted.contextSlice.retrievedVaultKnowledge).toBe(contextSlice.retrievedVaultKnowledge)
  })
})
