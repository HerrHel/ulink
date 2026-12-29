/**
 * importPreview.ts — 导入前预览的请求通道：导入流程提问，弹窗回答。
 * 首屏会引用本文件（决定要不要挂弹窗），只放状态。
 */
import { shallowRef } from 'vue'
import type { ImportPreview } from '../composables/domain/importPreview.js'

/** folders：按文件夹分类，子文件夹转成标签；merged：子文件夹并入上一层分类；flat：都放进未分类 */
export type FolderMode = 'folders' | 'merged' | 'flat'
export interface RestoreRef { table: 'bookmarks' | 'sibling_groups' | 'categories' | 'custom_attributes'; id: string }

export interface PreviewRequest {
  /** 文件名或来源名 */
  title: string
  /** 来源文件带文件夹时，让用户在预览里选怎么分类 */
  folders?: string[]
  /** 第一层以下的子文件夹名；有才给「转成标签」的选项 */
  subfolders?: string[]
  note?: string
  /** 上次确认时数据已经变了 */
  changed?: boolean
  purgeUnchecked?: boolean
  /** 没拉到云端最新数据 */
  offline?: boolean
  /** 加密内容怎么处理的说明 */
  secretLines?: string[]
  describe: (mode: FolderMode) => ImportPreview
}

export interface PreviewAnswer {
  folderMode: FolderMode
  /** 重新拉取云端后再给一次清单 */
  retry?: boolean
  restore: RestoreRef[]
  /** 用户看到的那份清单的指纹 */
  signature: string
}

export const previewRequest = shallowRef<(PreviewRequest & { resolve: (a: PreviewAnswer | null) => void }) | null>(null)

export interface SecretRequest {
  /** password：本机已开加密；enable：本机没开，问是否开启 */
  kind: 'password' | 'enable'
  /** 密码对返回 true */
  verify: (password: string) => Promise<boolean>
}
export type SecretAnswer = 'ok' | 'skip' | 'cancel'

export const secretRequest = shallowRef<(SecretRequest & { resolve: (a: SecretAnswer) => void }) | null>(null)

export function askImportSecret(req: SecretRequest): Promise<SecretAnswer> {
  secretRequest.value?.resolve('cancel')
  return new Promise(done => {
    secretRequest.value = { ...req, resolve: answer => { secretRequest.value = null; done(answer) } }
  })
}

/** 取消返回 null；同时只保留一个请求 */
export function askImportPreview(req: PreviewRequest): Promise<PreviewAnswer | null> {
  previewRequest.value?.resolve(null)
  return new Promise(done => {
    previewRequest.value = { ...req, resolve: answer => { previewRequest.value = null; done(answer) } }
  })
}
