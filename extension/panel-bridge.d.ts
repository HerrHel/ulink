// extension/panel-bridge.js 的类型声明

export interface PanelTabPayload {
  url: string
  title: string
  description: string
  selection: string
  icon: string
}

export type AppMessage =
  | { type: 'ready' }
  | { type: 'captions-request'; id: string; url: string }
  | { type: 'fill-apply'; id: string; username: string; password: string }
  | { type: 'matched'; url: string; saved: boolean }
  | { type: 'consent-request' }
  | { type: 'consent-revoke' }
  | { type: 'bookmarks-request' }
  | { type: 'assist-enable' }
  | { type: 'assist-disable' }
  | { type: 'assist-unhide' }
  | { type: 'site-index'; hashes: string[] }

export interface ExtCaps {
  siteCredentials: true
  granted: boolean
  version: string
  browserBookmarks: true
  webAssist: true
  webAssistOn: boolean
  webAssistHidden: number
}

export const APP_ORIGIN: string
export const MSG_NS: string
export const MSG_VERSION: number

export function resolveAppOrigin(search: string | null | undefined): string
export function appPanelUrl(origin: string): string
export function buildTabPayload(
  tab: { url?: string; title?: string; favIconUrl?: string } | null | undefined,
  meta?: {
    title?: string
    description?: string
    selection?: string
    icon?: string
    videoTime?: string
    currentSubtitle?: string
  } | null,
): PanelTabPayload | null
export function toAppMessage(type: string, extra?: Record<string, unknown>): Record<string, unknown>
export function parseAppMessage(origin: string, data: unknown, appOrigin: string): AppMessage | null
export function sameUrl(a: string, b: string): boolean

export const SITE_ORIGINS: string[]
export const LOGIN_SCRIPT_ID: string
export const CREDENTIAL_TTL_MS: number
export function buildCaps(granted: unknown, version: unknown, assist?: { on?: boolean; hidden?: number } | null): ExtCaps
export function hostOf(url: string): string
export function sameSiteHost(a: string, b: string): boolean
export function sanitizeCapturedLogin(raw: unknown): { username: string; password: string } | null

export interface FlatBrowserBookmark {
  title: string
  url: string
  folder: string
  addedAt: number
}
export const BOOKMARK_PERMISSIONS: string[]
export const BOOKMARK_IMPORT_MAX: number
export function flattenBookmarkTree(tree: unknown, max?: number): { items: FlatBrowserBookmark[]; total: number }

export const ASSIST_SCRIPT_ID: string
export const SITE_INDEX_MAX: number
export function parseSiteIndex(raw: unknown): string[] | null
export function siteIndexInput(host: string): string
export function siteLookupHosts(host: string): string[]
