<template>
  <div class="modal-mask" role="dialog" aria-modal="true" :aria-label="modalTitle" :class="{ open: store.modals.share }" @mousedown="onMaskMouseDown" @click="onMaskClick">
    <div class="modal share-modal">
      <div class="modal-head">
        <h2>{{ modalTitle }}</h2>
        <button class="modal-close" @click="onClose" :title="t('common.close')" :aria-label="t('common.close')" v-html="I.close"></button>
      </div>

      <div class="modal-body">
        <!-- 目标信息卡片 -->
        <div class="share-target-preview">
          <div class="share-target-info">
            <div class="share-target-name">{{ targetName }}</div>
            <div class="share-target-meta">{{ targetMetaText }}</div>
          </div>
        </div>

        <!-- 分隔线 -->
        <div class="share-divider"></div>

        <!-- 加载状态（分类查询 share_id 期间） -->
        <div v-if="loading" class="share-loading">
          <span class="share-spinner"></span>
          <span>{{ t('share.loading') }}</span>
        </div>

        <!-- 公开状态区域 -->
        <div v-else class="share-status-card" :class="{ 'is-public': isPublic }">
          <div class="share-toggle-row">
            <div class="share-toggle-text">
              <div class="share-toggle-title">
                <span class="share-status-dot" :class="{ active: isPublic }"></span>
                <span>{{ isPublic ? t('modal.share.publicStatusOn') : t('modal.share.publicStatusOff') }}</span>
              </div>
              <div class="share-toggle-desc">
                {{ isPublic ? t('modal.share.publicDescOn') : t('modal.share.publicDescOff') }}
              </div>
              <div v-if="!isGroup" class="share-toggle-desc share-cat-scope">{{ categoryScopeText }}</div>
              <div v-if="isGroup && !isPublic" class="share-toggle-desc">{{ t('modal.share.reopenNote') }}</div>
              <div v-if="hasUploadedImage" class="share-toggle-desc">{{ t('modal.share.imageNote') }}</div>
            </div>
            <button
              type="button"
              role="switch"
              :aria-checked="isPublic"
              class="switch-toggle-btn"
              :class="{ active: isPublic, disabled: operating }"
              :disabled="operating"
              :title="isPublic ? t('modal.share.stopShare') : t('modal.share.enableShare')"
              @click.stop="onTogglePublic"
            >
              <span class="switch-slider"></span>
            </button>
          </div>

          <!-- 开启状态下的链接与操作 -->
          <div v-if="isPublic" class="share-link-section">
            <div class="share-link-box">
              <input
                type="text"
                class="form-input share-link-input"
                readonly
                :value="shareUrl"
                @focus="($event.target as HTMLInputElement).select()"
              />
              <button class="btn btn-primary btn-sm share-btn-copy" :disabled="operating" @click="onCopyLink">
                <span aria-hidden="true" v-html="copied ? I.listCheck : I.copy"></span>
                <span>{{ copied ? t('modal.share.copied') : t('modal.share.copyLink') }}</span>
              </button>
            </div>

            <div class="share-actions-row">
              <a :href="shareUrl" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-sm share-btn-preview">
                <span aria-hidden="true" v-html="I.external"></span>
                <span>{{ t('modal.share.preview') }}</span>
              </a>
              <button class="btn btn-danger-ghost btn-sm share-btn-stop" :disabled="operating" @click="onStopShare">
                {{ t('modal.share.stopShare') }}
              </button>
            </div>

            <!-- 访问密码（仅组分享；分类分享暂不支持） -->
            <div v-if="isGroup" class="share-password-section">
              <div class="share-password-head">
                <span class="share-password-title">{{ t('modal.share.passwordTitle') }}</span>
                <span class="share-password-state" :class="{ on: hasPassword }">
                  {{ hasPassword ? t('modal.share.passwordOn') : t('modal.share.passwordOff') }}
                </span>
              </div>

              <div v-if="!pwOpen" class="share-password-actions">
                <button class="btn btn-ghost btn-sm" :disabled="pwBusy" @click="openPwEditor">
                  {{ hasPassword ? t('modal.share.passwordChange') : t('modal.share.passwordSet') }}
                </button>
                <button v-if="hasPassword" class="btn btn-danger-ghost btn-sm" :disabled="pwBusy" @click="onClearPassword">
                  {{ t('modal.share.passwordClear') }}
                </button>
              </div>

              <div v-else class="share-password-editor">
                <input
                  ref="pwInputEl"
                  class="form-input share-password-input"
                  type="password"
                  v-model="pwInput"
                  :placeholder="t('modal.share.passwordPlaceholder')"
                  autocomplete="new-password"
                  :maxlength="128"
                  @keyup.enter="onSavePassword"
                />
                <div class="share-password-editor-actions">
                  <button class="btn btn-primary btn-sm" :disabled="pwBusy" @click="onSavePassword">
                    {{ t('modal.share.passwordSave') }}
                  </button>
                  <button class="btn btn-secondary btn-sm" :disabled="pwBusy" @click="pwOpen = false">
                    {{ t('common.cancel') }}
                  </button>
                </div>
              </div>
            </div>
          </div>

          <!-- 关闭状态下的大按钮提示 -->
          <div v-else class="share-disabled-section">
            <input
              v-if="isGroup"
              class="form-input share-password-input share-password-initial"
              type="password"
              v-model="pwInitial"
              :placeholder="t('modal.share.passwordOptional')"
              autocomplete="new-password"
              :maxlength="128"
              @keyup.enter="onEnableShare"
            />
            <button class="btn btn-primary btn-sm" :disabled="operating" @click="onEnableShare">
              {{ t('modal.share.enableShare') }}
            </button>
          </div>
        </div>
      </div>

      <div class="modal-foot">
        <button class="btn btn-secondary" @click="onClose">{{ t('common.close') }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue'
import { useAppStore } from '../../stores/app.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useAuthStore } from '../../stores/auth.js'
import { I } from '../../config/icons.js'
import { SHARE_BASE } from '../../config/urls.js'
import {
  setGroupPublic,
  groupShareUrl,
  resolveGroupShareKey,
  upsertPublicCategoryShare,
  getCategoryShareId,
  deletePublicCategoryShare,
  CATEGORY_SHARE_PATH,
} from '../../composables/domain/syncShare.js'
import { copyToClipboard, displayText } from '../../utils.js'
import { isThreePartCipher } from '../../crypto.js'
import { toast, showConfirm } from '../../lib/toast.js'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'
import { useCloudSync } from '../../composables/domain/useCloudSync.js'
import { collectDescendantIds } from '../../lib/collectSubIds.js'
import { t } from '../../i18n/index.js'
import {
  setSharePassword,
  getSharePasswordState,
  isSharePasswordAcceptable,
} from '../../composables/domain/useSharePassword.js'

const store = useAppStore()
const dataStore = useDataStore()
const uiStore = useUIStore()
const authStore = useAuthStore()

const loading = ref(false)
const operating = ref(false)
const copied = ref(false)
let copyTimer: ReturnType<typeof setTimeout> | null = null
const categoryShareId = ref<string | null>(null)

// 访问密码（仅组分享）
const hasPassword = ref(false)
const pwOpen = ref(false)
const pwInput = ref('')
const pwBusy = ref(false)
const pwInputEl = ref<HTMLInputElement | null>(null)
/** 开启分享时一并设置的密码（可不填） */
const pwInitial = ref('')

const target = computed(() => uiStore.shareModalTarget)
const isGroup = computed(() => target.value?.type === 'group')
const targetId = computed(() => target.value?.id || '')

const groupItem = computed(() => isGroup.value ? dataStore.groupMap[targetId.value] : null)
const categoryItem = computed(() => !isGroup.value ? dataStore.categoryMap[targetId.value] : null)

const modalTitle = computed(() => {
  return isGroup.value ? t('modal.share.titleGroup') : t('modal.share.titleCat')
})

const targetName = computed(() => {
  if (isGroup.value) {
    const raw = groupItem.value?.name
    const dt = raw ? displayText(raw) : ''
    if (dt) return dt
    if (raw && isThreePartCipher(raw)) return '••••••'
    return raw || t('cards.unnamedGroup')
  }
  const raw = categoryItem.value?.name
  const dt = raw ? displayText(raw) : ''
  if (dt) return dt
  if (raw && isThreePartCipher(raw)) return '••••••'
  return raw || t('modal.category.name')
})



const targetMetaText = computed(() => {
  if (isGroup.value) {
    const count = (groupItem.value?.bookmarkIds || []).filter(id => !dataStore.bookmarkMap[id]?.deletedAt).length
    return `${count} ${t('cards.bookmarksCount')}`
  }
  const count = dataStore.bookmarks.filter(b => b.categoryId === targetId.value && !b.deletedAt).length
  return `${count} ${t('cards.bookmarksCount')}`
})

/** 分类分享公开的是整个分类，开启前说清楚范围 */
const categoryScopeText = computed(() => t('modal.share.catScope', {
  n: dataStore.siblingGroups.filter(g => g.categoryId === targetId.value && !g.deletedAt).length,
  m: dataStore.bookmarks.filter(b => b.categoryId === targetId.value && !b.deletedAt).length,
}))

/** 笔记正文里有自己插的图片（书签卡片上的图标不算） */
function hasOwnImage(notes: string | undefined): boolean {
  if (!notes?.includes('<img')) return false
  const body = new DOMParser().parseFromString(notes, 'text/html').body
  return [...body.querySelectorAll('img')].some(img => !img.closest('.group-inline-card'))
}

/** 分享范围里有图片时才提示图片直链的事 */
const hasUploadedImage = computed(() => (isGroup.value
  ? hasOwnImage(groupItem.value?.notes)
  : dataStore.siblingGroups.some(g => g.categoryId === targetId.value && !g.deletedAt && hasOwnImage(g.notes))))

const isPublic = computed(() => {
  if (isGroup.value) {
    return Boolean(groupItem.value?.isPublic)
  }
  return Boolean(categoryShareId.value)
})

let passwordStateGen = 0
/** 查询当前分享是否已设密码（只回布尔，服务端从不返回摘要） */
async function refreshPasswordState() {
  const gen = ++passwordStateGen
  const targetAtStart = targetId.value
  if (!isGroup.value || !isPublic.value || !targetAtStart) {
    hasPassword.value = false
    return
  }
  const r = await getSharePasswordState(targetAtStart)
  if (gen !== passwordStateGen || !isGroup.value || !isPublic.value || targetId.value !== targetAtStart) return
  if (r.ok) hasPassword.value = Boolean(r.hasPassword)
}

// 切换目标 / 关闭分享时重置密码 UI，并重新拉一次状态
watch(
  [isPublic, isGroup, targetId],
  () => {
    pwOpen.value = false
    pwInput.value = ''
    void refreshPasswordState()
  },
  { immediate: true },
)

function openPwEditor() {
  pwOpen.value = true
  pwInput.value = ''
  void nextTick(() => pwInputEl.value?.focus())
}

async function onSavePassword() {
  const pw = pwInput.value
  if (!isSharePasswordAcceptable(pw)) {
    toast(t('modal.share.passwordTooShort'), false)
    return
  }
  pwBusy.value = true
  try {
    const r = await setSharePassword(targetId.value, pw)
    if (r.ok) {
      hasPassword.value = Boolean(r.hasPassword)
      pwOpen.value = false
      pwInput.value = ''
      toast(t('modal.share.passwordSaved'))
    } else {
      toast(t('modal.share.passwordFailed'), false)
    }
  } finally {
    pwBusy.value = false
  }
}

async function onClearPassword() {
  pwBusy.value = true
  try {
    const r = await setSharePassword(targetId.value, null)
    if (r.ok) {
      hasPassword.value = false
      toast(t('modal.share.passwordCleared'))
    } else {
      toast(t('modal.share.passwordFailed'), false)
    }
  } finally {
    pwBusy.value = false
  }
}

const shareUrl = computed(() => {
  if (isGroup.value) {
    // 链接段 = 库端登记的分享 key（多数等于组 id；撞号时带后缀，20261208000005）
    return groupShareUrl(targetId.value)
  }
  if (categoryShareId.value) {
    return `${SHARE_BASE}/${CATEGORY_SHARE_PATH}/${categoryShareId.value}`
  }
  return ''
})

// 代际令牌：快速切换分享目标时，慢响应的旧请求不得覆盖新目标的状态
let categoryShareGen = 0
async function checkCategoryShare() {
  if (isGroup.value || !targetId.value) return
  const gen = ++categoryShareGen
  const targetAtStart = targetId.value
  loading.value = true
  try {
    const id = await getCategoryShareId(targetAtStart)
    // 目标已变化/已切到组/已有更新的请求 → 丢弃本次结果
    if (gen !== categoryShareGen || isGroup.value || targetId.value !== targetAtStart) return
    categoryShareId.value = id
  } finally {
    if (gen === categoryShareGen) loading.value = false
  }
}

watch(
  () => [store.modals.share, uiStore.shareModalTarget],
  ([open]) => {
    copied.value = false
    pwInitial.value = ''
    if (open) {
      if (!isGroup.value && targetId.value) {
        checkCategoryShare()
      } else if (isGroup.value && targetId.value && isPublic.value && authStore.isLoggedIn) {
        // 已公开的组：补取分享 key（缓存命中则不发请求），链接随 groupShareUrl 响应式更新
        void resolveGroupShareKey(targetId.value)
      }
    } else {
      categoryShareGen++
      categoryShareId.value = null
    }
  },
  { immediate: true }
)

const { onMaskMouseDown, onMaskClick } = useMaskClose(() => onClose())

function onClose() {
  uiStore.closeShareModal()
}

function collectAllGroupBookmarks(groupId: string): string[] {
  const g = dataStore.groupMap[groupId]
  if (!g) return []
  const bmIds = new Set<string>()
  for (const bid of g.bookmarkIds || []) {
    const subs = collectDescendantIds((pid) => dataStore.childrenMap[pid], bid)
    for (const sid of subs) bmIds.add(sid)
  }
  return Array.from(bmIds)
}

function collectAllCategoryBookmarks(categoryId: string): { groupIds: string[]; bookmarkIds: string[] } {
  const groups = dataStore.siblingGroups.filter(g => g.categoryId === categoryId && !g.deletedAt)
  const groupIds = groups.map(g => g.id)
  const bmIds = new Set<string>()
  for (const b of dataStore.bookmarks) {
    if (b.categoryId === categoryId && !b.deletedAt) {
      const subs = collectDescendantIds((pid) => dataStore.childrenMap[pid], b.id)
      for (const sid of subs) bmIds.add(sid)
    }
  }
  for (const g of groups) {
    for (const bid of g.bookmarkIds || []) {
      const subs = collectDescendantIds((pid) => dataStore.childrenMap[pid], bid)
      for (const sid of subs) bmIds.add(sid)
    }
  }
  return { groupIds, bookmarkIds: Array.from(bmIds) }
}

/** 只刷新修改时间：整行推送会用本机的旧内容盖掉他端刚改的 */
function touch(id: string) {
  dataStore._trackChange?.(id, 'updatedAt')
  dataStore._markDirty(id)
}

async function syncSharedEntities(): Promise<void> {
  const now = Date.now()
  if (isGroup.value) {
    const g = groupItem.value
    if (g) {
      touch(g.id)
      g.updatedAt = Math.max(Number(g.updatedAt || 0), now)
      const bmIds = collectAllGroupBookmarks(g.id)
      for (const bid of bmIds) {
        const b = dataStore.bookmarkMap[bid]
        if (b) {
          touch(bid)
          b.updatedAt = Math.max(Number(b.updatedAt || 0), now)
        }
      }
    }
  } else if (targetId.value) {
    touch(targetId.value)
    const { groupIds, bookmarkIds } = collectAllCategoryBookmarks(targetId.value)
    for (const gid of groupIds) {
      const g = dataStore.groupMap[gid]
      if (g) {
        touch(gid)
        g.updatedAt = Math.max(Number(g.updatedAt || 0), now)
      }
    }
    for (const bid of bookmarkIds) {
      const b = dataStore.bookmarkMap[bid]
      if (b) {
        touch(bid)
        b.updatedAt = Math.max(Number(b.updatedAt || 0), now)
      }
    }
  }

  // 同步将全部实体（含所有子书签与最新解密明文）即刻推送到云端
  try {
    await useCloudSync().syncImmediate()
  } catch (syncErr) {
    console.warn('[share] pre-share sync error:', syncErr)
  }
}

async function onCopyLink() {
  if (!shareUrl.value) return
  copyToClipboard(shareUrl.value, t('msg.shareLinkLabel'))
  copied.value = true
  if (copyTimer) clearTimeout(copyTimer)
  copyTimer = setTimeout(() => {
    copied.value = false
  }, 2000)
  if (authStore.isLoggedIn) {
    void syncSharedEntities()
  }
}

async function onEnableShare() {
  if (operating.value) return
  if (!authStore.isLoggedIn) {
    toast(t('msg.shareLoginRequired'), false)
    return
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    toast(t('common.networkOffline'), false)
    return
  }

  const initialPw = isGroup.value ? pwInitial.value : ''
  if (initialPw && !isSharePasswordAcceptable(initialPw)) {
    toast(t('modal.share.passwordTooShort'), false)
    return
  }

  operating.value = true
  try {
    // 等内容推上云端再开启：云端还没有这一行时开启会落空
    await syncSharedEntities()

    if (isGroup.value) {
      // 先设密码再公开，链接从第一刻起就带密码；密码没设成就不公开
      if (initialPw && !(await setSharePassword(targetId.value, initialPw)).ok) {
        toast(t('modal.share.passwordFailed'), false)
        return
      }
      const ok = await setGroupPublic(targetId.value, true)
      if (!ok) {
        toast(t('common.failed'), false)
        return
      }
      pwInitial.value = ''
      if (initialPw) hasPassword.value = true
      onCopyLink()
      toast(t('modal.share.enabled'), true)
    } else {
      const shareId = await upsertPublicCategoryShare(targetId.value)
      if (!shareId) {
        toast(t('common.failed'), false)
        return
      }
      categoryShareId.value = shareId
      onCopyLink()
      toast(t('modal.share.enabled'), true)
    }
  } catch (err) {
    console.warn('[share] enable share error:', err)
    toast(t('common.failed'), false)
  } finally {
    operating.value = false
  }
}

async function onStopShare() {
  if (operating.value) return
  const confirmed = await showConfirm(t('modal.share.stopConfirm'), true)
  if (!confirmed) return

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    toast(t('common.networkOffline'), false)
    return
  }

  operating.value = true
  try {
    if (isGroup.value) {
      const ok = await setGroupPublic(targetId.value, false)
      if (ok) {
        toast(t('modal.share.stopped'), true)
      } else {
        toast(t('common.failed'), false)
      }
    } else {
      const ok = await deletePublicCategoryShare(targetId.value)
      if (ok) {
        categoryShareId.value = null
        toast(t('modal.share.stopped'), true)
      } else {
        toast(t('common.failed'), false)
      }
    }
  } catch (err) {
    console.warn('[share] stop share error:', err)
    toast(t('common.failed'), false)
  } finally {
    operating.value = false
  }
}

async function onTogglePublic() {
  if (operating.value) return
  if (isPublic.value) {
    await onStopShare()
  } else {
    await onEnableShare()
  }
}
onBeforeUnmount(() => {
  if (copyTimer) {
    clearTimeout(copyTimer)
    copyTimer = null
  }
})
</script>
