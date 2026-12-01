import type { Plugin } from 'vite';
import { execSync } from 'node:child_process';

/* ── 构建元数据（配置加载时求值一次） ──
 * __BUILD_TIME__ 只反映「构建时刻」，无法跨环境比对；补上 git 提交号后，
 * 线上 /version.json 与本地 `git rev-parse HEAD` 可直接判定是否同一版本。
 * git 不可用（如浅包/无 git 环境）时全部降级为 unknown，不阻断构建。 */
function gitValue(args: string): string {
  try {
    return execSync(`git ${args}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '';
  }
}

export interface BuildMeta {
  version: string;
  commit: string;
  commitShort: string;
  commitTime: string;
  branch: string;
  buildTime: string;
}

/** 构建元数据：vite.config.ts 加载时调用一次，define 与 /version.json 共用同一份（时间戳不会两处不一致） */
export function createBuildMeta(version: string): BuildMeta {
  const commit = gitValue('rev-parse HEAD') || 'unknown';
  return {
    version,
    commit,
    commitShort: commit === 'unknown' ? 'unknown' : commit.slice(0, 7),
    commitTime: gitValue('log -1 --format=%cI') || '',
    branch: gitValue('rev-parse --abbrev-ref HEAD') || 'unknown',
    buildTime: new Date().toISOString(),
  };
}

/**
 * 构建信息端点：产物根目录写入 /version.json。
 * 线上自检：`npm run check:prod`（对比线上 commit 与本地 HEAD），
 * 或直接 `curl https://ulink.ren/version.json`。
 * 注意：该文件不进入 workbox precache（globPatterns 只含 js/css/svg/woff2，见 build/pwa.ts），
 * 因此始终走网络，不会被 PWA 缓存成旧值。
 * ⚠️ 字段名与顺序是 check:prod（scripts/check-prod-version.mjs）的契约，勿改。
 */
export function buildInfoPlugin(meta: BuildMeta): Plugin {
  const payload = JSON.stringify(
    {
      version: meta.version,
      commit: meta.commit,
      commitShort: meta.commitShort,
      commitTime: meta.commitTime,
      branch: meta.branch,
      buildTime: meta.buildTime,
    },
    null,
    2
  );
  return {
    name: 'ulink-build-info',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.json', source: payload });
    },
  };
}
