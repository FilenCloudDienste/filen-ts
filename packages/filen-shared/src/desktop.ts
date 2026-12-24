// The contract between the Filen web app and the desktop shell's preload, exposed as `window.desktop`.
// Types only: the browser build pays nothing for it, and an absent `window.desktop` means a plain browser.

import type { AssistantGenerateRequest, AssistantGenerateResult } from "./assistant/loop"
import type { DesktopLockAfterSeconds } from "./desktopLock"
import type { DesktopShellStringsPayload } from "./desktopShellStrings"
import type { FilesAtOnceOverride, TransferPerformanceChoice } from "./transferPresets"
import type { TransferRetryState } from "./transferRetry"

export type DesktopPlatform = "darwin" | "win32" | "linux"

// Window chrome colours (CSS colour strings): the controls overlay Windows and Linux draw top-right, and the border
// Windows 11 draws around the window.
export interface TitleBarColors {
	color: string
	symbolColor: string
	border: string
}

// What the controls overlay shows: its colours, and whether a full-window layer is open, whose 56 px header the
// overlay then grows to so the controls centre on it (the shell's own strip otherwise).
export interface TitleBarStyle extends TitleBarColors {
	layerOpen: boolean
}

// `drawsBorder`: the OS draws no window border (Windows 10), so the page draws one while the window is neither
// maximized, fullscreen nor snapped. `zoomFactor`: the page zoom (1 = 100%), so the page can keep clear of the macOS
// traffic lights, which keep their size in DIP.
export interface WindowState {
	maximized: boolean
	fullScreen: boolean
	snapped: boolean
	drawsBorder: boolean
	zoomFactor: number
}

// The stored session. "unreadable": one is stored but cannot be read now (locked keychain, changed desktop
// environment, a key that is gone); that is not a sign-out, so the caller must not clear anything. `revoked`: the server
// rejected the stored session and no page has heard of it yet.
export type DesktopSessionRead = { status: "absent"; revoked?: true } | { status: "present"; blob: string } | { status: "unreadable" }

// The SDK session kept by the shell in the OS keychain-backed vault instead of web storage. `blob` is the session as
// the web's envelope JSON (bigint-safe); the shell checks its shape and never reads the keys.
export interface DesktopSessionVault {
	get(): Promise<DesktopSessionRead>
	set(blob: string): Promise<void>
	clear(): Promise<void>
	// The user gave up on an unreadable session. Main reads it again first and keeps one that decrypts now. Otherwise
	// it removes it and every other file its key encrypted that no longer decrypts (the PIN, the migration stash, mount
	// credentials), then answers "absent". Nothing is signed out on the server.
	discardUnreadable(): Promise<DesktopSessionRead>
	// The stored session just passed its first authed request of this page. The shell uses it once, to retire what
	// the old desktop client left behind after its account was migrated.
	markVerified(): void
	// The server rejected the stored session (a revoked API key) while the shell used it for sync: the shell already
	// removed it, so the page must sign out. Calls back right away when that happened before subscribing.
	onRevoked(callback: () => void): () => void
}

// Shell preferences, kept by main in userData. `launchAtLogin` starts the app hidden. `chatNotifications` and
// `contactNotifications` are raised by the native host from its socket, with or without a window;
// `syncNotifications` covers main's own sync and mount alerts. `notificationSound` lets both play the OS sound.
// `lockAfterSeconds` applies only while a PIN is set. `downloadDirectory`: where downloads go without asking, null to ask
// every time; only main's own directory picker sets a path. `speed`: the Transfers card (`transfers`: the page's client
// and the native host's transfers client) and the Sync card (`sync`: the sync engine's client), each with its own preset
// and limits; changes apply to the running host at once. `filesAtOnce`: each card's files-at-once override, absent for
// Auto (the preset's own cap); its own key, so a build that predates it drops only this and keeps `speed`.
export interface DesktopPrefs {
	minimizeToTray: boolean
	startMinimized: boolean
	launchAtLogin: boolean
	lockAfterSeconds: DesktopLockAfterSeconds
	chatNotifications: boolean
	contactNotifications: boolean
	syncNotifications: boolean
	notificationSound: boolean
	downloadDirectory: string | null
	speed: DesktopSpeed
	filesAtOnce?: DesktopFilesAtOnce
}

// Each card's files-at-once override (filesAtOnceOf); an absent one is Auto.
export interface DesktopFilesAtOnce {
	transfers?: FilesAtOnceOverride
	sync?: FilesAtOnceOverride
}

// One SDK client's speed: its preset (concurrency, file-IO budget, request rate), the chunks in flight while the preset
// is "custom" (kept while another is chosen), and bandwidth limits in KB/s, 0 for unlimited, at most
// TRANSFER_KBPS_MAX (transferPresets).
export interface DesktopClientSpeed {
	preset: TransferPerformanceChoice
	customConcurrency: number
	uploadKbps: number
	downloadKbps: number
}

// `sync`: the sync engine's client; `transfers`: the drive's uploads and downloads, on the page's client and the native
// host's transfers client, each with the full limits (rclone, which serves the network drive, transfers on its own and
// is limited by neither).
export interface DesktopSpeed {
	sync: DesktopClientSpeed
	transfers: DesktopClientSpeed
}

// What the page may change: any pref, except that the download directory can only go back to null (ask every time).
export type DesktopPrefsPatch = Partial<Omit<DesktopPrefs, "downloadDirectory">> & { downloadDirectory?: null }

export interface DesktopPrefsStore {
	get(): Promise<DesktopPrefs>
	// Resolves with the prefs now in effect.
	set(patch: DesktopPrefsPatch): Promise<DesktopPrefs>
}

// The web keymap actions the macOS menu offers. Main shows each with the combo the web reports and sends the id back
// when the item is clicked; the web stays the only key dispatcher.
export type DesktopMenuAction =
	| "app.openSettings"
	| "app.openShortcuts"
	| "app.toggleTheme"
	| "app.toggleAssistant"
	| "app.openTransfers"
	| "app.lock"
	| "desktop.close"
	| "audio.playPause"
	| "audio.next"
	| "audio.previous"
	| "audio.shuffle"
	| "audio.loop"
	| "audio.smoothTransitions"

// The audio player's state as the menu and the tray offer its transport: nothing queued, or a queue paused or playing.
export type DesktopMediaTransport = "none" | "paused" | "playing"

// What the window's zoom keys do: one step in or out, or back to 100%.
export type DesktopZoomStep = "in" | "out" | "reset"

// One third-party notice of what the shell ships beyond the web build (filen-desktop's scripts/generateThirdPartyNotices.ts):
// `texts` index into the DesktopThirdPartyNotices it came with; empty when the component shipped no license file.
export interface DesktopThirdPartyNotice {
	name: string
	version: string
	license: string
	ecosystem: "npm" | "rust" | "go" | "vendored"
	copyright: string[]
	repository: string | null
	texts: number[]
}

export interface DesktopThirdPartyNotices {
	texts: string[]
	notices: DesktopThirdPartyNotice[]
}

// What a clicked notification opens.
// `openInAppAttention`: an open-in-app problem, shown in the Needs attention group. `mounts`: a role that failed, on its
// own page. `sync`: the sync pairs.
export type DesktopNotificationTarget =
	| { kind: "chat"; chat: string }
	| { kind: "contactRequests" }
	| { kind: "openInAppAttention" }
	| { kind: "mounts"; role: DesktopMountsRole }
	| { kind: "sync" }

// What the page shows of the updater (Settings > Desktop, the toast).
export interface DesktopUpdateState {
	// False: this build has no updater (not packaged).
	available: boolean
	// The downloaded version waiting for a restart.
	ready: string | null
	checking: boolean
	// A download in flight: its version and whole percent (macOS: 100 while Squirrel takes it).
	downloading: { version: string; percent: number } | null
	// The last check that settled: when, and whether it reached the feed (not whether an update was found or arrived).
	lastCheck: { at: number; ok: boolean } | null
	// The last check found an update that is not waiting, until a later check: its download failed ("download"), or on
	// macOS it could not be prepared for the install ("prepare": the system's updater refused it, did not take it or
	// failed to install it).
	failure: "download" | "prepare" | null
}

export interface DesktopApp {
	readonly version: string
	// Unread chat messages, shown on the dock / taskbar.
	setBadge(count: number): void
	// What must not be dropped (lib/unloadGuard.ts holds): keeps a hidden window's page alive and makes quitting ask first.
	setUnloadHolds(count: number): void
	// Running work that must not slow down while the window is hidden or occluded (a video export): while above 0 the
	// window's timers and rendering are not background-throttled.
	setForegroundRenderingHolds(count: number): void
	// Whether any player's audio or video plays (or floats in picture-in-picture): keeps a hidden window's page alive.
	setAudioPlaying(playing: boolean): void
	// The audio player's transport, for the macOS Controls menu and the tray.
	setMediaTransport(state: DesktopMediaTransport): void
	// Whether the audio player blends tracks now: the check on the Controls menu's and the tray's Smooth Transitions.
	setSmoothTransitions(active: boolean): void
	// Whether the user hid the assistant: the View menu then drops Toggle Assistant.
	setAssistantHidden(hidden: boolean): void
	// The combo in effect per action ("" when unassigned), in the web keymap's notation.
	setMenuShortcuts(combos: Partial<Record<DesktopMenuAction, string>>): void
	// The shell's own text (menu, tray, main's notifications and dialogs) in the UI language; main keeps the last one
	// across restarts.
	setShellStrings(payload: DesktopShellStringsPayload): void
	// Subscribing tells main the page can take menu actions, so it delivers the ones clicked while the page loaded.
	onMenuAction(callback: (action: DesktopMenuAction) => void): () => void
	// The updater's state: calls back with the last one main sent right away, and on every change (a download's progress
	// only when its whole percent changes). Returns the unsubscribe.
	onUpdateState(callback: (state: DesktopUpdateState) => void): () => void
	// Main's at most daily reminder that an update waits, while the window is in use: its version. One sent before the
	// page subscribed goes to the first subscriber only. Returns the unsubscribe.
	onUpdateReminder(callback: (version: string) => void): () => void
	// Checks the feed now, or joins the check that runs; resolves when it settled (a download it starts goes on).
	checkForUpdates(): Promise<void>
	// A clicked chat or contact request notification (the native host raises them): the chat or the contact requests to
	// show. Calls back with the last one clicked before subscribing.
	onOpenNotification(callback: (target: DesktopNotificationTarget) => void): () => void
	// Quits and installs the downloaded update, then relaunches; never without this call or the tray's item. Without one,
	// nothing happens. While something would be interrupted main asks first; a cancel installs on the next quit instead.
	installUpdate(): void
	// Quits the app, through the same unload guard as the tray's Quit.
	quit(): void
	// The window's HTTP cache on disk, in bytes, and clearing it (with the compiled-code cache). Never site storage.
	browserCacheSize(): Promise<number>
	clearBrowserCache(): Promise<void>
	// The third-party notices of what the shell adds to the web build (Electron, Chromium, the native addons, rclone,
	// WinFsp, its bundled npm packages), read from disk on each call. The page lists them together with its own.
	thirdPartyNotices(): Promise<DesktopThirdPartyNotices>
}

