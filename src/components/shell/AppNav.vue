<template>
  <nav
    ref="navRef"
    class="icon-rail"
    :class="{ open: uiStore.panels.rail, 'is-pill-ready': pillReady }"
    :aria-label="t('nav.rail')"
  >
    <!-- 选中态滑块：整条导航只有这一块背景，切换时滑过去而不是各自亮灭 -->
    <span v-if="pillVisible" class="rail-active-pill" :style="pillStyle" aria-hidden="true"></span>
    <div class="rail-logo">
      <BrandLogo :size="22" />
      <span class="rail-logo-text" :data-space="uiStore.curSpace">{{ isVault ? t('nav.vaultSpace') : t('nav.brand') }}</span>
    </div>
    <!-- AI 工作台顶层专属入口（由设置项 aiRailEnabled 控制，可自由隐藏） -->
    <div v-if="uiStore.aiRailEnabled && !shareMode" class="rail-top-nav">
      <button
        class="rail-item rail-item-ai"
        :class="{ active: uiStore.activeView === 'ai' }"
        data-testid="rail-item-ai"
        @click="selectAiView"
        :title="t('nav.aiChatDesc')"
      >
        <span aria-hidden="true" v-html="I.assistant"></span>
        {{ t('nav.aiChat') }}
      </button>
    </div>
    <div class="rail-section-header">
      <span class="rail-section-label">{{ t('nav.categories') }}</span>
      <button
        v-if="!shareMode"
        class="rail-section-action-btn"
        id="btnManageCats"
        data-testid="btn-manage-cats"
        @click="openCatModalNav"
        :title="t('nav.manageCategories')"
        :aria-label="t('nav.manageCategories')"
      >
        <span aria-hidden="true" v-html="I.settings"></span>
      </button>
    </div>
    <div class="rail-nav" id="railNav">
      <!-- Phase 2: Vue 模板渲染替代 innerHTML -->
      <button
        v-for="cat in categories"
        :key="cat.id"
        class="rail-item"
        :class="{ active: uiStore.activeView === 'bookmarks' && curCat === cat.id }"
        :data-cat-id="cat.id"
        :draggable="cat.id !== CAT_ALL"
        :title="getCatDisplayName(cat)"
        @click="selectCat(cat.id)"
      >
        <span v-html="getCategoryIcon(cat.icon)"></span>
        {{ getCatDisplayName(cat) }}
        <span class="rail-count">{{ cardCounts[cat.id] || 0 }}</span>
      </button>
    </div>
    <div class="rail-bottom">
      <button v-if="isVault" class="rail-item" data-testid="btnBackToMain" @click="onBackToMain">
        <span aria-hidden="true" v-html="I.back"></span>
        {{ t('nav.backToMain') }}
      </button>


      <button
        type="button"
        class="rail-item rail-feedback-btn"
        data-testid="rail-feedback-btn"
        @click="onFeedbackClick"
        :title="t('nav.messages')"
        :aria-label="messages.hasUnread ? t('nav.messagesUnread') : t('nav.messages')"
      >
        <span aria-hidden="true" v-html="I.feedback"></span>
        {{ t('nav.messages') }}
        <i v-if="messages.hasUnread" class="rail-unread-dot" data-testid="rail-unread-dot" aria-hidden="true"></i>
      </button>

      <!-- 专属账户底座 -->
      <div
        ref="railUserRef"
        class="rail-user"
        :class="{ logged: auth.isLoggedIn, unlogged: !auth.isLoggedIn }"
        data-testid="rail-user-card"
        @click="onUserClick"
        :title="auth.isLoggedIn ? (auth.userEmail || t('nav.loggedIn')) : guestTitle"
        :aria-label="auth.isLoggedIn ? (auth.userEmail || t('nav.loggedIn')) : guestTitle"
        :aria-busy="auth.isRestoring"
        :aria-disabled="auth.isRestoring"
        role="button"
        tabindex="0"
        @keydown.enter="onUserClick"
        @keydown.space.prevent="onUserClick"
      >
        <div class="rail-user-avatar">
          <template v-if="auth.isLoggedIn">
            <span v-if="customAvatarEmoji" class="rail-user-emoji">{{ customAvatarEmoji }}</span>
            <span v-else class="rail-user-initial">{{ userInitial }}</span>
            <span class="rail-user-dot" :class="syncState.dotClass"></span>
          </template>
          <template v-else>
            <span class="rail-user-cloud-icon" aria-hidden="true" v-html="I.cloud"></span>
          </template>
        </div>
        <div class="rail-user-meta">
          <span class="rail-user-title">{{ auth.isLoggedIn ? (auth.displayName || userDisplay) : guestTitle }}</span>
          <span class="rail-user-sub">{{ auth.isLoggedIn ? syncState.label : t(auth.isRestoring ? 'nav.restoringSubtitle' : 'nav.loginSubtitle') }}</span>
        </div>
      </div>
    </div>
  </nav>
