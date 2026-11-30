/**
 * pow.worker.ts — PoW 解题 Web Worker
 *
 * 匿名通行证（src/lib/abuseGate.ts）在高负载时难度会升到 19~21 bit（百万次哈希量级），
 * 放主线程会让界面卡顿数秒，所以在独立线程里算。算法与 src/lib/pow.ts 同一份实现。
 */
import { solvePow } from './pow.js'

export interface PowWorkerRequest {
  id: string
  challenge: string
  difficulty: number
  maxIters: number
}

export interface PowWorkerResponse {
  id: string
  nonce: string | null
}

self.onmessage = async (e: MessageEvent<PowWorkerRequest>) => {
  const { id, challenge, difficulty, maxIters } = e.data
  let nonce: string | null = null
  try {
    nonce = await solvePow(challenge, difficulty, maxIters)
  } catch {
    nonce = null
  }
  ;(self as unknown as Worker).postMessage({ id, nonce } satisfies PowWorkerResponse)
}
