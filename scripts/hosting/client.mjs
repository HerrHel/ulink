/**
 * 静态托管存储桶的公共访问代码：换临时密钥、取桶信息、带重试的 COS 调用。
 * 供 upload-hosting-assets.mjs（发布）与 prune-hosting-assets.mjs（清理）共用。
 */
import CloudBase from '@cloudbase/manager-node'
import COS from 'cos-nodejs-sdk-v5'

/** 与 CLI 相同：用 CloudBase API Key 换临时密钥 */
async function exchangeCredential({ apiKey, envId, region }) {
  const res = await fetch(`https://${envId}.${region}.tcb-api.tencentcloudapi.com/capi/credential`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ env: envId }),
  })
  const body = await res.json()
  const d = body?.data
  if (body?.code !== 0 || !d?.TmpSecretId || !d?.TmpSecretKey || !d?.Token) {
    throw new Error(`API Key 换取临时密钥失败：${body?.message || body?.msg || res.status}`)
  }
  return { secretId: d.TmpSecretId, secretKey: d.TmpSecretKey, token: d.Token }
}

/** 带重试的调用（网络抖动时最多 5 次，间隔递增） */
export async function withRetry(label, fn, { times = 5, delayMs = 2000 } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await fn()
    } catch (e) {
      if (i >= times) throw e
      console.warn(`${label} 失败（第 ${i} 次），重试：${e?.message || e?.code || e}`)
      await new Promise((r) => setTimeout(r, delayMs * i))
    }
  }
}

/** 打开静态托管的存储桶；base 是桶内路径前缀（通常为空），call 是 Promise 化的 COS 方法 */
export async function openHostingBucket({ apiKey, envId, region: apiRegion = 'ap-shanghai' }) {
  const cred = await withRetry('换取临时密钥', () => exchangeCredential({ apiKey, envId, region: apiRegion }))
  const manager = new CloudBase({ ...cred, envId })
  const { bucket, region, basePath } = await withRetry('取托管桶信息', () => manager.hosting.getHostingBucket())
  const cos = new COS({
    SecretId: cred.secretId,
    SecretKey: cred.secretKey,
    SecurityToken: cred.token,
    Timeout: 60_000,
  })
  const call = (method, params) =>
    new Promise((resolve, reject) =>
      cos[method]({ Bucket: bucket, Region: region, ...params }, (err, data) => (err ? reject(err) : resolve(data))),
    )
  return { bucket, region, base: (basePath || '').replace(/^\/+|\/+$/g, ''), call }
}
