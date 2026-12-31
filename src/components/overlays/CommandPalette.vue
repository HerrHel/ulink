<template>
  <div class="cmd-mask" :class="{ open: visible }" @mousedown="onMaskMouseDown" @click="onMaskClick">
    <div class="cmd-palette">
      <div class="cmd-input-wrap">
        <span class="cmd-icon" aria-hidden="true" v-html="I.search"></span>
        <input class="cmd-input" data-testid="lv-cmd-input" v-model="query" :placeholder="t('cmd.placeholder')"
               :aria-label="t('cmd.placeholder')" ref="inputRef" @keydown="onKeydown" @input="onInput">
        <kbd class="cmd-kbd">Esc</kbd>
      </div>
      <div class="cmd-results" v-if="filtered.length">
        <template v-for="(section, si) in grouped" :key="si">
          <div class="cmd-section-title" v-if="section.label">{{ section.label }}</div>
          <div v-for="(item, idx) in section.items" :key="item.id"
               class="cmd-item" :class="{ active: offsetAt[si] + idx === activeIdx }"
               @click="execute(item)" @mouseenter="activeIdx = offsetAt[si] + idx">
            <span class="cmd-item-icon" v-html="item.icon || I.arrow"></span>
            <span class="cmd-item-label">{{ item.label }}</span>
            <span class="cmd-item-hint" v-if="item.hint">{{ item.hint }}</span>
            <kbd class="cmd-item-kbd" v-if="item.shortcut">{{ item.shortcut }}</kbd>
          </div>
        </template>
      </div>
      <div class="cmd-empty" v-else-if="query.trim()">
        {{ t('cmd.noMatch') }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onUnmounted } from 'vue'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { searchWithHighlights } from '../../lib/search.js'
import { _bumpSearchVersionIfDirty } from '../../stores/dataGetters.js'
import { I } from '../../config/icons.js'
import { openBookmark } from '../../composables/domain/useBookmark.js'
import { openBmModal } from '../../composables/domain/useBookmark.js'
import { toggleGroupFocus, createNoteAndFocus } from '../../composables/domain/useGroup.js'
import { useCloudSync } from '../../composables/domain/useCloudSync.js'
import { useAuth } from '../../composables/domain/useAuth.js'
import { toast } from '../../lib/toast.js'
import { pushNavState, claimPaletteHotkey, releasePaletteHotkey } from '../../composables/interaction/useKeyboardOps.js'
import { extractHostname } from './extractHostname.js'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'
import { displayText } from '../../utils.js'
import { isProUser } from '../../composables/domain/useEntitlement.js'
import { t, tN } from '../../i18n/index.js'
import type { SearchResultItem } from '../../lib/search.js'
import { PALETTE_SLASH_CMDS, SLASH_COMMAND_KEYS } from '../../lib/ai/slashCommands.js'

interface CommandItem {
  id: string
  label: string
  icon?: string
  hint?: string
  shortcut?: string
  action: () => void
  section: 'ai' | 'command' | 'group' | 'bookmark'
}

const visible = ref(false)
const query = ref('')
const activeIdx = ref(0)
const inputRef = ref<HTMLInputElement | null>(null)

const ds = useDataStore()
const ui = useUIStore()
const sync = useCloudSync()
const auth = useAuth()

// 命令项随语言切换重建（computed 依赖 locale ref，切换后重新求值）
const commands = computed<CommandItem[]>(() => [
  { id: 'new-bm', label: t('filter.newBookmark'), icon: I.plus, shortcut: 'Ctrl+N', section: 'command', action() { close(); openBmModal() } },
  { id: 'new-group', label: t('filter.newGroup'), icon: I.note, section: 'command', action() { close(); createNoteAndFocus() } },
  { id: 'import', label: t('cmd.importData'), icon: I.import, section: 'command', action() { close(); document.getElementById('importFile')?.click() } },
  { id: 'export', label: t('cmd.exportData'), icon: I.export, section: 'command', action() { close(); pushNavState(); ui.panels.settings = true } },
  { id: 'sync', label: t('cmd.syncCloud'), icon: I.cloud, section: 'command', async action() { close(); if (!auth.isLoggedIn) { toast(t('cmd.loginFirst'), false); auth.authModalOpen = true; return } toast(t('sync.startSync')); await sync.fullSync() } },
  { id: 'trash', label: t('cmd.openTrash'), icon: I.trash, section: 'command', action() { close(); pushNavState(); ui.panels.trash = true } },
  { id: 'settings', label: t('cmd.openSettings'), icon: I.settings, section: 'command', action() { close(); pushNavState(); ui.panels.settings = true } },
  { id: 'shortcuts', label: t('settings.shortcutHelp'), icon: I.search, shortcut: 'Ctrl /', section: 'command', action() { close(); pushNavState(); ui.panels.shortcutHelp = true } },
])

