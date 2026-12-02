import { defineConfig } from 'vitest/config'

/**
 * vitest.db.config.ts — 数据库契约 / RLS 断言集（`npm run test:db`）。
 * PGlite 本地回放 cloudbase/migrations 全部迁移，再以 anon / authenticated / service_role
 * 身份逐条断言权限、RLS、SECURITY DEFINER RPC 契约。与默认单测分离：不进 jsdom、不计覆盖率。
 * 说明见 cloudbase/tests/README.md。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['cloudbase/tests/**/*.test.ts'],
    globalSetup: ['./cloudbase/tests/global-setup.ts'],
    testTimeout: 60000,
    hookTimeout: 120000,
  },
})
