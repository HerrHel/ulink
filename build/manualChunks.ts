/**
 * 手动分包（2026-12-01 从 vite.config.ts 原样迁出，分组逻辑逐字未改）。
 *
 * 改分组会改变 chunk 文件名与首屏 modulepreload 集合 → 同步检查 build/bundle-budget.json
 * （chunk 预算按「去掉 hash 的 chunk 名」匹配，改名后旧预算条目会被报告为「未匹配」）。
 */
export function manualChunks(id: string): string | undefined {
  if (id.endsWith('/src/lib/pinyin.ts')) return 'pinyin-pro'
  if (id.includes('node_modules')) {
    // TipTap 核心（必需）
    if (id.includes('node_modules/@tiptap/core') ||
        id.includes('node_modules/@tiptap/pm') ||
        id.includes('node_modules/@tiptap/starter-kit')) {
      return 'tiptap-core'
    }

    // TipTap 扩展（可延迟加载）
    if (/node_modules\/@tiptap\/extension(?:-|s\/)/.test(id)) {
      return 'tiptap-extensions'
    }

    // ProseMirror（TipTap 底层依赖）
    // 非递归分组时必须一起收纳底层依赖，否则会从 GroupEditor 反向导入
    // OrderedMap 等，冷启动时可能在模块初始化前读取 OrderedMap.empty。
    if (/node_modules\/(?:prosemirror-|(?:orderedmap|rope-sequence|w3c-keyname)\/)/.test(id)) {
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

    // CloudBase SDK 不单独分组（2026-12-22 起懒加载）：跟着唯一引用者 src/lib/cloudbaseSdk.ts 打成一个
    // 分包，弱网重试换地址时才能整包重新下载（见 lib/cloudbase.ts 的 importSdkOnce）。

    // 其他第三方库不再兜底合并成单个 'vendor'：
    // 兜底会把只被懒加载模块使用的依赖（lamejs 音频编码、qrcode 收银台等）
    // 一起塞进首屏包。交给打包器按实际引用关系就近放置。
    return undefined
  }

  // 首屏共享的检索/AI 基础小模块合成一个分包（2026-12-01）：
  // search.ts（data 分包）→ semanticSearch → evolvingGraph / knowledge，slim → crypto，
  // 这些模块同时被懒加载的 localRAG / searchCore 引擎分包引用，任其自动拆分会在首屏多出
  // crypto / knowledge / text 三个共享分包（首屏请求 29 → 31，顶到预算线）。合并后与改造前持平。
  // 知识表只留 domainSets（registrableDomain 首屏要用）；其余数据表的使用方自 2026-12-22 起
  // 全部懒加载，归进来反而会把它们拖回首屏。
  const norm = id.replace(/\\/g, '/')
  // 同时使用的轻量模块共享下载，避免高 RTT 下为几百字节再排一次队。
  if (/\/src\/(?:lib|stores)\/toast\.ts$/.test(norm)) return 'toast'
  if (norm.endsWith('/src/lib/e2eFields.ts')) return 'core-shared'
  if (norm.endsWith('/src/lib/pow.ts')) return 'auth'
  // 搜索 Worker 不可用时两种索引同时加载，复用同一份依赖和压缩字典。
  if (/\/src\/lib\/searchCore\/(?:hybridIndex|tagGraph|ragIndex)\.ts$/.test(norm)) return 'search-index'
  // 弹窗共用的小型表单工具，避免每个工具都产生独立请求。
  if (/\/src\/(?:composables\/ui\/useMaskClose|components\/modals\/validatePwResetInput)\.ts$/.test(norm)) return 'form-utils'
  // 同一操作流程中的小型异步视图共用依赖，避免为每个弹窗单独生成加载清单。
  if (/\/components\/modals\/(?:E2E\w+|Vault\w+|SetPassword)Modal\.vue/.test(norm)) return 'security-dialogs'
  // 与弹窗同包：弹窗开着时改密 / 重置所需代码必定已下载，断网也不会卡住
  if (/\/src\/(?:composables\/domain\/e2eKeyOps|lib\/masterRecovery)\.ts$/.test(norm)) return 'security-dialogs'
  if (/\/components\/modals\/(?:Category|Attribute|GroupEdit|Choice|Confirm)Modal\.vue/.test(norm)) return 'edit-dialogs'
  if (/\/components\/(?:overlays\/(?:ContextMenu|ActionSheet|AddPopover|BatchPopover|AttrDropdown)|shell\/Batch(?:Bar|Bottom))\.vue/.test(norm)) return 'action-menus'
  // 只依赖 Vue/Pinia 的首屏状态与本地存储封装，保持独立于业务数据和异步面板。
  if (/\/src\/stores\/(undo|e2e|vault|sync|storage|vaultHistory|extPanel|overlay|attrDropdown|contextMenu)\.ts$/.test(norm) || norm.endsWith('/src/composables/domain/e2eCipher.ts')) return 'base-stores'
  if (
    norm.endsWith('/src/crypto.ts') ||
    // 主页和私密同步共用同一个小型 Web Locks 封装。
    norm.endsWith('/src/lib/withLock.ts') ||
    // 这些轻量工具已在首屏静态依赖中，合并避免各占一个请求。
    norm.endsWith('/src/lib/storageSafe.ts') ||
    norm.endsWith('/src/lib/collectSubIds.ts') ||
    norm.endsWith('/src/lib/clone.ts') ||
    norm.endsWith('/src/lib/secureContext.ts') ||
    norm.endsWith('/src/lib/dataReady.ts') ||
    norm.endsWith('/src/lib/ai/urlGuard.ts') ||
    norm.endsWith('/src/lib/bookmarkDefaults.ts') ||
    norm.endsWith('/src/lib/newId.ts') ||
    // 组笔记卡片对齐与字段指纹：数据层和同步共用，放进同步包会与数据分包互相引用
    norm.endsWith('/src/lib/groupCards.ts') ||
    norm.endsWith('/src/lib/fieldBase.ts') ||
    // 同步的纯映射表与在途 id 记录：首屏同步与懒加载面板共用，单独成包各占一个首屏请求
    norm.endsWith('/src/composables/domain/syncMappingTables.ts') ||
    norm.endsWith('/src/composables/domain/syncPending.ts') ||
    // 首屏登录状态与懒加载 SDK 共用；单独成包会多一个首屏请求
    norm.endsWith('/src/lib/cbCredentials.ts') ||
    // 云函数调用封装（不含 SDK）：首屏与多个懒加载分包共用，拆出去会多一个首屏请求，
    // 且弱网下它没下载到首屏就起不来；SDK 本体仍由它动态加载
    norm.endsWith('/src/lib/cloudbase.ts') ||
    norm.endsWith('/src/lib/chunkLoadRecovery.ts') ||
    norm.endsWith('/src/lib/ai/knowledge/domainSets.ts') ||
    norm.endsWith('/src/lib/ai/secretFilter.ts') ||
    norm.endsWith('/src/lib/searchCore/text.ts') ||
    // 扩展纯协议层：首屏（useExtPanel）与多个懒加载扩展子分包共用，归入 core-shared 避免拆出微小 chunk。
    norm.endsWith('/src/lib/extPanel.ts') ||
    // 主密码与私密空间的基础件：首屏的数据层、锁定状态与懒加载弹窗共用，单独成包会多出 5 个首屏请求
    /\/src\/lib\/(?:masterKey|vaultCrypto|vaultKeyRing|privateSpace|autoLock|syncResolvedConflicts|ai\/aiEnabled)\.ts$/.test(norm) ||
    // 纯函数，首屏「分享到与链」与新建书签都要同步用到
    norm.endsWith('/src/lib/sharedLink.ts')
  ) {
    return 'core-shared'
  }
  // 登录态相关的小模块都在首屏静态依赖里：合成一个包，少几个首屏请求，压缩也更好
  if (/\/src\/(?:stores\/auth|lib\/(?:authDriver|abuseGate)|composables\/domain\/useAuth)\.ts$/.test(norm)) return 'auth'
  // 书签与笔记操作：首屏卡片和后加载的浮层、弹窗都要用；不归组会按引用关系拆成多个零碎首屏分包
  if (/\/src\/(?:stores\/actionSheet|composables\/(?:domain\/(?:useBookmark|useGroup|syncShare)|ui\/(?:useUI|useIconPreview)|interaction\/navState)|lib\/(?:samePage|bookmarkDedup|editor|ai\/styleSamples))\.ts$/.test(norm)) return 'bookmark-core'
  // 同步编排与推拉链都在首屏静态依赖里：合成一个包，既不并进 app 主分包，也不拆出多个首屏请求
  if (/\/src\/composables\/domain\/(?:sync(?:Busy|Push|Pull|Dedup|Circuit|LocalMerge|MergeCore|PortCore|RemotePort(?:\.cloudbase)?)|useCloudSync|useSync(?:Realtime|Mapping|History|Conflict)|masterCanary)\.ts$/.test(norm)) return 'sync-core'
  return undefined
}
