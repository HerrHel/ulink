/**
 * 测试用 ChatStream controller：全部成员给安全的空实现（vi.fn 便于断言调用），
 * 按需用 overrides 覆盖查询函数返回值或命令桩。
 */
import { vi } from 'vitest'
import {
  createChatStreamController,
  type ChatStreamController,
  type ChatStreamControllerSource,
} from '../../components/chat/chatStreamController.js'

export function makeTestStreamController(
  overrides: Partial<ChatStreamControllerSource> = {},
): ChatStreamController {
  const source: ChatStreamControllerSource = {
    formatReasoningSec: () => '',
    getCleanCopyText: (s?: string) => s || '',
    getTurnSegments: () => [],
    getTurnAttachedCards: () => [],
    getAttachedNotes: () => [],
    hasUnaddedInTurn: () => false,
    getCardCandidateList: () => [],
    getSelectedCandidateCount: () => 0,
    isAllCandidatesSelected: () => false,
    isCandidateSelected: () => false,
    formatDomain: () => '',
    getActionCardNavTarget: () => null,
    quickFill: vi.fn(),
    copyMessage: vi.fn(),
    revokeUserMessage: vi.fn(),
    addAllInTurn: vi.fn(),
    handleAppendToNote: vi.fn(),
    handleReplaceNote: vi.fn(),
    handleSaveAsNewNote: vi.fn(),
    handleLocateCard: vi.fn(),
    toggleSelectAllCandidates: vi.fn(),
    toggleCandidateSelection: vi.fn(),
    handleActionCardClick: vi.fn(),
    navigateToActionTarget: vi.fn(),
    toggleDiffItemSelection: vi.fn(),
    toggleSelectAllDiffItems: vi.fn(),
    runSingleDagStep: vi.fn(),
    resubmitQuery: vi.fn(),
    ...overrides,
  }
  return createChatStreamController(source)
}
