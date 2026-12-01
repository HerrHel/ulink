import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * 构建期报告的落盘目录。故意放在 node_modules/.cache 下：
 * - 不进 dist（不会被部署、不进 SW precache）；
 * - 已被 .gitignore 的 node_modules/ 覆盖，不会误提交；
 * - CI 里可作为 artifact 上传排查。
 */
export const REPORT_DIR = join(process.cwd(), 'node_modules', '.cache', 'ulink-build');

/** 写一份 JSON 报告，返回相对仓库根的路径（供日志打印）。写失败不阻断构建。 */
export function writeBuildReport(name: string, data: unknown): string {
  const file = join(REPORT_DIR, name);
  try {
    mkdirSync(REPORT_DIR, { recursive: true });
    writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  } catch (e) {
    console.warn(`[build-report] 写入 ${file} 失败：${(e as Error).message}`);
  }
  return relative(process.cwd(), file).replace(/\\/g, '/');
}