// The window's own keys, which a desktop app has and a browser tab leaves to the browser: zoom, full screen, close.
export interface DesktopWindowControls {
	zoom(step: DesktopZoomStep): void
	toggleFullScreen(): void
	// Closes the window as its close button does (minimize to tray applies).
	close(): void
}

// The app lock. Main keeps the PIN (a salted slow hash in userData, encrypted like the session; never the PIN itself), the locked state and the
// failed-attempt backoff; the page only shows the lock screen and forwards what the user typed. PINs follow
// `desktopPinSchema` in `@filen/shared/desktopLock`.
export interface DesktopLockStatus {
	// A PIN is set.
	enabled: boolean
	// The page must show the lock screen and nothing else.
	locked: boolean
	// A PIN is set but cannot be read (the keychain is locked, the file is damaged), so it cannot be checked: the lock
	// screen offers trying again (`status()` reads it again) or signing out.
	unreadable: boolean
	// While wrong attempts are being backed off: when the next attempt is accepted (epoch ms).
	retryAt: number | null
	// No PIN is in effect, but one stored with secure storage waits for a run that has it again (this one has none): no
	// new PIN can be set over it until then, `set` is refused.
	waitingForSecureStorage: boolean
}

// A PIN check. A rejected one carries the backoff in effect; an attempt during it is rejected without being checked.
// `canceled`: the user chose to wait for the uploads of Filen in Finder (macOS), so no PIN was set.
export type DesktopLockAttempt = { ok: true } | { ok: false; retryAt: number | null; canceled?: true }

export interface DesktopLock {
	status(): Promise<DesktopLockStatus>
	// Calls back with every status main changes on its own (a lock while the window was hidden, a manual lock).
	onChanged(callback: (status: DesktopLockStatus) => void): () => void
	unlock(pin: string): Promise<DesktopLockAttempt>
	// Sets or changes the PIN; changing one needs the current PIN. Only while unlocked.
	set(pin: string, currentPin: string | null): Promise<DesktopLockAttempt>
	// Removes the PIN. Only while unlocked.
	clear(currentPin: string): Promise<DesktopLockAttempt>
	// Locks now; nothing without a PIN.
	lock(): void
	// A forgotten PIN: main removes the stored session and then the PIN. The page must sign out (wiping this device's
	// data) before it shows anything again.
	reset(): Promise<void>
}

// What `logs.export` did. The destination is picked in a save dialog main shows; the page never names a path.
export type DesktopLogsExport = "saved" | "canceled"

export interface DesktopLogs {
	// Bundles the shell's log with `webLog` (this page's own log, as text) into one redacted file.
	export(webLog: string): Promise<DesktopLogsExport>
}

// The assistant's native engine (llama.cpp in a utility process of its own): only the model's files and the
// AssistantModel's requests cross here, never an engine handle. Results travel as data, as an IPC handler's error
// reaches the page only as a wrapped message.

// A model's files as its manifest lists them (the manifest itself is accepted; main keeps only these).
export interface DesktopAssistantModel {
	readonly id: string
	readonly shards: readonly { readonly file: string; readonly size: number; readonly sha256: string }[]
}

// "unavailable": the engine cannot run on this machine (no backend loads), and the page uses its own engine instead.
export type DesktopAssistantError =
	| "unavailable"
	| "missing"
	| "out-of-memory"
	| "load-failed"
	| "crashed"
	| "aborted"
	| "network"
	| "integrity"
	| "storage-full"
	| "failed"

export type DesktopAssistantResult<T> = { ok: true; value: T } | { ok: false; error: DesktopAssistantError; message: string }

// Sizes and the verified record only; no file content is read.
export interface DesktopAssistantInspection {
	presentBytes: number
	verifiedBytes: number
	complete: boolean
}

// One chunk of a shard imported from the page's own copy: more to come, the shard verified, or already there.
export type DesktopAssistantImport = "more" | "verified" | "present"

export interface DesktopAssistantLoaded {
	specialTokens: string[]
	// The llama.cpp backend that loaded the model ("metal", "cuda", "vulkan" or "cpu").
	backend: string
	// One prompt batch's time while priming, for the page's Stop watchdog.
	promptBatchMs?: number
}

export interface DesktopAssistantLoadOptions {
	// The cache of each of the three slots (router, main loop, extraction), which have one sequence each.
	sequenceTokens: number
	// The router's system prompt, read as the last step of the load.
	primeSystem: string
}

export type DesktopAssistantUpdate =
	| { type: "text"; text: string }
	| { type: "progress"; processed: number; total: number }
	| { type: "call"; index: number; name: string }

export type DesktopAssistantEvent =
	| { kind: "download"; receivedBytes: number; waiting: boolean }
	// Shards have to be hashed before the model can load.
	| { kind: "verifying" }
	| { kind: "update"; id: number; update: DesktopAssistantUpdate }
	// The engine's process ended (a crash, or a stop): whatever it held is gone. Not sent for an end a load handles:
	// that load's answer tells it.
	| { kind: "exited" }

export interface DesktopAssistant {
	// The engine is shipped and has not failed on this machine in this version of the app.
	available(): Promise<boolean>
	inspect(model: DesktopAssistantModel): Promise<DesktopAssistantInspection>
	// The models on disk other than `id`, and their bytes.
	otherModels(id: string): Promise<{ present: boolean; bytes: number }>
	// Removes every model but `keep` (null: all of them).
	deleteModels(keep: string | null): Promise<void>
	// Resumable; settles once every shard is on disk and verified.
	download(model: DesktopAssistantModel, baseUrl: string): Promise<DesktopAssistantResult<null>>
	cancelDownload(): void
	// The page's verified copy of a shard, from `offset`, in order: main writes and hashes it, and keeps it only once it
	// matches the pinned manifest (`last`: the shard's final chunk). Offset 0 starts the shard over, or answers
	// "present" when the engine has it verified already.
	importChunk(
		model: DesktopAssistantModel,
		file: string,
		offset: number,
		bytes: Uint8Array,
		last: boolean
	): Promise<DesktopAssistantResult<DesktopAssistantImport>>
	load(model: DesktopAssistantModel, options: DesktopAssistantLoadOptions): Promise<DesktopAssistantResult<DesktopAssistantLoaded>>
	// `updates`: stream text, prompt progress and tool calls as events of this id.
	generate(id: number, request: AssistantGenerateRequest, updates: boolean): Promise<DesktopAssistantResult<AssistantGenerateResult>>
	cancel(id: number): void
	unload(): Promise<void>
	// Ends the engine's process and everything it holds, at once.
	release(): void
	// Returns the unsubscribe.
	onEvent(callback: (event: DesktopAssistantEvent) => void): () => void
}

export interface DesktopBridge {
	readonly platform: DesktopPlatform
	readonly assistant: DesktopAssistant
	readonly session: DesktopSessionVault
	readonly prefs: DesktopPrefsStore
	readonly app: DesktopApp
	readonly lock: DesktopLock
	readonly logs: DesktopLogs
	readonly sync: DesktopSync
	readonly mounts: DesktopMounts
	readonly fileProvider: DesktopFileProvider
	readonly transfers: DesktopTransfers
	readonly offline: DesktopOffline
	readonly openInApp: DesktopOpenInApp
	readonly drag: DesktopDrag
	readonly window: DesktopWindowControls
	setTitleBarStyle(style: TitleBarStyle): void
	// A full-window layer is open (macOS moves the traffic lights to centre on its header); ignored elsewhere.
	setWindowLayerOpen(open: boolean): void
	// Calls back with the current state right away when it is known, then on every change. Returns the unsubscribe.
	onWindowState(callback: (state: WindowState) => void): () => void
	// Shows and focuses the window (a clicked notification).
	showWindow(): void
	// The page saw the network come back (`online`): the sync engine's socket reconnects now instead of waiting out
	// its backoff.
	networkOnline(): void
	// The page's interface went down (`offline`): the native host's transfers wait for the network instead of spending
	// their retries.
	networkOffline(): void
}

// Directory sync. Pair ids are the engine's ids as decimal strings; a pair the engine does not hold yet (its local
// directory is missing, or the engine cannot sync its remote directory) has no engine id.

export type DesktopSyncMode = "twoWay" | "localToRemote" | "remoteToLocal" | "localBackup" | "remoteBackup"

// The native host that runs the sync engine. `retryAt` is epoch ms.
export type DesktopSyncHostState =
	| { state: "off" }
	| { state: "starting" }
	| { state: "running" }
	| { state: "restarting"; retryAt: number }
	| { state: "failed"; reason: "crashLoop" | "addonMissing" | "baselineInUse" | "keychainLocked" }

// `preparing`: a pair moved from the previous app, waiting for the cloud directory to be read before it starts.
// `waitingForCloud`: a pass waits for the cloud directory's listing; `indexing`: a pass reads the local directory;
// `offline`: the last pass could not reach the server; `remoteRootDeleted`: the pair's cloud directory was deleted or
// trashed, it syncs again once the directory is restored.
export type DesktopSyncPhase =
	| "idle"
	| "syncing"
	| "paused"
	| "preparing"
	| "review"
	| "waitingForRoot"
	| "unsupported"
	| "error"
	| "waitingForCloud"
	| "indexing"
	| "offline"
	| "remoteRootDeleted"

