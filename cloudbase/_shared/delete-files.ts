/**
 * delete-files — 分批删除云存储文件（真源，派生到 account / maintenance）
 *
 * deleteFile 单次最多 50 个，超出整批失败；失败时 SDK 不抛错，只返回 { code, message }。
 * 某批失败不影响后面的批次；超过 deadline 就停，剩下的由每日 maintenance 补删。
 */
const BATCH = 50

interface FileResult { code?: string | number; status?: string }
interface DeleteResponse { code?: string; message?: string; fileList?: FileResult[]; data?: { fileList?: FileResult[] } }
export interface FileDeleter { deleteFile(input: { fileList: string[] }): Promise<DeleteResponse | undefined> }

const succeeded = (f: FileResult) => !!f && (f.code === 0 || f.code === '0' || f.code === 'SUCCESS' || f.status === 'ok')

export async function deleteFiles(
  app: FileDeleter, fileList: readonly string[], deadline = Infinity,
): Promise<{ deleted: number; error: string | null }> {
  let deleted = 0
  let error: string | null = null
  for (let i = 0; i < fileList.length && Date.now() < deadline; i += BATCH) {
    try {
      const r = await app.deleteFile({ fileList: fileList.slice(i, i + BATCH) })
      if (r?.code) error = `${r.code}: ${r.message || ''}`
      deleted += (r?.fileList || r?.data?.fileList || []).filter(succeeded).length
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
    }
  }
  return { deleted, error }
}
