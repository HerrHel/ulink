/**
 * universalAgent.ts — ULink 全能管家操作中枢 (Universal Agent Executive Core)
 *
 * 赋予 AI Agent 完备的全端操作能力（用户能做到的任何事，AI 管家都能代办）：
 * 1. 分类管理 (manage_categories): create, rename, delete, restore, update_color, update_icon
 * 2. 标签属性 (manage_tags): create, rename, delete, restore
 * 3. 书签治理 (manage_bookmarks): add, update, move, delete, restore, set_parent, remove_parent, toggle_pin
 * 4. 工作台装配 (manage_workspaces): create, rename, delete, restore, add_bookmarks, remove_bookmarks, update_notes
 * 5. 偏好调度 (manage_settings): toggle_theme, change_view, navigate, empty_trash, export_data
 *
 * 核心设计契约：
 * - 每一个写操作均无缝接入本地撤销事务栈（siteUndoStack），支持随时对话撤销与 ToastWithUndo；
 * - 纯端侧响应，安全合规，实时更新 Pinia Store 并保存至本地 IndexedDB/LocalStorage；
 * - 输出温润、清晰的管家式自然语言汇报与操作结果反馈。
/**
 * universalAgent.ts — ULink 全能管家操作中枢 (Universal Agent Executive Core)
 *
 * 赋予 AI Agent 完备的全端操作能力（用户能做到的任何事，AI 管家都能代办）：
 * 1. 分类管理 (manage_categories): create, rename, delete, restore, update_color, update_icon
 * 2. 标签属性 (manage_tags): create, rename, delete, restore
 * 3. 书签治理 (manage_bookmarks): add, update, move, delete, restore, set_parent, remove_parent, toggle_pin
 * 4. 工作台装配 (manage_workspaces): create, rename, delete, restore, add_bookmarks, remove_bookmarks, update_notes
 * 5. 偏好调度 (manage_settings): toggle_theme, change_view, navigate, empty_trash, export_data
 *
 * 核心设计契约：
 * - 每一个写操作均无缝接入本地撤销事务栈（siteUndoStack），支持随时对话撤销与 ToastWithUndo；
 * - 纯端侧响应，安全合规，实时更新 Pinia Store 并保存至本地 IndexedDB/LocalStorage；
 * - 输出温润、清晰的管家式自然语言汇报与操作结果反馈。
 *
 * 2026-12-01 拆分：实现按领域位于 ./agent/（shared / categories / tags / bookmarks / workspaces / settings），
 * 本文件只做统一导出，保持 useAiChatAgent 与测试的导入路径（含 vi.mock 目标）不变。
 */
export type { AgentExecutionContext, AgentExecutionResult } from './agent/shared.js'
export * from './agent/categories.js'
export * from './agent/tags.js'
export * from './agent/bookmarks.js'
export * from './agent/workspaces.js'
export * from './agent/settings.js'