// Why the engine refused for good a pair it had to add (a migrated one, or one a baseline reset lost): the local
// directory cannot be a root, the cloud directory is gone, or the pair overlaps another one on this device or in the
// cloud, or another pair has the same directories. `refusedWholeDrive`: a migrated pair of the whole drive overlaps the
// other pairs, so it is never started. The pair is kept (not synced) until the notice is dismissed, which removes it.
// With `refusedLocalRoot`, the pair's `rootProblem` says why.
export type DesktopSyncNotice =
	| "refusedLocalRoot"
	| "refusedRemoteMissing"
	| "refusedLocalOverlap"
	| "refusedRemoteOverlap"
	| "refusedWholeDrive"
	| "refusedModeConflict"

// The sync locale's key for each notice: filen-web shows it, the desktop e2e harness finds it by that text.
export const SYNC_NOTICE_KEY = {
	refusedLocalRoot: "noticeRefusedLocalRoot",
	refusedRemoteMissing: "noticeRefusedRemoteMissing",
	refusedLocalOverlap: "noticeRefusedLocalOverlap",
	refusedRemoteOverlap: "noticeRefusedRemoteOverlap",
	refusedWholeDrive: "noticeRefusedWholeDrive",
	refusedModeConflict: "noticeRefusedModeConflict"
} as const satisfies Record<DesktopSyncNotice, string>

// Why a pair moved from the previous app waits (preparing) for the user: its root .filenignore cannot be written or
// read as text, it syncs the whole drive (started only on request), or the cloud directory's listing is slow.
export type DesktopSyncHold = "ruleFileUnwritable" | "ruleFileUndecodable" | "driveRoot" | "cloudListingSlow"

// The holds that wait for the user; a slow cloud listing clears by itself.
export const SYNC_ATTENTION_HOLDS: ReadonlySet<DesktopSyncHold> = new Set(["ruleFileUnwritable", "ruleFileUndecodable", "driveRoot"])

// What a hold offers: `retry` tries again now, `startAnyway` starts a drive-root pair.
export type DesktopSyncHoldAction = "retry" | "startAnyway"

// Told once, dismissed for good: the pair now keeps replaced and deleted local files in its bin.
export type DesktopSyncInfoNotice = "localTrashNowOn"

// Why a pass held back part of its work: a side out of room, the server out of reach, or its certificate not
// verified (`certificateUnverified`: an intercepting proxy, or a CA the system does not trust). `remoteRootDeleted`:
// the pair's cloud directory was deleted or trashed; the engine keeps retrying and syncs again once it is restored.
export type DesktopSyncHalt = "localStorageFull" | "remoteStorageFull" | "offline" | "certificateUnverified" | "remoteRootDeleted"

// What a pass does before it starts: waits for the cloud listing, or reads the local directory. The "to hash" figures
// grow as the read goes.
export type DesktopSyncStage =
	| { kind: "waitingForCloud" }
	| { kind: "indexing"; entries: number; filesToHash: number; bytesToHash: number; filesHashed: number; bytesHashed: number }

// Pairs of the previous app that could not be read, and duplicates merged into one.
export interface DesktopSyncImportNote {
	dropped: number
	merged: number
}

// Why deletions were held back for approval.
// restoreUnfinished: a restore of held deletions has not landed yet, so what it would put back stays held.
export type DesktopSyncHeldReason =
	| "scanIncomplete"
	| "firstSyncWithDeletions"
	| "remoteUnconverged"
	| "remoteEmptied"
	| "exceededThreshold"
	| "restoreUnfinished"

// Why the approval or restoration of held deletions was not carried out whole; the batch, or what is left of it, stays
// held.
// approvalRefused: the cloud listing could not be trusted; the engine keeps the approval and applies it once it can.
// approvalPartial: some or all were left out, as paths of the directory could not be read.
// restoreRefused: the deletions may never have happened, so nothing was put back.
export type DesktopSyncDeletionDecision = "approvalRefused" | "approvalPartial" | "restoreRefused"

// Why a pass applies nothing: two items on one side resolve to the same path (only a mode switch adopting the
// destination across such a pair refuses).
export type DesktopSyncRefusal = "remoteCollision" | "localCollision"

// What a dry run would do. `skippedSymlinks` are no part of `unsyncable`.
export interface DesktopSyncPlanSummary {
	actions: number
	uploadBytes: number
	downloadBytes: number
	heldDeletions: number
	heldReason: DesktopSyncHeldReason | null
	conflicts: number
	unsyncable: number
	skippedSymlinks: number
	ignored: number
	refused: DesktopSyncRefusal | null
}

// `overwrites`: a migrated one-way pair would replace a lot on its destination.
export type DesktopSyncReviewFinding = "uploads" | "downloads" | "conflicts" | "heldDeletions" | "refused" | "unconverged" | "overwrites"

// The sync locale's key for each review finding, as SYNC_NOTICE_KEY.
export const SYNC_FINDING_KEY = {
	uploads: "findingUploads",
	downloads: "findingDownloads",
	conflicts: "findingConflicts",
	heldDeletions: "findingHeldDeletions",
	refused: "findingRefused",
	unconverged: "findingUnconverged",
	overwrites: "findingOverwrites"
} as const satisfies Record<DesktopSyncReviewFinding, string>

// A pair kept paused until the user looked at what its first run would do. `summary` is null when the remote side
// never converged.
export interface DesktopSyncReview {
	reason: "migrated" | "baselineReset"
	findings: DesktopSyncReviewFinding[]
	summary: DesktopSyncPlanSummary | null
}

// `retry`: where it stands on the network while the SDK holds it; absent while it moves.
export interface DesktopSyncTransfer {
	relPath: string
	direction: "upload" | "download"
	bytes: number
	total: number
	retry?: TransferRetryState
}

// `skippedSymlinks` is no issue (see DesktopSyncSkippedSymlink), so no part of `unsyncable`. `failed` is how many
// problems the engine remembers of the pair (see `problems`) but an unreachable server's, which the engine keeps trying
// and the pair shows as offline. They include the `unsyncable` items but for `unsyncableUnlisted` of them: those that
// failed again and again under a directory that failed in the same sync, whose problem covers them.
export interface DesktopSyncIssueCounts {
	conflicts: number
	heldDeletions: number
	unsyncable: number
	unsyncableUnlisted: number
	skippedSymlinks: number
	failed: number
}

export interface DesktopSyncPair {
	id: string
	name: string
	localRoot: string
	// The remote directory's uuid.
	remoteRoot: string
	mode: DesktopSyncMode
	paused: boolean
	phase: DesktopSyncPhase
	progress: { done: number; total: number } | null
	// The files moving now, newest first; at most 16.
	transfers: DesktopSyncTransfer[]
	// Epoch ms of the last completed pass this run saw.
	lastSyncedAt: number | null
	lastError: string | null
	// A pass that retryAll asked for has yet to end.
	retrying: boolean
	// Names the last retry asked for, another for each (0 before one): `retryOutcome` is that retry's, so a page tells
	// each outcome once, also one whose retry it never saw running.
	retryId: number
	// How the last retry went once its pass ended; null while one runs, and for one that ended without a pass (a pause,
	// a stopped watch).
	retryOutcome: DesktopSyncRetryOutcome | null
	// Another on every change to the pair's problems: pages read under different ones do not add up to the list. Null
	// before they were first counted.
	problemsRevision: string | null
	issues: DesktopSyncIssueCounts
	// Why a watcher no longer hears every change as it happens, null while it does; the periodic passes cover it. The
	// local reason stays for the life of the watch, the remote one clears once the subscription is back.
	degraded: { local: string | null; remote: string | null }
	stage: DesktopSyncStage | null
	halted: DesktopSyncHalt | null
	refused: DesktopSyncRefusal | null
	// What became of the user's last decision on the deletions held now; absent when there is nothing to say of it.
	deletionDecision?: DesktopSyncDeletionDecision
	review: DesktopSyncReview | null
	notices: DesktopSyncNotice[]
	rootProblem: DesktopSyncRootProblem | null
	holds: DesktopSyncHold[]
	info: DesktopSyncInfoNotice[]
}

export interface DesktopSyncOverview {
	host: DesktopSyncHostState
	pairs: DesktopSyncPair[]
	importNote: DesktopSyncImportNote | null
}

export type DesktopSyncActivityKind =
	| "uploaded"
	| "downloaded"
	| "createdRemoteDirectory"
	| "createdLocalDirectory"
	| "trashedRemote"
	| "deletedLocal"
	| "movedRemote"
	| "movedLocal"
	| "binned"
	| "failed"
	| "conflict"
	| "deletionsHeld"
	| "passFailed"
	| "passCompleted"

export interface DesktopSyncActivity {
	seq: number
	pairId: string
	// Epoch ms.
	at: number
	kind: DesktopSyncActivityKind
	relPath?: string
	to?: string
	detail?: string
}

export type DesktopSyncPlanList = "actions" | "held" | "conflicts" | "unsyncable" | "skippedSymlinks" | "ignored"

export type DesktopSyncNodeKind = "file" | "directory"

export type DesktopSyncActionKind =
	| "upload"
	| "download"
	| "createRemoteDirectory"
	| "createLocalDirectory"
	| "moveRemote"
	| "moveLocal"
	| "trashRemote"
	| "deleteLocal"
	| "adoptBaseline"

// `to` is a move's destination; `size` is null for directories and sizes neither side reported.
export interface DesktopSyncPlanAction {
	relPath: string
	kind: DesktopSyncActionKind
	to: string | null
	node: DesktopSyncNodeKind
	size: number | null
}

// Where a resolution put the copy that lost, at most one set: `quarantined` is the bin path keepRemote moved this
// device's differing copy to, `keptAs` the relative path keepBoth kept this device's copy at.
export interface DesktopSyncConflictResolved {
	quarantined: string | null
	keptAs: string | null
}

// A side is null where that side deleted the path.
export interface DesktopSyncConflict {
	relPath: string
	local: DesktopSyncNodeKind | null
	remote: DesktopSyncNodeKind | null
}

