/**
 * secretFilter.ts — AI 提示词与上下文防敏感数据泄露过滤脱敏器
 *
 * 职责：
 * 在用户书签数据（标题、网址、附注 notes、标签）组装进大模型提示词之前，
 * 自动识别并脱敏高危机密信息（如私钥、API Key、Bearer Token、带密码的 URL、密码键值对等），
 * 防范机密凭证被发送至第三方大模型或存储于大模型供应商服务器（对齐 OWASP LLM02 敏感信息泄露防范）。
 */

/** 1. PEM / RSA / SSH 私钥块 */
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g

/** 2. 常见 AI/云服务 API Key 格式 */
// OpenAI / DeepSeek / Mistral / Anthropic / 等: sk-...
const SK_KEY_RE = /\b(sk-[a-zA-Z0-9_-]{20,})\b/g
// GitHub Personal Access Token: ghp_..., gho_..., etc.
const GH_TOKEN_RE = /\b(gh[pousr]_[a-zA-Z0-9]{36,})\b/g
// AWS Access Key ID: AKIA...
const AWS_KEY_RE = /\b(AKIA[0-9A-Z]{16})\b/g
// Slack Tokens: xoxb-..., xoxp-..., etc.
const SLACK_TOKEN_RE = /\b(xox[baprs]-[0-9a-zA-Z]{10,48})\b/g
// Google API Key: AIza + 35 位（2026-11-29 golden 评测发现漏网：地图 / Gemini key 原样外发）
const GOOGLE_KEY_RE = /\b(AIza[0-9A-Za-z_-]{35})(?![0-9A-Za-z_-])/g
// 腾讯云 SecretId（AKID…）/ 阿里云 AccessKey ID（LTAI…）
const CN_CLOUD_KEY_RE = /\b((?:AKID|LTAI)[0-9A-Za-z]{12,40})\b/g
// JWT (三段 base64 且以 eyJ 开头)
const JWT_TOKEN_RE = /\b(eyJ[a-zA-Z0-9_-]{10,}\.eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,})\b/g

/** 3. Bearer 授权头形式 */
const BEARER_RE = /\b(Bearer\s+)[a-zA-Z0-9_\-.~+/=]{16,}\b/gi

/** 4. URL 中的 HTTP Basic Auth 凭证 (http://user:password@...) */
const URL_BASIC_AUTH_RE = /(https?:\/\/[^:@\s]+):([^:@\s]+)@/g

/** 5. 与链专属 24 位主密码恢复密钥 (XXXX-XXXX-XXXX-XXXX-XXXX-XXXX) */
const RECOVERY_KEY_RE = /\b[A-Za-z0-9]{4}(?:-[A-Za-z0-9]{4}){5}\b/g

/** 6. E2E 三段式密文 (salt.iv.ciphertext 或 salt:iv:ciphertext) */
const CIPHERTEXT_RE = /\b[A-Za-z0-9+/=]{44}[.:][A-Za-z0-9+/=]{16}[.:][A-Za-z0-9+/=]{24,}\b/g

/** 7. 键值对型凭证 (如 "password: 123456", "token=abcdef", "密码：xxxx", "api_key: xxx") */
const KV_SECRET_RE = /(?:(^|[\s,;；，\n(（])(password|passwd|pwd|secret|api_?key|auth_?token|access_?token|client_?secret|密码|口令|密钥)\s*[:：=]\s*)([^\s,;；，\n)）]+)/gi

/**
 * 对任意文本执行敏感凭证模式脱敏过滤。
 * 纯函数无副作用，命中模式即替换为 [REDACTED]，保留上下文语义结构。
 */
export function redactSensitivePatterns(text: string): string {
  if (!text) return ''

  let out = text
    .replace(PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(URL_BASIC_AUTH_RE, '$1:[REDACTED]@')
    .replace(BEARER_RE, '$1[REDACTED]')
    .replace(SK_KEY_RE, '[REDACTED_API_KEY]')
    .replace(GH_TOKEN_RE, '[REDACTED_TOKEN]')
    .replace(AWS_KEY_RE, '[REDACTED_KEY]')
    .replace(GOOGLE_KEY_RE, '[REDACTED_API_KEY]')
    .replace(CN_CLOUD_KEY_RE, '[REDACTED_KEY]')
    .replace(SLACK_TOKEN_RE, '[REDACTED_TOKEN]')
    .replace(JWT_TOKEN_RE, '[REDACTED_JWT]')
    .replace(RECOVERY_KEY_RE, '[REDACTED_RECOVERY_KEY]')
    .replace(CIPHERTEXT_RE, '[REDACTED_CIPHERTEXT]')
    .replace(KV_SECRET_RE, (_match, prefix, key) => `${prefix}${key}: [REDACTED]`)

  return out
}
