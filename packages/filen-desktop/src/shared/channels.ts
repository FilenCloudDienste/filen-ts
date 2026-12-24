import {
	DESKTOP_CALL_IDS_MAX,
	type DesktopAssistant,
	type DesktopDrag,
	type DesktopFileProvider,
	type DesktopMounts,
	type DesktopOffline,
	type DesktopOpenInApp,
	type DesktopSessionRead,
	type DesktopSync,
	type DesktopTransfers
} from "@filen/shared/desktop"

// IPC channel names shared by main and the preload; the renderer never sees them.
export const CHANNELS = {
	setTitleBarStyle: "window:set-title-bar-style",
	setWindowLayer: "window:set-layer",
	windowState: "window:state",
	showWindow: "window:show",
	networkOnline: "app:network-online",
	networkOffline: "app:network-offline",
	sessionGet: "session:get",
	sessionSet: "session:set",
	sessionClear: "session:clear",
	sessionDiscardUnreadable: "session:discard-unreadable",
	sessionVerified: "session:verified",
	sessionRevoked: "session:revoked",
	prefsGet: "prefs:get",
	prefsSet: "prefs:set",
	setBadge: "app:set-badge",
	setUnloadHolds: "app:set-unload-holds",
	setForegroundRenderingHolds: "app:set-foreground-rendering-holds",
	setAudioPlaying: "app:set-audio-playing",
	setMediaTransport: "app:set-media-transport",
	setSmoothTransitions: "app:set-smooth-transitions",
	setAssistantHidden: "app:set-assistant-hidden",
	quit: "app:quit",
	windowZoom: "window:zoom",
	windowToggleFullScreen: "window:toggle-full-screen",
	windowClose: "window:close",
	setMenuShortcuts: "app:set-menu-shortcuts",
	setShellStrings: "app:set-shell-strings",
	menuReady: "app:menu-ready",
	menuAction: "app:menu-action",
	// Payload: DesktopUpdateState, on the page's load and every change.
	updateState: "app:update-state",
	// Payload: the waiting version, at most once a day while the window is in use.
	updateReminder: "app:update-reminder",
	checkForUpdates: "app:check-for-updates",
	// Payload: DesktopNotificationTarget, what a clicked notification opens.
	notificationOpen: "app:notification-open",
	installUpdate: "app:install-update",
	browserCacheSize: "app:browser-cache-size",
	clearBrowserCache: "app:clear-browser-cache",
	thirdPartyNotices: "app:third-party-notices",
	lockStatus: "lock:status",
	lockChanged: "lock:changed",
	lockUnlock: "lock:unlock",
	lockSet: "lock:set",
	lockClear: "lock:clear",
	lockNow: "lock:now",
	lockReset: "lock:reset",
	logsExport: "logs:export",
	syncSubscribe: "sync:subscribe",
	syncOverview: "sync:overview",
	syncActivity: "sync:activity",
	// Payload: DesktopSyncPrepareProgress, to the page that asked for the check only.
	syncPrepareProgress: "sync:prepare-progress",
	syncOpenPair: "sync:open-pair",
	// Windows only. Payload: DesktopExplorerCommand, a File Explorer command's dialog for the page to open.
	explorerCommand: "cloudFiles:explorer-command",
	mountsSubscribe: "mounts:subscribe",
	mountsOverview: "mounts:overview",
	mountsStats: "mounts:stats",
	transfersSubscribe: "transfers:subscribe",
	// Payload: DesktopTransferEvent[], what one host round (or one service step) changed, in order.
	transfersEvents: "transfers:events",
	offlineSubscribe: "offline:subscribe",
	// Payload: one DesktopOfflineEvent.
	offlineEvents: "offline:events",
	openInAppSubscribe: "openInApp:subscribe",
	// Payload: one DesktopOpenEvent (open in default app).
	openInAppEvents: "openInApp:events",
	dragSubscribe: "drag:subscribe",
	// Payload: DesktopDragState, to the page that prepared the id only.
	dragState: "drag:state",
	// Payload: DesktopAssistantEvent, to the page whose engine it is only.
	assistantEvent: "assistant:event"
} as const

// The sync bridge's requests, each answered on its own channel (syncChannel).
export const SYNC_CALLS = [
	"overview",
	"activity",
	"chooseLocalDirectory",
	"preparePair",
	"cancelPrepare",
	"preparationPage",
	"releasePreparation",
	"confirmPair",
	"startPair",
	"removePair",
	"replaceRemoteRoot",
	"pausePair",
	"resumePair",
	"setMode",
	"renamePair",
	"syncNow",
	"plan",
	"planPage",
	"releasePlan",
	"conflicts",
	"resolveConflict",
	"resolveConflicts",
	"heldDeletions",
	"approveDeletions",
	"restoreDeletions",
	"retryPath",
	"retryAll",
	"problems",
	"unsyncablePaths",
	"skippedSymlinks",
	"ignoredPaths",
	"userIgnore",
	"setUserIgnore",
	"reveal",
	"dismissNotice",
	"holdAction",
	"dismissInfo",
	"dismissImportNote",
	"retryHost"
] as const satisfies readonly (keyof DesktopSync)[]

export type SyncCall = (typeof SYNC_CALLS)[number]