// A conflict the pair holds, with the resolutions that can clear it (in the order keepLocal, keepRemote, keepBoth):
// a backup mode's file-versus-directory conflict refuses the others as `resolutionRefused`.
export interface DesktopSyncHeldConflict extends DesktopSyncConflict {
	resolutions: DesktopSyncResolution[]
}

export type DesktopSyncUnsyncableReason =
	| "invalidName"
	| "repeatedFailure"
	| "remoteUndecodable"
	| "remoteInvalidName"
	| "remoteNameNotStorable"
	| "remoteBrokenParent"
	| "localNameCollision"
	| "remoteNameCollision"
	| "remoteContentHashMismatch"

export interface DesktopSyncUnsyncable {
	relPath: string
	reason: DesktopSyncUnsyncableReason
	detail: string | null
}

// A directory left alone on both sides because it syncs under another path, `target` (relative to the root): a local
// symlink to a directory inside the root or to one outside it that another link leads to, or a directory below such a
// link.
export interface DesktopSyncSkippedSymlink {
	relPath: string
	target: string
}

// `dir` is the directory of the `.filenignore` holding `pattern` ("" is the pair's root), for level "file" only.
// `tracked`: the path was synced before and is no longer.
export interface DesktopSyncIgnored {
	relPath: string
	level: "default" | "user" | "file"
	dir: string | null
	pattern: string
	tracked: boolean
}

// Why something is wrong with a pair, as the engine classifies it (its SyncProblemCause).
export const DESKTOP_SYNC_PROBLEM_CAUSES = [
	"accessDenied",
	"fileInUse",
	"writeRefused",
	"readOnlyDisk",
	"fileChanging",
	"linkUnusable",
	"outsideLink",
	"nameNotAllowed",
	"nameCollision",
	"nameUnusableHere",
	"remoteItemUnreadable",
	"contentMismatch",
	"serverError",
	"ignoreLineInvalid",
	"ignoreFileUnusable",
	"syncFolderUnavailable",
	"cloudFolderMissing",
	"deviceFull",
	"accountFull",
	"serverUnreachable",
	"certificateRejected",
	"signedOut",
	"driveBusy",
	"cloudLoading",
	"internal",
	"unknown"
] as const

export type DesktopSyncProblemCause = (typeof DESKTOP_SYNC_PROBLEM_CAUSES)[number]

// One thing the engine remembers is wrong with a pair, across passes and restarts, until a pass sees it ended. `key`
// names it for as long as it is the same thing; `relPath` is "" for the pair as a whole. `detail` is the error in the
// engine's own words, in English. `retryPending`: a retry was asked for that no pass has got to yet.
export interface DesktopSyncProblem {
	key: string
	relPath: string
	cause: DesktopSyncProblemCause
	detail: string
	retryPending: boolean
}

// A page of a pair's problems. `more`: the engine remembers no more than 10,000 of a pair, and there are more.
// `revision` changes with every change to the problems: pages of different revisions do not add up to the list.
export interface DesktopSyncProblemPage extends DesktopSyncEntries<DesktopSyncProblem> {
	more: boolean
	revision: string
}

// The most one `problems` read returns (the engine's page limit): Copy reads them in one go.
export const DESKTOP_SYNC_PROBLEMS_KEPT = 1000

export type DesktopSyncRetryOutcome = "resolved" | "remaining" | "failed"

export type DesktopSyncPlanPage =
	| { list: "actions" | "held"; total: number; entries: DesktopSyncPlanAction[] }
	| { list: "conflicts"; total: number; entries: DesktopSyncConflict[] }
	| { list: "unsyncable"; total: number; entries: DesktopSyncUnsyncable[] }
	| { list: "skippedSymlinks"; total: number; entries: DesktopSyncSkippedSymlink[] }
	| { list: "ignored"; total: number; entries: DesktopSyncIgnored[] }

// A path the local read could not vouch for, which holds every deletion of the pass. `kind` is the I/O error kind
// (such as "PermissionDenied") of an unreadable one.
export interface DesktopSyncScanGap {
	relPath: string
	cause: "unreadable" | "changedDuringScan" | "nonUtf8Name"
	kind: string | null
}

// The deletions the last pass held back, the token that approves exactly them, and the paths that left its read
// incomplete (the first 100 of `gapsTotal`).
export interface DesktopSyncHeldDeletions {
	passToken: string | null
	reason: DesktopSyncHeldReason | null
	total: number
	entries: DesktopSyncPlanAction[]
	gaps: DesktopSyncScanGap[]
	gapsTotal: number
}

export type DesktopSyncErrorCode =
	| "hostUnavailable"
	| "timeout"
	| "unauthenticated"
	| "pairNotFound"
	| "planExpired"
	| "rootExpired"
	| "rootRefused"
	| "localRootMissing"
	// Nothing was moved to the pair's bin yet, so there is no directory to show.
	| "binMissing"
	| "localRootUnsupported"
	| "localRootChanged"
	| "remoteRootMissing"
	| "localRootInUse"
	| "localRootNested"
	| "localRootContains"
	| "remoteRootInUse"
	| "remoteRootNested"
	| "remoteRootContains"
	| "modeConflict"
	| "invalidIgnore"
	| "resolutionRefused"
	| "preparationExpired"
	| "canceled"
	| "unknown"

// `pairId`: the other pair an overlap refusal names. `line`: the first ignore line that does not parse (1-based).
export interface DesktopSyncError {
	code: DesktopSyncErrorCode
	pairId?: string
	line?: number
	message?: string
}

// Why a chosen local directory cannot be a pair's root.
export type DesktopSyncRootProblem =
	| "notDirectory"
	| "notWritable"
	| "filesystemRoot"
	| "homeDirectory"
	| "appData"
	| "temporary"
	| "insidePair"
	| "containsPair"
	| "insideMount"
	| "containsMount"
	// Inside or around the directory Filen in File Explorer (Windows) keeps the drive in.
	| "fileProviderRoot"

// A root inside a directory another app syncs: allowed, but both apps then write the same files.
export type DesktopSyncRootWarning = "iCloud" | "cloudStorage" | "oneDrive"

// `id` stands for the chosen directory in a later preparePair; the page never sends a path back.
export type DesktopSyncLocalRootChoice =
	| { status: "canceled" }
	| { status: "refused"; path: string; problem: DesktopSyncRootProblem }
	| { status: "ok"; id: string; path: string; name: string; warnings: DesktopSyncRootWarning[] }

// A sync call that can fail for a reason the page shows.
export type DesktopSyncResult<T> = { ok: true; value: T } | { ok: false; error: DesktopSyncError }

// What replaceRemoteRoot did once it removed the old pair: the pair is on the new cloud directory, paused, or the new one could not be added (`error`) and the old one is gone all the same; its local files stay.
export type DesktopSyncReplaced = { status: "added"; pairId: string } | { status: "removed"; error: DesktopSyncError }

// A dry run held in the shell for paging; released by the page, on navigation, or after five minutes.
export interface DesktopSyncPlan {
	planId: string
	summary: DesktopSyncPlanSummary
}

// What a new pair's local directory holds, read before anything is added (nothing is compared with the cloud yet).
// `complete: false`: something could not be read. `remoteUnverified`: the cloud directory could not be checked.
// `outsideDirectories`: links to directories outside the chosen one, which sync too. `ignored` counts the user's rules only.
export interface DesktopSyncSurvey {
	complete: boolean
	remoteUnverified: boolean
	directories: number
	files: number
	bytes: number
	outsideDirectories: number
	otherDeviceDirectories: number
	loops: number
	unreadable: number
	collisions: number
	invalidNames: number
	ignored: number
	ruleErrors: number
}

export type DesktopSyncSurveyList = "outsideDirectories" | "loops" | "unreadable" | "collisions" | "invalidNames"

// `detail`: where a link leads (outsideDirectories, loops), the error (unreadable, invalidNames) or the path that took
// the name (collisions).
export interface DesktopSyncSurveyEntry {
	relPath: string
	detail: string | null
}

// How far the check of a new pair has got: no total is known.
export interface DesktopSyncPrepareProgress {
	requestId: string
	entries: number
}

// A checked pair confirmPair adds; released by the page, on navigation or when the native host stops.
export interface DesktopSyncPreparation {
	preparationId: string
	survey: DesktopSyncSurvey
}

// What happens to the changes a backup mode kept from the destination when the pair leaves that mode.
export type DesktopSyncBacklog = "propagate" | "adoptDestination"

export type DesktopSyncResolution = "keepLocal" | "keepRemote" | "keepBoth"

// A bulk resolution: `failed` paths are still conflicts.
export interface DesktopSyncResolvedConflicts {
	resolved: number
	failed: number
}

// `localRootId` is the id chooseLocalDirectory issued.
export interface DesktopSyncNewPair {
	localRootId: string
	remoteRoot: string
	mode: DesktopSyncMode
	name: string
}

export interface DesktopSyncEntries<T> {
	total: number
	entries: T[]
}

// The device-wide ignore rules the user wrote, and the engine's built-in ones (read-only).
export interface DesktopSyncUserIgnore {
	text: string
	defaults: string[]
}