</template>
<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useUserPopoverStore } from '../../stores/overlay.js'
import { useMessagesStore } from '../../stores/messages.js'
import { useVault } from '../../composables/domain/useVault.js'
import { openCatModal } from '../../composables/ui/useUI.js'
import { I, getCategoryIcon } from '../../config/icons.js'
import BrandLogo from '../ui/BrandLogo.vue'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'
import { useAuth } from '../../composables/domain/useAuth.js'
import { useSyncState } from '../../composables/ui/useSyncStatus.js'
import { t } from '../../i18n/index.js'
import { pushNavState } from '../../composables/interaction/useKeyboardOps.js'
import { catLabel } from '../../utils.js'
import { isThreePartCipher } from '../../crypto.js'

const dataStore = useDataStore()
const uiStore = useUIStore()
const userPopover = useUserPopoverStore()
const vault = useVault()
const auth = useAuth()
const syncState = useSyncState()
const railUserRef = ref<HTMLElement | null>(null)

/* ── 选中态滑块：量出当前条目，把位置写进 transform ────────────────────
 * 坐标用「内容坐标系」（rect 差值 + 容器 scrollTop），这样导航自身滚动时
 * 滑块跟着内容走，不需要监听 scroll。
 */
const navRef = ref<HTMLElement | null>(null)
const pillVisible = ref(false)
const pillReady = ref(false)
const pillStyle = ref<Record<string, string>>({})
let resizeObserver: ResizeObserver | null = null

function syncPill() {
  const nav = navRef.value
  if (!nav) {
    pillVisible.value = false
    return
  }
  const active = nav.querySelector<HTMLElement>('.rail-item.active')
  if (!active) {
    pillVisible.value = false
    return
  }
  const navRect = nav.getBoundingClientRect()
  const itemRect = active.getBoundingClientRect()
  pillStyle.value = {
    opacity: '1',
    width: `${itemRect.width}px`,
    height: `${itemRect.height}px`,
    transform: `translate3d(${itemRect.left - navRect.left}px, ${itemRect.top - navRect.top + nav.scrollTop}px, 0)`,
  }
  pillVisible.value = true
}

onMounted(() => {
  // 先量位置、再开过渡：两步都在首帧绘制前完成，所以不会从 (0,0) 飞过来
  syncPill()
  pillReady.value = true
  if (typeof ResizeObserver !== 'undefined' && navRef.value) {
    resizeObserver = new ResizeObserver(() => syncPill())
    resizeObserver.observe(navRef.value)
    // 窗口跨过「只剩图标」断点时，条目高度有 0.2s 过渡：只盯侧栏本身会量到过渡前的位置，
    // 高亮就停在错的行上。分类列表会随每行一起变高变矮，盯住它就能一直量到过渡结束。
    const list = navRef.value.querySelector('.rail-nav')
    if (list) resizeObserver.observe(list)
  }
  // 字体/图标异步就绪后条目宽度会变，而容器尺寸不变 → ResizeObserver 不触发，
  // 滑块会按加载前的旧宽度停着。字体就绪后补测一次（审计 #29）；
  // 环境无 document.fonts 时退化为下一帧补测。
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    void document.fonts.ready.then(() => syncPill())
  } else if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => syncPill())
  }
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
})