export function syncChannel(call: SyncCall): string {
	return `sync:call:${call}`
}

// The mounts bridge's requests, each answered on its own channel (mountsChannel).
export const MOUNTS_CALLS = [
	"overview",
	"stats",
	"chooseMountPoint",
	"driveLetters",
	"setDrive",
	"listenAddresses",
	"setServe",
	"credentials",
	"copyCredential",
	"setCredentials",
	"regenerateCredentials",
	"setTuning",
	"refreshCacheUsage",
	"clearCache",
	"installFuse",
	"revealDrive",
	"confirmSignOut",
	"dismissNotice",
	"retryHost"
] as const satisfies readonly (keyof DesktopMounts)[]

export type MountsCall = (typeof MOUNTS_CALLS)[number]

export function mountsChannel(call: MountsCall): string {
	return `mounts:call:${call}`
}

// The transfers bridge's requests, each answered on its own channel (transfersChannel); `onEvents` is the subscribe
// channel.
export const TRANSFERS_CALLS = [
	"download",
	"retry",
	"cancel",
	"setPaused",
	"reveal",
	"open",
	"chooseDownloadDirectory",
	"takeTurn",
	"releaseTurn",
	"pauseTurn"
] as const satisfies readonly (keyof DesktopTransfers)[]

export type TransfersCall = (typeof TRANSFERS_CALLS)[number]

// Items or ids one host transfers or offline op may carry, and ids one call of the page.
export const TRANSFER_ITEMS_MAX = DESKTOP_CALL_IDS_MAX

// Items one download or mark of the page may carry, and their SDK values together: a whole selection, which main hands
// to the host in as many ops as it needs.
export const PAGE_ITEMS_MAX = 250_000

export const PAGE_SDK_MAX_LENGTH = 256 * 1024 ** 2

export function transfersChannel(call: TransfersCall): string {
	return `transfers:call:${call}`
}

// The offline bridge's requests, each answered on its own channel (offlineChannel); `onEvents` is the subscribe channel.
export const OFFLINE_CALLS = [
	"mark",
	"unmark",
	"items",
	"listDirectory",
	"search",
	"syncNow",
	"retry",
	"removeAll"
] as const satisfies readonly (keyof DesktopOffline)[]

export type OfflineCall = (typeof OFFLINE_CALLS)[number]

export function offlineChannel(call: OfflineCall): string {
	return `offline:call:${call}`
}

// The open-in-default-app bridge's requests, each answered on its own channel (openInAppChannel); `onEvents` is the
// subscribe channel.
export const OPEN_IN_APP_CALLS = [
	"open",
	"attention",
	"uploadTo",
	"retry",
	"show",
	"discard"
] as const satisfies readonly (keyof DesktopOpenInApp)[]

export type OpenInAppCall = (typeof OPEN_IN_APP_CALLS)[number]

export function openInAppChannel(call: OpenInAppCall): string {
	return `openInApp:call:${call}`
}

// The drag-out bridge's requests, each answered on its own channel (dragChannel); `onState` listens on dragState.
export const DRAG_CALLS = ["prepare", "begin", "release"] as const satisfies readonly (keyof DesktopDrag)[]

export type DragCall = (typeof DRAG_CALLS)[number]

export function dragChannel(call: DragCall): string {
	return `drag:call:${call}`
}

// The File Provider bridge's requests, each answered on its own channel (fileProviderChannel).
export const FILE_PROVIDER_CALLS = [
	"state",
	"enable",
	"disable",
	"reveal",
	"openSettings",
	// Windows only.
	"abandon"
] as const satisfies readonly (keyof DesktopFileProvider)[]

export type FileProviderCall = (typeof FILE_PROVIDER_CALLS)[number]

export function fileProviderChannel(call: FileProviderCall): string {
	return `fileProvider:${call}`
}

// The assistant engine's requests, each answered on its own channel (assistantChannel); `onEvent` listens on
// assistantEvent.
export const ASSISTANT_CALLS = [
	"available",
	"inspect",
	"otherModels",
	"deleteModels",
	"download",
	"cancelDownload",
	"importChunk",
	"load",
	"generate",
	"cancel",
	"unload",
	"release"
] as const satisfies readonly Exclude<keyof DesktopAssistant, "onEvent">[]

export type AssistantCall = (typeof ASSISTANT_CALLS)[number]

export function assistantChannel(call: AssistantCall): string {
	return `assistant:${call}`
}

// What a page listens to: the overview, the stats, or both.
export interface MountsSubscription {
	overview: boolean
	stats: boolean
}

// The preload reads the app version from this argument, so the page gets it without a round trip.
export const VERSION_ARG_PREFIX = "--filen-app-version="

// Present when Filen in Finder is supported, so the page knows it without a round trip.
export const FILE_PROVIDER_ARG = "--filen-file-provider"

// What `session:get` and `session:discard-unreadable` answer. An error thrown by an IPC handler reaches the page only
// as a wrapped message, so the unreadable case travels as data.
export type SessionRead = DesktopSessionRead

// A real session is a few KB (an RSA private key plus the master-key chain, ~65 bytes a key); this leaves room
// for thousands of keys and only stops an unbounded payload.
export const SESSION_BLOB_MAX_LENGTH = 1024 * 1024