// Pair ids are DesktopSyncPair.id. Overview and activity reach a page only while it listens; listening is what
// keeps the live updates flowing. A plan is null when the remote side has not caught up yet (try again later).
export interface DesktopSync {
	overview(): Promise<DesktopSyncOverview>
	// Calls back with the latest overview right away when one is known, then on every change.
	onOverview(callback: (overview: DesktopSyncOverview) => void): () => void
	// The pair's latest entries this run, newest first; at most 200.
	activity(pairId: string, limit: number): Promise<DesktopSyncActivity[]>
	onActivity(callback: (entries: DesktopSyncActivity[]) => void): () => void
	chooseLocalDirectory(): Promise<DesktopSyncLocalRootChoice>
	// Checks the pair's directory, which can take minutes; nothing is added. `requestId` is a uuid the page makes, for
	// cancelPrepare (the call then answers `canceled`) and onPrepareProgress.
	preparePair(requestId: string, pair: DesktopSyncNewPair): Promise<DesktopSyncResult<DesktopSyncPreparation>>
	cancelPrepare(requestId: string): Promise<void>
	onPrepareProgress(callback: (progress: DesktopSyncPrepareProgress) => void): () => void
	// `limit` at most 200.
	preparationPage(
		preparationId: string,
		list: DesktopSyncSurveyList,
		offset: number,
		limit: number
	): Promise<DesktopSyncResult<DesktopSyncEntries<DesktopSyncSurveyEntry>>>
	releasePreparation(preparationId: string): Promise<void>
	// Adds the pair as it was checked and starts it. `started: false`: it was added but could not start, and stays paused.
	confirmPair(preparationId: string): Promise<DesktopSyncResult<{ pairId: string; started: boolean }>>
	startPair(pairId: string): Promise<DesktopSyncResult<null>>
	// The files stay on both sides.
	removePair(pairId: string): Promise<DesktopSyncResult<null>>
	// The pair is removed and added again on `remoteRoot` with the same local directory, mode and name,
	// paused; startPair starts it, removePair cancels. `ok: false` only before anything was removed, with
	// the pair kept.
	replaceRemoteRoot(pairId: string, remoteRoot: string): Promise<DesktopSyncResult<DesktopSyncReplaced>>
	pausePair(pairId: string): Promise<DesktopSyncResult<null>>
	resumePair(pairId: string): Promise<DesktopSyncResult<null>>
	// `backlog` is required when leaving a backup mode and ignored otherwise.
	setMode(pairId: string, mode: DesktopSyncMode, backlog: DesktopSyncBacklog | null): Promise<DesktopSyncResult<null>>
	renamePair(pairId: string, name: string): Promise<DesktopSyncResult<null>>
	syncNow(pairId: string): Promise<DesktopSyncResult<null>>
	plan(pairId: string): Promise<DesktopSyncResult<DesktopSyncPlan | null>>
	// `limit` at most 200.
	planPage(planId: string, list: DesktopSyncPlanList, offset: number, limit: number): Promise<DesktopSyncResult<DesktopSyncPlanPage>>
	releasePlan(planId: string): Promise<void>
	conflicts(pairId: string, offset: number, limit: number): Promise<DesktopSyncResult<DesktopSyncEntries<DesktopSyncHeldConflict>>>
	resolveConflict(
		pairId: string,
		relPath: string,
		resolution: DesktopSyncResolution
	): Promise<DesktopSyncResult<DesktopSyncConflictResolved>>
	// Resolves at most `count` of the pair's conflicts, as listed when called, the same way one after another; the
	// overview's count drops as they go.
	resolveConflicts(
		pairId: string,
		resolution: DesktopSyncResolution,
		count: number
	): Promise<DesktopSyncResult<DesktopSyncResolvedConflicts>>
	heldDeletions(pairId: string): Promise<DesktopSyncResult<DesktopSyncHeldDeletions>>
	approveDeletions(pairId: string, passToken: string): Promise<DesktopSyncResult<null>>
	// The held deletions come undone instead: what they deleted is put back from the other side (or the pair's bin).
	restoreDeletions(pairId: string, passToken: string): Promise<DesktopSyncResult<null>>
	retryPath(pairId: string, relPath: string): Promise<DesktopSyncResult<null>>
	// Every path that kept failing is tried again on a pass that starts now.
	retryAll(pairId: string): Promise<DesktopSyncResult<null>>
	// What the engine remembers is wrong with the pair, the pair's own problems first (`issues.failed` counts them).
	problems(pairId: string, offset: number, limit: number): Promise<DesktopSyncResult<DesktopSyncProblemPage>>
	// From the last pass this run saw; null before one, when only a dry run (plan) lists them.
	unsyncablePaths(
		pairId: string,
		offset: number,
		limit: number
	): Promise<DesktopSyncResult<DesktopSyncEntries<DesktopSyncUnsyncable> | null>>
	// From the same report as unsyncablePaths.
	skippedSymlinks(
		pairId: string,
		offset: number,
		limit: number
	): Promise<DesktopSyncResult<DesktopSyncEntries<DesktopSyncSkippedSymlink> | null>>
	ignoredPaths(pairId: string, offset: number, limit: number): Promise<DesktopSyncResult<DesktopSyncEntries<DesktopSyncIgnored>>>
	userIgnore(): Promise<DesktopSyncResult<DesktopSyncUserIgnore>>
	// Rejected as `invalidIgnore` with the first bad line.
	setUserIgnore(text: string): Promise<DesktopSyncResult<null>>
	// Opens the pair's directory, or its bin: where the engine moves replaced and deleted local files.
	reveal(pairId: string, target: "root" | "bin"): Promise<DesktopSyncResult<null>>
	dismissNotice(pairId: string, notice: DesktopSyncNotice): Promise<void>
	holdAction(pairId: string, action: DesktopSyncHoldAction): Promise<DesktopSyncResult<null>>
	dismissInfo(pairId: string, notice: DesktopSyncInfoNotice): Promise<void>
	dismissImportNote(): Promise<void>
	// Starts the native host again after it failed.
	retryHost(): void
	// A pair to show, from a clicked notification. Calls back with what was asked before subscribing.
	onOpenPair(callback: (pairId: string) => void): () => void
}

// Mounts: the network drive and the protocols the drive is served over, all run by one rclone in the native host.

export type DesktopServeProtocol = "webdav" | "s3" | "ftp" | "sftp" | "http" | "restic" | "nfs"

export type DesktopMountsRole = "drive" | DesktopServeProtocol

export type DesktopMountsRoleState = "off" | "starting" | "running" | "stopping" | "error"

// What mounts the drive: macFUSE when installed, else rclone's NFS mount (macOS); WinFsp; Linux fuse3. `installable`:
// the app ships an installer for the missing one.
export type DesktopFuseStatus =
	| { state: "ready"; provider: "macFuse" | "nfsMount" | "winFsp" | "fuse3" }
	| { state: "missing"; installable: boolean }

export type DesktopMountsErrorCode =
	| "hostUnavailable"
	| "fuseMissing"
	| "mountPointInvalid"
	| "mountPointNotEmpty"
	| "mountPointInUse"
	| "driveLetterInUse"
	| "portInUse"
	| "addressUnavailable"
	| "authRequired"
	| "uploadsPending"
	| "unsupportedProtocol"
	| "binaryInvalid"
	| "unauthenticated"
	| "timeout"
	| "mountPointExpired"
	| "credentialsInvalid"
	| "credentialsWeak"
	| "acknowledgementRequired"
	// The drive was unmounted outside the app (by the user or the OS).
	| "driveUnmounted"
	// rclone stopped by itself too often; the roles are not restarted.
	| "daemonUnstable"
	| "unknown"

export interface DesktopMountsError {
	code: DesktopMountsErrorCode
	message?: string
}

export type DesktopMountsResult<T> = { ok: true; value: T } | { ok: false; error: DesktopMountsError }

// Told once until dismissed, each for an old (3.x) setting this app could not keep: serve credentials were made anew
// (the old ones are gone or cannot be served); a server's old address cannot be listened on, so it is off; the old
// mount point cannot be used; the old client's caches still hold uploads, or uploads that failed; a server's
// certificate was made anew.
export type DesktopMountsNotice =
	| "credentialsRegenerated"
	| "addressInvalid"
	| "mountPointInvalid"
	| "legacyUploadsPending"
	| "legacyCacheErrored"
	| "certificateRegenerated"

// `mountPoint` (macOS, Linux) or `driveLetter` (Windows, "D".."Z").
export interface DesktopDrive {
	enabled: boolean
	state: DesktopMountsRoleState
	mountPoint: string | null
	driveLetter: string | null
	readOnly: boolean
	error: DesktopMountsError | null
}

// `address` is the IP the server listens on and `addressKind` how far it reaches; `httpsCapable` says whether the
// protocol can be served over https at all; `authenticated` is false for nfs only.
export interface DesktopServe {
	protocol: DesktopServeProtocol
	enabled: boolean
	state: DesktopMountsRoleState
	address: string
	addressKind: DesktopListenAddress["kind"]
	port: number
	httpsCapable: boolean
	https: boolean
	readOnly: boolean
	authenticated: boolean
	url: string | null
	tlsFingerprint: string | null
	error: DesktopMountsError | null
}

// The VFS cache every mount and server shares.
export interface DesktopVfsTuning {
	cacheMaxGiB: number
	cacheMinFreeGiB: number
	cacheMaxAgeHours: number
	dirCacheSeconds: number
}

// The cache every mount and server shares. `usedBytes` and `freeBytes` are null while unmeasured (refreshCacheUsage).
// `parkedUploads`: files not uploaded yet when the last role that uploads them (a read-only one and restic do not) went or
// failed; they upload once such a role runs again, and count as neither pending nor errored until then.
export interface DesktopMountsCache {
	usedBytes: number | null
	freeBytes: number | null
	pendingUploads: number
	erroredFiles: number
	parkedUploads?: number
}

export interface DesktopMountsOverview {
	host: DesktopSyncHostState
	// false: this build has no usable rclone, so nothing can be mounted or served (enabled roles report
	// `binaryInvalid`).
	available: boolean
	// null until it was looked up.
	fuse: DesktopFuseStatus | null
	// What Linux lacks to mount: the fuse3 package, or the FUSE device itself (a container or sandbox, which no
	// package fixes); null elsewhere and when nothing is missing.
	fuseGap: "fuse3" | "device" | null
	drive: DesktopDrive
	serves: DesktopServe[]
	// The protocols this platform offers.
	protocols: DesktopServeProtocol[]
	cache: DesktopMountsCache
	tuning: DesktopVfsTuning
	notices: DesktopMountsNotice[]
}

// `speed` in bytes per second.
export interface DesktopMountsStats {
	transfers: { name: string; bytes: number; total: number; speed: number }[]
	uploadsInProgress: number
	uploadsQueued: number
}

// Why a chosen directory cannot be the drive's mount point.
export type DesktopMountPointProblem =
	| "notDirectory"
	| "notEmpty"
	| "symlink"
	| "outsideHome"
	| "homeDirectory"
	| "appData"
	| "temporary"
	| "insidePair"
	| "containsPair"
	// Inside or around the directory Filen in File Explorer (Windows) keeps the drive in.
	| "fileProviderRoot"