const searchResults = computed<SearchResultItem[]>(() => {
  const q = query.value.trim()
  if (!q) return []
  // 列表没在搜索时没人递增索引版本：刚新增 / 改名的书签在这里会搜不到
  _bumpSearchVersionIfDirty(ds)
  return searchWithHighlights(
    ds.bookmarks,
    ds.siblingGroups,
    q,
    ds.bookmarkMap,
    ds.customAttributes,
    5,
    // 传 _searchVersion 复用 Fuse 基准（旧调用漏传 → 每键击重建）。
    // 全量基准 + 软删过滤推到结果层，与 data.ts / SearchSuggest 共享缓存。
    ds._searchVersion,
    false,
    ui.semanticSearchEnabled && isProUser(),
  ).filter(r => {
    if (r._isGroup) return !ds.groupMap[r.id]?.deletedAt
    return !ds.bookmarkMap[r.id]?.deletedAt
  })
})

const filtered = computed<CommandItem[]>(() => {
  const rawQ = query.value.trim()
  const q = rawQ.toLowerCase()
  if (!rawQ) return commands.value

  const aiItems: CommandItem[] = []
  if (q.startsWith('/')) {
    // 命令表来自单一真源 slashCommands.ts：按 PALETTE_SLASH_CMDS 取子集，i18n 键一并取自该模块
    const slashList = PALETTE_SLASH_CMDS.map((cmd) => {
      const def = SLASH_COMMAND_KEYS.find((k) => k.cmd === cmd)
      return {
        cmd,
        label: t(def?.titleKey ?? ''),
        desc: t(def?.descKey ?? ''),
      }
    })
    const matchedSlash = slashList.filter(
      (s) => s.cmd.includes(q.split(' ')[0]) || q.startsWith(s.cmd),
    )
    for (const s of matchedSlash) {
      aiItems.push({
        id: 'ai-cmd:' + s.cmd,
        label: s.cmd + ' — ' + s.label,
        icon: I.assistant || I.search,
        hint: s.desc,
        section: 'ai',
        action() {
          close()
          ui.openAiAssistant(rawQ.length > s.cmd.length ? rawQ : s.cmd)
        },
      })
    }
  }

  aiItems.push({
    id: 'ai:ask',
    label: t('ai.searchSuggestPrompt', { q: rawQ }),
    icon: I.assistant || I.search,
    hint: t('ai.sidebarTitle'),
    section: 'ai',
    action() {
      close()
      ui.openAiAssistant(rawQ)
    },
  })

  const matchedCmds = commands.value.filter((c) => c.label.toLowerCase().includes(q))
  const matchedGroups: CommandItem[] = searchResults.value
    .filter((r) => r._isGroup)
    .map((r) => ({
      id: 'g:' + r.id,
      label: displayText(r.name) || r._displayTitle || t('cards.unnamedGroup'),
      icon: I.note,
      hint: tN('count.bookmarks', r.bookmarkIds?.length || 0),
      section: 'group' as const,
      action() {
        close()
        toggleGroupFocus(r.id)
      },
    }))
  const matchedBms: CommandItem[] = searchResults.value
    .filter((r) => !r._isGroup)
    .map((r) => ({
      id: 'b:' + r.id,
      label: displayText(r.title) || extractHostname(r.url) || '',
      icon: I.chevron,
      hint: extractHostname(r.url),
      section: 'bookmark' as const,
      action() {
        const bm = ds.bookmarkMap[r.id]
        if (bm) {
          close()
          openBookmark(bm)
        }
      },
    }))
  // 回车执行第一项：自己存的内容排在前面，都没搜到才轮到问 AI；「/」开头是明确要用 AI 指令
  const own = [...matchedBms, ...matchedGroups, ...matchedCmds]
  return q.startsWith('/') ? [...aiItems, ...own] : [...own, ...aiItems]
})