// 分享只读态：隐藏「管理分类」等写类入口（点分类/切走即退出分享，见 share store 的 watch）
const shareMode = computed(() => uiStore.shareMode)

// 当前是否在私密空间（数据集）；入口/返回按钮与 logo 切换依此
const isVault = computed(() => uiStore.curSpace === 'vault')

// B-11：按 order 升序渲染，pull 后字段已更新但数组位置可能仍是本地旧序。
// 置顶护栏：全部/未分类是虚拟分类，恒排最前，不参与 order 排序——云端存量
// order 可能是 B-12 修复前的毫秒戳（超界），pull assign 直接覆盖本地 0/1 会让
// 这两项穿插进真实分类之间；渲染层置顶后 order 数据异常不再影响显示顺序。
const categories = computed(() => {
  const all = dataStore.categories
  const virtual = all.filter(c => !c.deletedAt && (c.id === CAT_ALL || c.id === CAT_UNCATEGORIZED))
  const rest = all
    .filter(c => !c.deletedAt && c.id !== CAT_ALL && c.id !== CAT_UNCATEGORIZED)
  const restSorted = rest.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  return [...virtual, ...restSorted]
})
function getCatDisplayName(cat: { id: string; name: string }): string {
  const dt = catLabel(cat)
  if (dt) return dt
  if (typeof cat.name === 'string' && isThreePartCipher(cat.name)) return '••••••'
  return cat.name || ''
}

const curCat = computed(() => uiStore.curCat)
const cardCounts = computed(() => dataStore.cardCounts)

const customAvatarEmoji = computed(() => {
  return auth.avatar || ''
})

const userInitial = computed(() => {
  const name = auth.displayName || auth.userEmail
  if (!name) return 'U'
  return name.charAt(0).toUpperCase()
})

const guestTitle = computed(() => t(auth.isRestoring ? 'nav.restoringTitle' : 'nav.loginTitle'))

const userDisplay = computed(() => {
  if (!auth.userEmail) return ''
  return auth.userEmail.split('@')[0]
})

function selectAiView() {
  if (uiStore.activeView === 'ai') {
    uiStore.triggerAiNewChat()
  } else {
    uiStore.switchToAiView(false)
  }
}

function selectCat(id: string) {
  uiStore.switchToBookmarksView(id)
  uiStore.focusedGroupId = null
}

/** 退出私密空间：锁保险柜并切回主页数据集 */
async function onBackToMain() {
  vault.lockVault()
  await dataStore.switchSpace('main')
}

function onUserClick() {
  // 恢复中不弹登录框：弹着会挡住会话恢复后的自动同步
  if (auth.isRestoring) return
  if (!auth.isLoggedIn) {
    auth.authModalOpen = true
    if (uiStore.isMobile) {
      uiStore.panels.rail = false
    }
  } else {
    const rect = railUserRef.value?.getBoundingClientRect()
    userPopover.toggle(rect)
  }
}



function openCatModalNav() { openCatModal() }

const messages = useMessagesStore()
function onFeedbackClick() {
  if (!uiStore.overlays.messages) pushNavState()
  uiStore.overlays.messages = true
  if (uiStore.isMobile) {
    uiStore.panels.rail = false
  }
}

// 视图切换、分类切换、分类增删排序、窄屏抽屉开合、数据空间切换后都要重新对位。
// curSpace（审计 #29）：切私密空间会换一组入口，条目高/位置都变，此前漏在依赖外，
// 滑块会停在旧条目的几何上。
const catKey = computed(() => categories.value.map((c) => c.id).join('|'))
watch(
  () => [uiStore.activeView, uiStore.curCat, uiStore.curSpace, catKey.value, shareMode.value, uiStore.aiRailEnabled, uiStore.panels.rail],
  () => nextTick(syncPill),
)
</script>