// `id` stands for the chosen directory in a later setDrive; the page never sends a path back.
export type DesktopMountPointChoice =
	| { status: "canceled" }
	| { status: "refused"; path: string; problem: DesktopMountPointProblem }
	| { status: "ok"; id: string; path: string }

// The credentials a server takes: a user and password, or (s3) an access key pair. nfs takes none.
export type DesktopCredentialProtocol = Exclude<DesktopServeProtocol, "nfs">

export type DesktopServeCredentials =
	| { kind: "basic"; user: string; password: string }
	| { kind: "s3"; accessKeyId: string; secretAccessKey: string }

// An address a server can listen on: loopback, one LAN interface's IPv4 address, or every interface ("0.0.0.0").
export interface DesktopListenAddress {
	address: string
	kind: "loopback" | "lan" | "all"
	interface: string | null
}

// `mountPointId` is the id chooseMountPoint issued (macOS, Linux); `driveLetter` one of driveLetters() (Windows).
// Enabling without either takes the default: `~/Filen`, or the first free letter from X down.
export interface DesktopDrivePatch {
	enabled?: boolean
	mountPointId?: string
	driveLetter?: string
	readOnly?: boolean
}

// `address` is one of listenAddresses(). Moving a server off loopback turns https on unless the patch says otherwise.
// nfs runs only on loopback and only with `acknowledgeUnauthenticated`.
export interface DesktopServePatch {
	enabled?: boolean
	address?: string
	port?: number
	https?: boolean
	readOnly?: boolean
	acknowledgeUnauthenticated?: boolean
}

export type DesktopFuseInstall = "installed" | "rebootRequired" | "canceled" | "failed"

// The overview reaches a page only while it listens; the stats only while it listens to them, at most once a second
// and only while a role runs.
export interface DesktopMounts {
	overview(): Promise<DesktopMountsOverview>
	// Calls back with the latest overview right away when one is known, then on every change.
	onOverview(callback: (overview: DesktopMountsOverview) => void): () => void
	stats(): Promise<DesktopMountsStats>
	onStats(callback: (stats: DesktopMountsStats) => void): () => void
	chooseMountPoint(): Promise<DesktopMountPointChoice>
	// The letters free now; empty off Windows.
	driveLetters(): Promise<DesktopMountsResult<string[]>>
	// Switching off the last role that uploads while uploads are not finished asks the user first (setServe too); "Wait"
	// changes nothing and answers ok.
	setDrive(patch: DesktopDrivePatch): Promise<DesktopMountsResult<null>>
	listenAddresses(): Promise<DesktopListenAddress[]>
	setServe(protocol: DesktopServeProtocol, patch: DesktopServePatch): Promise<DesktopMountsResult<null>>
	// Made at random the first time they are asked for.
	credentials(protocol: DesktopCredentialProtocol): Promise<DesktopMountsResult<DesktopServeCredentials>>
	// Copies one part to the clipboard without the page holding it.
	copyCredential(protocol: DesktopCredentialProtocol, part: "user" | "secret"): Promise<DesktopMountsResult<null>>
	// Refused as `credentialsInvalid` or `credentialsWeak`.
	setCredentials(protocol: DesktopCredentialProtocol, credentials: DesktopServeCredentials): Promise<DesktopMountsResult<null>>
	regenerateCredentials(protocol: DesktopCredentialProtocol): Promise<DesktopMountsResult<null>>
	// Applies to every mount and server; running ones restart.
	setTuning(tuning: DesktopVfsTuning): Promise<DesktopMountsResult<null>>
	// A page that shows the cache's size opened or its window gained focus: measures it again, at most once a minute. The
	// size arrives with the overview.
	refreshCacheUsage(): void
	// Refused as `uploadsPending` while uploads are not finished; running roles stop for it and start again.
	clearCache(): Promise<DesktopMountsResult<null>>
	// Windows: installs the bundled WinFsp (asks for administrator rights); refused as `fuseMissing` where the app
	// ships no installer.
	installFuse(): Promise<DesktopMountsResult<DesktopFuseInstall>>
	// Opens the mounted drive.
	revealDrive(): Promise<DesktopMountsResult<null>>
	// Before signing out: true to go on. With uploads from the drive pending, the shell asks the user to wait or to
	// sign out anyway (the uploads then finish when this user signs in again); the same for parked ones.
	confirmSignOut(): Promise<boolean>
	dismissNotice(notice: DesktopMountsNotice): Promise<void>
	// Starts the native host again after it failed.
	retryHost(): void
}

// Filen in Finder: the macOS File Provider extension (macOS 14 and later), one domain for the signed-in user. On Windows
// 10 version 2004 and later the same contract drives Filen in File Explorer (a Cloud Files sync root kept by a helper
// process), where `userEnabled` is true while the root is registered and `translocated` is always false; `elevated`,
// `unbranded`, `held`, `rootHeld` and `failure` are never there on macOS. Elsewhere `supported` is false (on Windows, one older than
// version 2004) and enabling is refused.
export interface DesktopFileProviderState {
	supported: boolean
	// Switched on for the signed-in user.
	enabled: boolean
	// A PIN app lock is set, which keeps the extension off.
	lockBlocked: boolean
	// macOS's own switch for the domain (System Settings); null while no domain of the user is registered.
	userEnabled: boolean | null
	// The app runs from a translocated copy or a disk image, where macOS refuses the extension; enabling is refused.
	translocated: boolean
	// Windows: the app runs as administrator (a UAC prompt accepted, the built-in Administrator, UAC off), where the
	// helper refuses to serve a sync root; enabling is refused for the run, and a switch left on serves again on the next
	// start that is not elevated. Present (true) once the helper refused to start in this run, absent before.
	elevated?: boolean
	// Windows: the root is served, but File Explorer's entries for it could not be written (another Windows account may
	// own them), so it shows without status icons and pin commands. Present (true) while the helper says so, absent
	// otherwise.
	unbranded?: boolean
	// Windows: a switch-off (or the removal of another account's root left behind) is held, as the helper could not
	// remove the root yet: some changed files in it are not all on this computer and could not be downloaded (offline),
	// or the helper failed. The root stays in File Explorer until a later try removes it (every few minutes while the app
	// runs, and at the next start). Present (true) while one is held, or while `rootHeld` is, absent otherwise.
	held?: boolean
	// Windows: the helper holds the signed-in user's root as a sign-out, an app lock or another account's sign-in left
	// it: still listed in File Explorer, but its files that are not on this computer cannot be opened (no program
	// downloads them) until it is removed or switched on again, which lifts the hold. The changes it holds still upload
	// with the session it had, where that stayed. Present (true) while the helper says so, whatever this run remembers,
	// absent otherwise; another user's root it holds is told by `held` alone.
	rootHeld?: boolean
	// Windows: why Filen in File Explorer does not run: `extensionMissing` while the helper is not in the install (always,
	// and enabling is refused), else, while switched on, the code of the last try in this run to register or list the
	// root that failed (an elevated run's but, which `elevated` tells). Absent once a register went, the helper serves the registered root again or it is off.
	failure?: DesktopFileProviderErrorCode
}

export type DesktopFileProviderErrorCode =
	| "unsupported"
	| "appLocked"
	| "noSession"
	| "translocated"
	| "extensionMissing"
	| "notFound"
	| "timeout"
	| "unknown"
	// Windows (Filen in File Explorer) only, from here on.
	// The Filen directory is not on an NTFS volume.
	| "notNtfs"
	// The Filen directory is not a path a sync root can be.
	| "rootInvalid"
	// A directory of that name exists, holds something and is not Filen's.
	| "rootNotEmpty"
	// The directory is another user's or another app's.
	| "rootInUse"
	// The directory overlaps a sync pair, the network drive or Filen's own data.
	| "rootOverlap"
	// Switching off would lose changes not uploaded yet; nothing was removed.
	| "unsyncedChanges"
	// The session was not accepted (or the server was unreachable).
	| "signInFailed"
	// Windows Credential Manager failed.
	| "credentialStore"
	// The app runs as administrator, which Windows refuses a sync root.
	| "elevated"
	// The helper process is not running or keeps failing.
	| "helperUnavailable"
	// A file in the Filen directory is open in another program, which kept it in File Explorer; nothing was removed,
	// and it may be tried again once that program closed it.
	| "fileInUse"
	// The Filen directory is not held (any more), so there was nothing to remove anyway; nothing was removed.
	| "notHeld"

// What removing the held Filen directory anyway kept. `keptIn`: the directory beside it holding what had not reached the
// drive (changed files, files not uploaded yet, conflict copies; null when nothing stayed), while downloaded copies of
// files the drive has are deleted from this computer; `kept`: how many items are there; `incomplete`: how many changed
// files only partly downloaded were saved there incomplete (their missing parts zeros), each as `<name>.incomplete`
// (null when not known: the removal only finished an earlier one); `manifest`: the text file there listing them and
// their missing ranges (null when there is none); `dropped`: how many files not all on this computer that held nothing
// the drive lacks were removed with it (still in the drive); `pendingOperations`: how many changes made on this computer
// (deletes and renames included) had not reached the drive and never will (null when not known).
export interface DesktopFileProviderAbandoned {
	keptIn: string | null
	kept: number
	incomplete: number | null
	manifest: string | null
	dropped: number
	pendingOperations: number | null
}

// `message`: the system's error domain and code, for the log only.
export interface DesktopFileProviderError {
	code: DesktopFileProviderErrorCode
	message?: string
}

export type DesktopFileProviderResult<T> = { ok: true; value: T } | { ok: false; error: DesktopFileProviderError }