// 键写成字面量：文案按需拆包靠它识别要注入哪些命名空间
const sectionLabels = computed<Record<CommandItem['section'], string>>(() => ({
  ai: t('ai.sidebarTitle'),
  command: t('cmd.sectionCommands'),
  group: t('group.group'),
  bookmark: t('search.bookmarks'),
}))

// 分组顺序直接取自 filtered（同类项在其中必须相邻），否则高亮的那行和回车执行的会对不上
const grouped = computed(() => {
  const sections: { key: CommandItem['section']; label: string; items: CommandItem[] }[] = []
  for (const item of filtered.value) {
    const last = sections[sections.length - 1]
    if (last?.key === item.section) last.items.push(item)
    else sections.push({ key: item.section, label: sectionLabels.value[item.section], items: [item] })
  }
  return sections
})

// 每个 section 的起始扁平偏移；flatIndex(si, idx) = offsetAt[si] + idx，模板 O(1) 替代每行 O(section) 累加
const offsetAt = computed(() => {
  let count = 0
  return grouped.value.map(s => { const base = count; count += s.items.length; return base })
})

function totalItems(): number {
  return grouped.value.reduce((sum, s) => sum + s.items.length, 0)
}

function open() {
  visible.value = true
  query.value = ''
  activeIdx.value = 0
  nextTick(() => inputRef.value?.focus())
}

function close() {
  visible.value = false
  query.value = ''
}
const { onMaskMouseDown, onMaskClick } = useMaskClose(close)

function execute(item: CommandItem) {
  item.action()
}

function onInput() {
  activeIdx.value = 0
}

function scrollActiveIntoView() {
  const activeEl = document.querySelector('.cmd-palette .cmd-item.active') as HTMLElement | null
  activeEl?.scrollIntoView({ block: 'nearest' })
}

function onKeydown(e: KeyboardEvent) {
  // 输入法选词时的回车 / 方向键交还输入法
  if (e.isComposing || e.keyCode === 229) return
  const total = totalItems()
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    activeIdx.value = activeIdx.value < total - 1 ? activeIdx.value + 1 : 0
    nextTick(scrollActiveIntoView)
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    activeIdx.value = activeIdx.value > 0 ? activeIdx.value - 1 : total - 1
    nextTick(scrollActiveIntoView)
  } else if (e.key === 'Tab') {
    const item = filtered.value[activeIdx.value]
    if (item) {
      e.preventDefault()
      if (item.id.startsWith('ai-cmd:')) {
        const cmd = item.id.slice('ai-cmd:'.length)
        query.value = cmd + ' '
      } else if (query.value.startsWith('/')) {
        const match = item.label.match(/^(\/[a-zA-Z0-9_-]+)/)
        if (match) {
          query.value = match[1] + ' '
        }
      } else {
        query.value = item.label
      }
    }
  } else if (e.key === 'Enter') {
    e.preventDefault()
    const item = filtered.value[activeIdx.value]
    if (item) execute(item)
  } else if (e.key === 'Escape') {
    e.preventDefault()
    close()
  }
}

function onGlobalKeydown(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
    e.preventDefault()
    if (visible.value) close()
    else open()
    return
  }
  // A3-008：面板打开时 Esc 全局关闭（失焦输入框后仍可关）
  if (visible.value && e.key === 'Escape') {
    e.preventDefault()
    close()
  }
}

onMounted(() => {
  document.addEventListener('keydown', onGlobalKeydown)
  // 本组件下载完之前按过 Ctrl+K：现在补开
  if (claimPaletteHotkey()) open()
})
onUnmounted(() => {
  document.removeEventListener('keydown', onGlobalKeydown)
  releasePaletteHotkey()
})

defineExpose({ open, close, visible })
</script>
