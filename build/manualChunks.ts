/**
 * 手动分包（2026-12-01 从 vite.config.ts 原样迁出，分组逻辑逐字未改）。
 *
 * 改分组会改变 chunk 文件名与首屏 modulepreload 集合 → 同步检查 build/bundle-budget.json
 * （chunk 预算按「去掉 hash 的 chunk 名」匹配，改名后旧预算条目会被报告为「未匹配」）。
 */
export function manualChunks(id: string): string | undefined {
  if (id.includes('node_modules')) {
    // TipTap 核心（必需）
    if (id.includes('node_modules/@tiptap/core') ||
        id.includes('node_modules/@tiptap/pm') ||
        id.includes('node_modules/@tiptap/starter-kit')) {
      return 'tiptap-core'
    }

    // TipTap 扩展（可延迟加载）
    if (id.includes('node_modules/@tiptap/extension-')) {
      return 'tiptap-extensions'
    }

    // ProseMirror（TipTap 底层依赖）
    if (id.includes('node_modules/prosemirror-')) {
      return 'prosemirror'
    }

    // Dexie IndexedDB 封装
    if (id.includes('node_modules/dexie/')) {
      return 'dexie'
    }

    // DOMPurify HTML 净化
    if (id.includes('node_modules/dompurify/')) {
      return 'dompurify'
    }

    // fuse.js 模糊搜索（独立 chunk，按需加载）
    if (id.includes('node_modules/fuse.js/')) {
      return 'fuse'
    }

    // pinyin-pro 拼音匹配（独立 chunk，按需加载）
    if (id.includes('node_modules/pinyin-pro/')) {
      return 'pinyin-pro'
    }

    // Vue 核心
    if (id.includes('node_modules/vue/') ||
        id.includes('node_modules/@vue/') ||
        id.includes('node_modules/pinia/')) {
      return 'vue-vendor'
    }

    // CloudBase SDK（首屏必需，独立 chunk 便于长期缓存）
    if (id.includes('node_modules/@cloudbase/')) {
      return 'cloudbase'
    }

    // 其他第三方库不再兜底合并成单个 'vendor'：
    // 兜底会把只被懒加载模块使用的依赖（lamejs 音频编码、qrcode 收银台等）
    // 一起塞进首屏包。交给打包器按实际引用关系就近放置。
    return undefined
  }

  // 首屏共享的检索/AI 基础小模块合成一个分包（2026-12-01）：
  // search.ts（data 分包）→ semanticSearch → evolvingGraph / knowledge，slim → crypto，
  // 这些模块同时被懒加载的 localRAG / searchCore 引擎分包引用，任其自动拆分会在首屏多出
  // crypto / knowledge / text 三个共享分包（首屏请求 29 → 31，顶到预算线）。合并后与改造前持平。
  // knowledge 数据已按消费方拆到 lib/ai/knowledge/（同日）：目录整体仍归 core-shared，
  // 否则各数据表会被打进 app 分包（实测 app 102KB → 107KB 超预算）。
  const norm = id.replace(/\\/g, '/')
  if (
    norm.endsWith('/src/crypto.ts') ||
    // 主页和私密同步共用同一个小型 Web Locks 封装。
    norm.endsWith('/src/lib/withLock.ts') ||
    norm.endsWith('/src/lib/ai/knowledge.ts') ||
    norm.includes('/src/lib/ai/knowledge/') ||
    norm.endsWith('/src/lib/ai/secretFilter.ts') ||
    norm.endsWith('/src/lib/searchCore/text.ts') ||
    // 扩展纯协议层：首屏（useExtPanel）与多个懒加载扩展子分包共用，归入 core-shared 避免拆出微小 chunk。
    norm.endsWith('/src/lib/extPanel.ts')
  ) {
    return 'core-shared'
  }
  return undefined
}