export interface DesktopFileProvider {
	// Fixed for the app's run, so a page knows without asking.
	readonly supported: boolean
	state(): Promise<DesktopFileProviderState>
	// Refused where unsupported, while a PIN is set, when translocated, without a readable session, or when macOS
	// refuses the domain.
	enable(): Promise<DesktopFileProviderResult<DesktopFileProviderState>>
	// The extension forgets the session and the domain is removed with every file it replicated.
	disable(): Promise<DesktopFileProviderResult<DesktopFileProviderState>>
	// Opens the domain's directory in Finder; `notFound` while it is off or macOS has not made it yet.
	reveal(): Promise<DesktopFileProviderResult<null>>
	// Opens System Settings where extensions are switched on.
	openSettings(): Promise<void>
	// Windows only (absent elsewhere): File Explorer's context menu asked for the link or version dialog of an item of
	// the signed-in user's drive. The latest command is held until a callback subscribes.
	onExplorerCommand?(callback: (command: DesktopExplorerCommand) => void): () => void
	// Windows only (absent elsewhere), and only on the user's explicit request: removes the signed-in user's Filen
	// directory the helper holds (`rootHeld`) from File Explorer anyway, keeping beside it what had not reached the drive,
	// partly downloaded changed files saved incomplete; downloaded copies of files the drive has are deleted. What of
	// those changed files was never downloaded, and changes not carried to the drive as operations (deletes, renames), are
	// lost. `notHeld` when the helper holds none of theirs; any other failure leaves it held.
	abandon?(): Promise<DesktopFileProviderResult<DesktopFileProviderAbandoned>>
}

// A drive item a File Explorer command names, as the helper's cache holds it: a file by its current version and its
// stable id, a directory by its uuid.
export type DesktopExplorerItem = { type: "file"; uuid: string; stableUuid: string } | { type: "directory"; uuid: string }

// What the page opens for it: "share" the public link dialog (files and directories), "versions" the version history
// (files only).
export type DesktopExplorerCommand =
	| { action: "share"; item: DesktopExplorerItem }
	| { action: "versions"; item: Extract<DesktopExplorerItem, { type: "file" }> }

// Drive uploads and downloads the native host runs on real paths. SDK values cross as `stringifyEnvelope` strings
// (@filen/shared/session, bigint-safe) of the wasm shapes the page holds; main never reads them.

// stringifyEnvelope of a wasm-shaped SDK value; at most 8 KiB (a File or Dir is under 2 KiB).
export type DesktopSdkWire = string

// The variant the page already knows an item to be, so the host never has to tell untagged wasm unions apart.
export type DesktopSdkVariant =
	| "AnyFile.File"
	| "AnyFile.Shared"
	| "AnyFile.Linked"
	| "AnyNormalDir.Dir"
	| "AnyNormalDir.Root"
	| "AnyDirWithContext.Normal.Dir"
	| "AnyDirWithContext.Normal.Root"
	| "AnyDirWithContext.Shared.Dir"
	| "AnyDirWithContext.Shared.Root"
	| "AnyDirWithContext.Linked.Dir"
	| "AnyDirWithContext.Linked.Root"

export interface DesktopSdkRef {
	variant: DesktopSdkVariant
	value: DesktopSdkWire
}

export type DesktopTransferDirection = "upload" | "download"

export type DesktopTransferKind = "file" | "directory"

// "drag": a drag out of the window started it. "offline": a marked item's first download into the offline store;
// cancelling it unmarks the item. Never paused. "open": an open-in-app copy's download or a save of it back to Filen.
export type DesktopTransferOrigin = "page" | "drag" | "offline" | "open"

export type DesktopTransferErrorCode =
	| "hostUnavailable"
	| "timeout"
	| "unauthenticated"
	| "interrupted"
	| "invalidItem"
	| "localMissing"
	| "localDenied"
	| "localFull"
	| "localInUse"
	| "storageFull"
	| "unknown"

// `kind`: the SDK's error kind; `message`: for the log only.
export interface DesktopTransferError {
	code: DesktopTransferErrorCode
	kind?: string
	message?: string
}

export type DesktopTransferResult<T> = { ok: true; value: T } | { ok: false; error: DesktopTransferError }

// `group`: the transfers one call started share it. `startedAt` is epoch ms.
// `revealable`: a finished download main can show or open (false for drag temp copies and uploads).
// `itemUuid`: an "offline" row's marked item, which the Offline store's retry takes; absent on every other row.
export interface DesktopTransfer {
	id: string
	direction: DesktopTransferDirection
	kind: DesktopTransferKind
	origin: DesktopTransferOrigin
	group: string
	name: string
	parentUuid: string | null
	size: number
	bytes: number
	paused: boolean
	startedAt: number
	revealable: boolean
	itemUuid?: string
	// Where it stands on the network while the SDK holds it (TransferRetryState); absent while it moves.
	retry?: TransferRetryState
}

// `retry`: the row's retry state, sent with each of its figures (absent: none).
export interface DesktopTransferProgress {
	id: string
	size: number
	bytes: number
	retry?: TransferRetryState
}

// "completedWithErrors": a directory transfer that ended with failed or skipped entries.
export type DesktopTransferOutcome = "done" | "completedWithErrors" | "error" | "cancelled"

// `uploaded`: the File the upload created.
export type DesktopTransferEvent =
	| { t: "snapshot"; transfers: DesktopTransfer[] }
	| { t: "added"; transfers: DesktopTransfer[] }
	| { t: "progress"; updates: DesktopTransferProgress[] }
	| { t: "paused"; ids: string[]; paused: boolean }
	| { t: "settled"; id: string; outcome: DesktopTransferOutcome; error?: DesktopTransferError; uploaded?: DesktopSdkWire }
	// Whether the host has failed, so file turns cannot be had (takeTurn): sent on each change, and after the snapshot
	// while it has.
	| { t: "turns"; hostDown: boolean }

export interface DesktopDownloadItem {
	kind: DesktopTransferKind
	ref: DesktopSdkRef
	name: string
	size: number
}

// `ref`: an AnyNormalDir.Dir or AnyNormalDir.Root.
export interface DesktopUploadParent {
	uuid: string
	ref: DesktopSdkRef
}

export type DesktopTransferStart = { status: "canceled" } | { status: "started"; ids: string[] }

// A retry's start: `ids` the new rows; `skipped` holds indexes of the given ids that did not start (no record).
export interface DesktopRetryStart {
	status: "started"
	ids: string[]
	skipped: number[]
}

export type DesktopDownloadDirectoryChoice = { status: "canceled" } | { status: "chosen"; path: string }

// "hostDown": the host failed, so no turn can be had until it runs again (the page then caps its own client).
export type DesktopFileTurn = "held" | "released" | "unsupported" | "hostDown"

// Ids or uuids one call of `transfers` or `offline` takes; more go in several.
export const DESKTOP_CALL_IDS_MAX = 10_000

// `ids` in parts of one call each.
export function desktopIdParts(ids: readonly string[]): string[][] {
	const parts: string[][] = []

	for (let at = 0; at < ids.length; at += DESKTOP_CALL_IDS_MAX) {
		parts.push(ids.slice(at, at + DESKTOP_CALL_IDS_MAX))
	}

	return parts
}

export interface DesktopTransfers {
	// To the download directory pref when set, else a save dialog (one file) or a directory picker. `ask`: always the
	// directory picker ("Download to…").
	download(items: DesktopDownloadItem[], options?: { ask?: boolean }): Promise<DesktopTransferResult<DesktopTransferStart>>
	// Runs failed downloads again from what main kept of them (item, destination); a failed row's record is kept until
	// it is retried, the user signs out or 10,000 newer ones push it out. `skipped`: indexes of ids main holds no record for.
	retry(ids: string[]): Promise<DesktopTransferResult<DesktopRetryStart>>
	cancel(ids: string[]): void
	setPaused(ids: string[], paused: boolean): void
	// Calls back with a snapshot first, then with every change. Returns the unsubscribe.
	onEvents(callback: (event: DesktopTransferEvent) => void): () => void
	// Shows or opens a finished, revealable download.
	reveal(id: string): Promise<DesktopTransferResult<null>>
	open(id: string): Promise<DesktopTransferResult<null>>
	// Main's directory picker for the download directory pref; a chosen path is stored before this resolves.
	chooseDownloadDirectory(): Promise<DesktopDownloadDirectoryChoice>
	// A turn among the host's files at once for one of the page's uploads, `id` a uuid the page picks: in line with the
	// host's own transfers, resolved once had ("held"), once released before ("released"), or at once when the host's
	// SDK has no turns ("unsupported": the upload goes on without), or while the host has failed ("hostDown", also
	// pushed as a `turns` event). A turn released or of a page that went away is given back; a paused one holds no
	// place, and a resumed one goes on at once, past the limit if need be.
	takeTurn(id: string, paused: boolean): Promise<DesktopTransferResult<DesktopFileTurn>>
	releaseTurn(id: string): void
	pauseTurn(id: string, paused: boolean): void
}

// Drive items kept on this machine for offline use, in the native host's offline store. Same errors as transfers.

export type DesktopOfflineScope = "own" | "shared"

export type DesktopOfflineItemState = "downloading" | "ready" | "error"

// ref: AnyFile.File | AnyFile.Shared (file), AnyDirWithContext.Normal.Dir | .Shared.Dir | .Shared.Root (directory).
// parent: for an AnyFile.File or AnyFile.Shared, the shared-with-me directory it was listed in
// (AnyDirWithContext.Shared.Dir | .Shared.Root); null for own items, directories and files at the shared-with-me root.
// uuid: the item's own (as the store keys it), carried on its transfers row (DesktopTransfer.itemUuid).
export interface DesktopOfflineMarkItem {
	uuid: string
	kind: DesktopTransferKind
	ref: DesktopSdkRef
	name: string
	size: number
	parent: DesktopSdkRef | null
}

// What may be marked, as DesktopOfflineMarkItem describes it: never a drive root or a linked item. A non-null parent
// makes the item shared. The page picks items by it and the host checks every item with it.
export function markItemVariantValid(item: Pick<DesktopOfflineMarkItem, "kind" | "ref" | "parent">): boolean {
	const parent = item.parent?.variant

	if (item.kind === "directory") {
		return (
			parent === undefined &&
			(item.ref.variant === "AnyDirWithContext.Normal.Dir" ||
				item.ref.variant === "AnyDirWithContext.Shared.Dir" ||
				item.ref.variant === "AnyDirWithContext.Shared.Root")
		)
	}

	return (
		(item.ref.variant === "AnyFile.File" || item.ref.variant === "AnyFile.Shared") &&
		(parent === undefined || parent === "AnyDirWithContext.Shared.Dir" || parent === "AnyDirWithContext.Shared.Root")
	)
}

// size: bytes stored; files: files in the item (1 for a file); storedFiles: those on disk.
// stableUuid: a file item's whole-life id, read from its root entry; null for directories and shared-in files.
// error: set exactly when state is "error".
export interface DesktopOfflineItem {
	uuid: string
	kind: DesktopTransferKind
	scope: DesktopOfflineScope
	name: string
	parentUuid: string | null
	markedAt: number
	state: DesktopOfflineItemState
	error: DesktopTransferError | null
	size: number
	files: number
	storedFiles: number
	stableUuid: string | null
}

// root: the marked item it belongs to; path: relative to that item ("" for the item itself). color: wasm DirColor.
// stored: a file's copy is on disk (always true for directories). Times are epoch ms. Plain metadata, no SDK value.
// stableUuid: a file's whole-life id, null for directories and files shared with the user.
export interface DesktopOfflineEntry {
	uuid: string
	root: string
	parentUuid: string | null
	kind: DesktopTransferKind
	name: string
	path: string
	size: number
	mime: string | null
	lastModified: number | null
	created: number | null
	timestamp: number
	color: string | null
	stableUuid: string | null
	stored: boolean
}

export interface DesktopOfflineStatus {
	items: number
	errors: number
	totalBytes: number
	syncing: boolean
}

// files: stored file copies; directories: every directory of a marked tree; roots: the marked items.
export interface DesktopOfflineUuids {
	files: string[]
	directories: string[]
	roots: string[]
}

// snapshot: everything the store holds, replacing what the page has; re-read what it shows. changed: `added`/`removed`
// apply to the uuid sets; `rows` true when the store's rows changed (a uuid added or removed, or a row changed in place:
// a rename, a move, a re-root, an item's state, error or totals), so re-read what it shows; false when only `status`
// changed (a pass starting or ending), so nothing need be re-read.
export type DesktopOfflineEvent =
	| { t: "snapshot"; status: DesktopOfflineStatus; local: DesktopOfflineUuids }
	| { t: "changed"; status: DesktopOfflineStatus; added: DesktopOfflineUuids; removed: DesktopOfflineUuids; rows: boolean }

export type DesktopOfflineResult<T> = DesktopTransferResult<T>

// The most entries one search returns.
export const DESKTOP_OFFLINE_SEARCH_MAX = 500

// The longest search query, in UTF-16 code units.
export const OFFLINE_QUERY_MAX = 255

// The longest entry path the store answers with, in UTF-16 code units.
export const DESKTOP_OFFLINE_PATH_MAX = 32_767

// A search inside one marked tree: what is below `path` (relative to the item `root`, "" for the item itself).
export interface DesktopOfflineSearchWithin {
	root: string
	path: string
}

export interface DesktopOffline {
	// Needs the network. One transfers row per item (origin "offline"); an item already offline settles done.
	mark(items: DesktopOfflineMarkItem[]): Promise<DesktopOfflineResult<DesktopTransferStart>>
	// Local only; works offline.
	unmark(uuids: string[]): Promise<DesktopOfflineResult<null>>
	// Not paged, nor is listDirectory: every item, every child of the directory.
	items(): Promise<DesktopOfflineResult<DesktopOfflineItem[]>>
	// null: the store holds no such directory.
	listDirectory(uuid: string): Promise<DesktopOfflineResult<DesktopOfflineEntry[] | null>>
	// Substring of the NFC-lowercased name; query at most OFFLINE_QUERY_MAX long, limit 1..DESKTOP_OFFLINE_SEARCH_MAX.
	// `within`: only entries below that place (never the place itself), the limit applied after; null: the whole store.
	search(query: string, limit: number, within: DesktopOfflineSearchWithin | null): Promise<DesktopOfflineResult<DesktopOfflineEntry[]>>
	// Re-checks every item, own and shared, and stats every stored file first.
	syncNow(): Promise<DesktopOfflineResult<null>>
	// Re-checks the given items (the Offline section's Retry).
	retry(uuids: string[]): Promise<DesktopOfflineResult<null>>
	removeAll(): Promise<DesktopOfflineResult<null>>
	// A snapshot first (again whenever the host restarts), then every change. Returns the unsubscribe.
	onEvents(callback: (event: DesktopOfflineEvent) => void): () => void
}

// Open in the default app: a temp copy of a file, whose saves go back to Filen.

// `file`: an AnyFile.File or AnyFile.Shared, or null for an entry only the offline store holds. `writable`: saves go back
// to Filen (own files only; the host finds the current parent itself); requires `stableUuid`, the file's lineage.
export interface DesktopOpenItem {
	uuid: string
	stableUuid: string | null
	name: string
	size: number
	file: DesktopSdkRef | null
	writable: boolean
}

// fileGone / parentGone: the cloud file or its directory is gone, the edit is kept locally. storageFull: the account is
// full. refused: the upload was refused. unreadable: the cloud file could not be read (it did not decrypt), the edit is
// kept locally. copyMissing: the copy on this device (its directory too) can no longer be found. editedCopy: the cloud file was newer, the edit went up as `copyName`. savedAsVersion: a file named
// `copyName` was already there (an edited copy, or Upload to Filen…), so the edit went up as a new version of it.
export type DesktopOpenAttentionKind =
	| "fileGone"
	| "parentGone"
	| "storageFull"
	| "refused"
	| "unreadable"
	| "copyMissing"
	| "editedCopy"
	| "savedAsVersion"

// `copyName`: the edited copy's name (editedCopy, savedAsVersion only). `at` is epoch ms.
export interface DesktopOpenAttention {
	id: string
	kind: DesktopOpenAttentionKind
	name: string
	copyName: string | null
	at: number
}

// saved: a save reached Filen. attention: the whole Needs attention list, replacing the page's.
export type DesktopOpenEvent = { t: "saved"; name: string } | { t: "attention"; entries: DesktopOpenAttention[] }

export interface DesktopOpenInApp {
	// Opens a temp copy in the default app. `watching`: its saves go back to Filen.
	open(item: DesktopOpenItem): Promise<DesktopTransferResult<{ watching: boolean }>>
	attention(): Promise<DesktopOpenAttention[]>
	// Upload to Filen…: the copy as a new file (keep-both name) into `parent`.
	uploadTo(id: string, parent: DesktopUploadParent): Promise<DesktopTransferResult<null>>
	retry(id: string): Promise<DesktopTransferResult<null>>
	show(id: string): Promise<DesktopTransferResult<null>>
	// Deletes the local copy (the page confirms first) or, for editedCopy, only dismisses the entry.
	discard(id: string): Promise<DesktopTransferResult<null>>
	// An `attention` snapshot first, then every change. Returns the unsubscribe.
	onEvents(callback: (event: DesktopOpenEvent) => void): () => void
}

// The app protocol's route to a stored file's bytes: one lowercase uuid segment and an optional `type` query.
export const DESKTOP_OFFLINE_ROUTE = "/__offline/"

// An offline item's uuid as the SDK accepts it: any 128 bits of lowercase hex, not only RFC 4122 versions and variants
// (another client may have made it). Every check of an offline uuid uses this.
export const DESKTOP_OFFLINE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// Built from the route, so the url and the match never drift apart.
const DESKTOP_OFFLINE_PATH_RE = new RegExp(
	`^${DESKTOP_OFFLINE_ROUTE.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(${DESKTOP_OFFLINE_UUID_RE.source.slice(1, -1)})$`
)

export function desktopOfflineUrl(uuid: string, contentType?: string): string {
	const url = DESKTOP_OFFLINE_ROUTE + uuid

	return contentType === undefined ? url : `${url}?type=${encodeURIComponent(contentType)}`
}

// The uuid of a route pathname, or null for anything but the route followed by exactly one lowercase uuid.
export function desktopOfflineUuidOf(pathname: string): string | null {
	return DESKTOP_OFFLINE_PATH_RE.exec(pathname)?.[1] ?? null
}

// The drag image: a PNG of at most 640×160 CSS px, `scale` (at most 3) device pixels per CSS px.
export const DESKTOP_DRAG_IMAGE_LIMITS = { bytes: 2 * 1024 ** 2, width: 640, height: 160, scale: 3 } as const

export interface DesktopDragImage {
	png: Uint8Array
	width: number
	height: number
	scale: number
}

// Why a drag-out was refused. "tooLarge"/"tooMany": past a staged copy's 512 MiB / 2,000 entries (Linux) or past
// Windows' 10,000 descriptors; "pathTooLong": a Windows path past 259 UTF-16 units; "offline": decided by the page's
// own online state, never sent by main; "unavailable": no addon, no host, or signed out.
export type DesktopDragRefusal =
	| { reason: "tooLarge"; bytes: number; limit: number }
	| { reason: "tooMany"; entries: number; limit: number }
	| { reason: "pathTooLong"; path: string }
	| { reason: "offline" }
	| { reason: "unavailable" }

export type DesktopDragPrepared = { id: string } | { refused: DesktopDragRefusal }

// "ended": the OS drag finished without telling drop from cancel (Linux). "notReady": the items are still being staged.
export type DesktopDragOutcome = "dropped" | "cancelled" | "ended" | "notReady" | "failed"

export type DesktopDragState =
	| { id: string; state: "staging"; bytes: number; total: number }
	| { id: string; state: "ready" }
	| { id: string; state: "ended"; outcome: DesktopDragOutcome }

// Drive items dragged out of the window onto the OS. The page prepares once the pointer leaves the window, then begins
// the OS drag with the id; an id answers only the page that prepared it.
export interface DesktopDrag {
	prepare(request: { items: DesktopDownloadItem[] }): Promise<DesktopDragPrepared>
	begin(request: { id: string; image: DesktopDragImage }): Promise<DesktopDragOutcome>
	// An unbegun id ends with "cancelled"; a begun one is the OS's to end.
	release(id: string): void
	// Calls back with the latest state of every live id first, then on every change. Returns the unsubscribe.
	onState(callback: (state: DesktopDragState) => void): () => void
}
