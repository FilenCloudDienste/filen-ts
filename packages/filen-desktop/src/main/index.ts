import {
	app,
	autoUpdater as squirrel,
	BrowserWindow,
	clipboard,
	dialog,
	ipcMain,
	type IpcMainInvokeEvent,
	Menu,
	type MessageBoxOptions,
	type MessageBoxReturnValue,
	type MessageBoxSyncOptions,
	type NativeImage,
	net,
	nativeImage,
	type OpenDialogOptions,
	type OpenDialogReturnValue,
	nativeTheme,
	type SaveDialogOptions,
	type SaveDialogReturnValue,
	Notification,
	powerMonitor,
	protocol,
	safeStorage,
	screen,
	session,
	shell,
	systemPreferences,
	Tray,
	utilityProcess,
	webContents,
	type WebContents,
	type WebFrameMain
} from "electron"
import { existsSync, readFileSync, watch as watchFs } from "node:fs"
import { copyFile, lstat, mkdir, readdir, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises"
import { lookup } from "node:dns/promises"
import { createRequire } from "node:module"
import os from "node:os"
import { type } from "arktype"
import path from "node:path"
import type {
	DesktopExplorerCommand,
	DesktopLogsExport,
	DesktopMediaTransport,
	DesktopMenuAction,
	DesktopMountsRole,
	DesktopNotificationTarget,
	DesktopPlatform,
	DesktopSyncHostState,
	DesktopUpdateState,
	DesktopZoomStep,
	TitleBarStyle,
	WindowState
} from "@filen/shared/desktop"
import { desktopPinSchema } from "@filen/shared/desktopLock"
import { localName } from "@filen/shared/localName"
import { CHANNELS } from "../shared/channels.ts"
import { desktopIdentity, desktopVariant } from "../shared/desktopVariant.ts"
import type { FromNative, NativeAggregate } from "../shared/nativeProtocol.ts"
import { offlineStatusPath } from "../shared/offlineLayout.ts"
import { JOURNAL_FILE, openCopiesRoot } from "../shared/tempLayout.ts"
import { type AppLock, inactivityLock, loadAppLock, setPin } from "./appLock.ts"
import { registerAssistantIpc } from "./assistant/ipc.ts"
import { createAssistantService } from "./assistant/service.ts"
import { atomicFile, codedError, errorCode, errorMessage, readStoreFile, type StoreFileRead, writeAtomicSync } from "./atomicFile.ts"
import { runningAppImage } from "./appImage.ts"
import { autostartFile, repairAutostart, setAutostart } from "./autostart.ts"
import {
	BUSY_CONFIRM_PROCEED,
	busyConfirmOptions,
	FINDER_OFF_ANYWAY,
	finderOffOptions,
	lastRoleOffOptions,
	openCopiesSignOutOptions,
	PARKED_SIGN_OUT,
	parkedSignOutOptions,
	SIGN_OUT_ANYWAY,
	TURN_OFF_ANYWAY
} from "./confirmDialogs.ts"
import { BADGE_DOT_SIZE, badgeDotBitmap, createBadge } from "./badge.ts"
import { parseHeaders } from "./headers.ts"
import { createFileLog } from "./fileLog.ts"
import { createDragOutAddon, type DragOutAddonMac } from "./dragOut/addon.ts"
import { createDragOutAddonWin } from "./dragOut/addonWin.ts"
import { registerDragOutIpc } from "./dragOut/ipc.ts"
import { createQuitAfterDrag } from "./dragOut/quit.ts"
import { createDragOutService, type DragOutNative } from "./dragOut/service.ts"
import { DragSessions } from "./dragOut/session.ts"
import { createDragTemp } from "./dragOut/temp.ts"
import {
	cloudFilesHelperMissing,
	createFileProviderAddon,
	type FileProviderAddonContext,
	fileProviderSupported as fileProviderSupportedOn
} from "./fileProvider/addon.ts"
import {
	abandonedOf,
	type CloudFilesAddon,
	type CloudFilesNotice,
	createCloudFilesAddon,
	reservedCloudFilesRoots,
	sweepAtLaunch
} from "./fileProvider/cloudFiles/addon.ts"
import { CloudFilesError } from "./fileProvider/cloudFiles/errors.ts"
import {
	createExplorerCommands,
	type ExplorerCommands,
	explorerStartsHidden,
	launchExplorerCommand,
	onSecondInstance,
	requestInstanceLock
} from "./fileProvider/cloudFiles/explorerCommands.ts"
import { cloudFilesHelperEnvironment, spawnHelperProcess } from "./fileProvider/cloudFiles/helper.ts"
import {
	CLOUD_FILES_DISPLAY_NAME,
	cloudFilesCommands,
	cloudFilesDirs,
	cloudFilesHelperPath,
	cloudFilesIcon,
	CLOUD_FILES_EXE
} from "./fileProvider/cloudFiles/paths.ts"
import { registerFileProviderIpc } from "./fileProvider/ipc.ts"
import { createFilesAtOnceFile, FILES_AT_ONCE_FILE_NAME, macAppGroupDir } from "./fileProvider/filesAtOnceFile.ts"
import { holdsKeptFiles, shortenHome } from "./fileProvider/kept.ts"
import { createFileProviderService, type FileProviderOffAction, runsTranslocated } from "./fileProvider/service.ts"
import { createFileProviderStore } from "./fileProvider/store.ts"
import {
	acquireInstanceLock,
	appIdentity,
	closeAction,
	HIDDEN_ARG,
	IDLE_DESTROY_DELAY_MS,
	idleDestroyDue,
	rendererGoneAction,
	reopenUrl,
	createSigtermGuard,
	createSquirrelRearm,
	rearmOnSquirrelAnswers,
	startsHidden,
	UPDATER_RELAUNCH_ENV
} from "./lifecycle.ts"
import { READ_SCRIPT, WIPE_SCRIPT } from "./legacyData.ts"
import { deleteLegacyStores, LEGACY_SCHEME, legacyProfileExists, runInLegacyOrigin } from "./legacyOrigin.ts"
import {
	deliverMenuAction,
	flushMenuActions,
	isDevToolsKey,
	isMenuAction,
	type MenuShortcuts,
	menuTemplate,
	TRANSPORT_ACTIONS,
	transportItems,
	zoomLevelAfter
} from "./menu.ts"
import { applyShellStrings, loadShellStrings, shellPlural, shellText } from "./shellStrings.ts"
import {
	createMigration,
	createStashStore,
	legacyLogsDir,
	legacyOwner,
	parseMarker,
	type PurgeOutcome,
	purgeBeforeReady
} from "./migration.ts"
import { addonPath, type AddonPathContext, macAddonPath, nativeFilePath } from "./native/addonPath.ts"
import { createCredentialStore, type CredentialStore } from "./mounts/credentials.ts"
import { type FuseContext, fuseStatus, installWinFsp, linuxFuseGap, runProgram } from "./mounts/fuse.ts"
import { registerMountsIpc } from "./mounts/ipc.ts"
import { createHostResolver } from "./mounts/addresses.ts"
import { createLegacyMounts } from "./mounts/legacyApply.ts"
import { endLegacyDriveRclone } from "./mounts/legacyRclone.ts"
import { configuredMountPoints } from "./mounts/mountPoint.ts"
import { bakedRcloneSha256, rclonePaths } from "./mounts/rclonePath.ts"
import { createMountsService } from "./mounts/service.ts"
import { enabledRoles, loadMountsStore, type MountsStore } from "./mounts/store.ts"
import { ensureCertificate } from "./mounts/tls.ts"
import { anyDemand, createNativeSupervisor, notificationsDemand } from "./native/supervisor.ts"
import { registerOfflineIpc } from "./offline/ipc.ts"
import { offlineRoot } from "./offline/paths.ts"
import { nodeOfflineFs, type OfflineRouteDeps } from "./offline/route.ts"
import { createOfflineService } from "./offline/service.ts"
import { createOpenInAppAlerts } from "./openInApp/alerts.ts"
import { nodeKind, readSnapshot, unlinkFile } from "./openInApp/decide.ts"
import { deferredJournal, openJournal } from "./openInApp/journal.ts"
import { registerOpenInAppIpc } from "./openInApp/ipc.ts"
import { createOpenInAppService, moveIntoDirectory } from "./openInApp/service.ts"
import { createNetworkNudge, createNetworkState } from "./networkNudge.ts"
import { notificationOpens, notificationsConfig, notificationTag, showsNotification } from "./chatNotifications.ts"
import { createForegroundRendering } from "./foregroundRendering.ts"
import { classifyNavigation, isTrustedSender, opensPresenterWindow } from "./navigation.ts"
import { type AlertTarget, createNotifier, mountsAlertOpens, syncAlertOpens } from "./notifications.ts"
import { answerPermissionRequest, isPermissionAllowed } from "./permissions.ts"
import { DEFAULT_PREFS, loadPrefs, nativeSpeedOf, prefsPatchSchema, type PrefsStore, transfersFilesAtOnce } from "./prefs.ts"
import { createPresenterView, presenterPlacement, type PresenterView, presenterWindowOptions } from "./presenterWindow.ts"
import { createProxyRecheck, type HostProxy, PROXY_RESOLVE_WAIT_MS, resolveHostProxy } from "./proxy.ts"
import { createSwBypassLog, registerAppProtocol, registerDevProxy } from "./serve.ts"
import {
	type BusyState,
	busyDetail,
	busyDetailKeys,
	createSessionEnd,
	shouldConfirmQuit,
	shouldConfirmRestart,
	stopBeforeQuit,
	unloadGuardAsks
} from "./quitConfirm.ts"
import { redact } from "./redact.ts"
import { registerSessionRecoveryIpc, sessionDiscarder, type VaultDependent } from "./sessionRecovery.ts"
import { registerBrowserCacheIpc, sessionBrowserCache } from "./browserCache.ts"
import { fileThirdPartyNotices, registerThirdPartyNoticesIpc } from "./thirdPartyNotices.ts"
import {
	createSignOut,
	deleteProfileStorage,
	FILE_PROVIDER_WAIT_MS,
	type ProfileOutcome,
	removeTree,
	wipeProfileBeforeReady
} from "./signOut.ts"
import { parseSessionBlob } from "@filen/shared/session"
import {
	createRevocation,
	createSessionVault,
	isSessionBlob,
	lazyCipher,
	removeIfUndecryptable,
	sessionUserId,
	vaultMode,
	type VaultCipher
} from "./sessionVault.ts"
import { registerSyncIpc } from "./sync/ipc.ts"
import { createRootTokens, overlaps, realOrBelowParent } from "./sync/localRoot.ts"
import { createSyncService, type SyncPairs } from "./sync/service.ts"
import { readLegacyIgnorer, retireLegacySyncState } from "./sync/legacyState.ts"
import { heldRemotes, loadSyncStore, type SyncStore } from "./sync/store.ts"
import {
	attentionPair,
	INITIAL_TRAY_VIEW,
	nextTray,
	roleFailureMessage,
	trayIconFile,
	type TrayState,
	trayTooltip,
	trayUpdateLabel,
	type TrayView
} from "./tray.ts"
import { registerTransfersIpc } from "./transfers/ipc.ts"
import { createStagingJournal } from "./transfers/journal.ts"
import { createTransfersService, localPlatformOf } from "./transfers/service.ts"
import { canSelfUpdate, startUpdater, testInstallMode, testUpdateFeed, type Updater, type UpdaterEngine } from "./updater.ts"
import { parseUpdateReminder, reminderDue, UPDATE_REMINDER_FILE, type UpdateReminderRecord, windowInUse } from "./updateReminder.ts"
import { drawsOwnBorder, initialColors, titleBarOverlayOf, titleBarStyleSchema, trafficLightPosition, windowOptions } from "./window.ts"
import {
	captureState,
	LEGACY_WINDOW_STATE_FILE,
	loadWindowState,
	placeWindow,
	readyToShowActions,
	type SavedWindowState,
	WINDOW_STATE_FILE,
	type WindowStateStore
} from "./windowState.ts"

// Payloads from the renderer are untrusted input.
const countSchema = type("0 <= number.integer < 1000000")
const booleanSchema = type("boolean")
const mediaTransportSchema = type("'none' | 'paused' | 'playing'")
const zoomStepSchema = type("'in' | 'out' | 'reset'")
const menuShortcutsSchema = type({ "[string]": "string <= 64" })
const pinChangeSchema = type([desktopPinSchema, desktopPinSchema.or("null")])
// The page's own log ring holds a few hundred lines; this only stops an unbounded payload.
const webLogSchema = type("string <= 16777216")

const SCHEME = "filen"
const APP_ORIGIN = `${SCHEME}://app`
const PLATFORM = process.platform as DesktopPlatform

// The build's variant, baked in by scripts/bundles.ts: the release, or the test build beside it.
declare const __FILEN_DESKTOP_VARIANT__: string | undefined

const VARIANT = desktopVariant(typeof __FILEN_DESKTOP_VARIANT__ === "undefined" ? undefined : __FILEN_DESKTOP_VARIANT__)
const BUILD = desktopIdentity(VARIANT)

// Set before ready, when safeStorage reads the name.
const identity = appIdentity(app.isPackaged, VARIANT)

app.setPath("userData", path.join(app.getPath("appData"), identity.userData))
app.setName(identity.name)
// Windows shows notifications and groups the taskbar button under the installer shortcut's id, electron-builder's appId.
if (process.platform === "win32") {
	app.setAppUserModelId(BUILD.appId)
}

const SCHEME_PRIVILEGES = {
	standard: true,
	secure: true,
	supportFetchAPI: true,
	corsEnabled: true,
	stream: true,
	codeCache: true,
	allowServiceWorkers: true
}

// One call (Electron takes only one). The old client's scheme is the migration's way into its localStorage, with the
// privileges it had (its src/lib/serve.ts), so the origin and its storage are the same.
protocol.registerSchemesAsPrivileged([
	{ scheme: SCHEME, privileges: SCHEME_PRIVILEGES },
	{ scheme: LEGACY_SCHEME, privileges: SCHEME_PRIVILEGES }
])

// The shell's log, kept beside the other userData files (development has its own userData, so its own log).
const fileLog = createFileLog(path.join(app.getPath("userData"), "logs"))

function info(message: string): void {
	console.info(message)
	fileLog.write("info", message)
}

function warn(message: string): void {
	console.warn(message)
	fileLog.write("warn", message)
}

info(`Filen ${app.getVersion()} starting (Electron ${process.versions.electron}, ${PLATFORM} ${process.arch} ${os.release()})`)
const sigterm = createSigtermGuard(process, () => {
	endBySigterm()
})

sigterm.arm()
void app.whenReady().then(() => {
	sigterm.arm()
})

// On macOS a dialog without a parent window runs a nested modal loop that blocks main's JS, as a synchronous one does
// everywhere; on Windows and Linux an async dialog leaves JS running. Every dialog goes through these, a window passed
// whenever there is one.
function blocksMain(window: BrowserWindow | null): boolean {
	return window === null && PLATFORM === "darwin"
}

function messageBoxOn(window: BrowserWindow | null, options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
	return sigterm.around(blocksMain(window), () =>
		window === null ? dialog.showMessageBox(options) : dialog.showMessageBox(window, options)
	)
}

function openDialogOn(window: BrowserWindow | null, options: OpenDialogOptions): Promise<OpenDialogReturnValue> {
	return sigterm.around(blocksMain(window), () =>
		window === null ? dialog.showOpenDialog(options) : dialog.showOpenDialog(window, options)
	)
}

function saveDialogOn(window: BrowserWindow | null, options: SaveDialogOptions): Promise<SaveDialogReturnValue> {
	return sigterm.around(blocksMain(window), () =>
		window === null ? dialog.showSaveDialog(options) : dialog.showSaveDialog(window, options)
	)
}

function messageBoxSyncOn(window: BrowserWindow | null, options: MessageBoxSyncOptions): number {
	return sigterm.aroundSync(() => (window === null ? dialog.showMessageBoxSync(options) : dialog.showMessageBoxSync(window, options)))
}

// Packaged builds carry the web build as a resource; development serves filen-web's own dist or FILEN_DESKTOP_WEB_DIST.
const webDist = app.isPackaged
	? path.join(process.resourcesPath, "web")
	: path.resolve(process.env["FILEN_DESKTOP_WEB_DIST"] ?? path.join(app.getAppPath(), "../filen-web/dist"))
// `pnpm run dev` (scripts/dev.ts) serves the page from filen-web's Vite server instead, for hot reload.
const webDevServer = app.isPackaged ? undefined : process.env["FILEN_DESKTOP_WEB_DEV_URL"]

// Probed on first use, after app ready: safeStorage reports nothing useful before it. On Linux a missing or locked
// Secret Service (or a dismissed prompt) still reports the keyring's backend while encrypting with Chromium's hardcoded
// fallback key, which only a probe's "v10" shows; it is logged once and stored with all the same (a run with the
// keyring's key, "v11", re-encrypts what it reads).
async function sessionCipher(): Promise<VaultCipher | null> {
	const linux = PLATFORM === "linux"
	const backend = linux ? safeStorage.getSelectedStorageBackend() : ""
	const available = await safeStorage.isAsyncEncryptionAvailable()
	const probe = linux && available ? await safeStorage.encryptStringAsync("probe") : null
	// The ciphertext's version prefix only.
	const prefix = probe?.subarray(0, 3).toString("latin1") ?? "none"

	info(
		`secure storage: ${available ? "available" : "unavailable"}${linux ? `, backend ${backend || "none"}, probe ${/^(v\d\d|none)$/.test(prefix) ? prefix : "unrecognised"}` : ""}`
	)

	if (vaultMode(PLATFORM, backend, available) === "memory") {
		warn(`session vault: no secure storage (${backend || "unavailable"}); keeping the session in memory only`)

		return null
	}

	return {
		encrypt: plain => safeStorage.encryptStringAsync(plain),
		decrypt: encrypted => safeStorage.decryptStringAsync(encrypted)
	}
}

// Shared by the session vault and the app lock's PIN record. safeStorage works only after ready.
const vaultCipher = lazyCipher(async () => {
	await app.whenReady()

	return sessionCipher()
})
const sessionVaultPath = path.join(app.getPath("userData"), "session.vault")
const sessionVault = createSessionVault(vaultCipher, atomicFile(sessionVaultPath), warn)
const revocation = createRevocation(sessionVault)

// Read before ready; the window and every pref-dependent decision come after ready, once this has settled.
const prefsLoading = loadPrefs(atomicFile(path.join(app.getPath("userData"), "prefs.json")), warn)
// The shell's text in the UI language the page last reported (menu, tray, notifications, dialogs).
const shellStringsFile = atomicFile(path.join(app.getPath("userData"), "shellStrings.json"))
const shellStringsLoading = loadShellStrings(shellStringsFile, warn)
let prefs: PrefsStore | null = null

const userDataPath = app.getPath("userData")
// The window's size, position and maximized state: read once the lock is held, before the first window, then served
// from memory.
let windowStates: WindowStateStore | null = null
// Sync: one engine directory per user, never under the old client's userData/sync.
const syncEngineRoot = path.join(userDataPath, "sync-engine")
// Mounts: config, credentials and certificates per user, beside the user's rclone cache.
const mountsRoot = path.join(userDataPath, "mounts")
const lockFilePath = path.join(userDataPath, "lock.vault")
// The assistant's native engine: its downloaded models, and what failed of it on this machine.
const assistantRoot = path.join(userDataPath, "assistant")
const signOutMarkerPath = path.join(userDataPath, "signOut.pending")

// Windows: the sync root in the home directory, the helper's state and the users' data in the non-roaming app data.
const cloudFilesPaths = cloudFilesDirs({
	home: app.getPath("home"),
	localAppData: process.env["LOCALAPPDATA"],
	name: identity.name,
	userData: identity.userData
})
// Offline: one store per user (offline.db and the stored copies), never in the roaming profile on Windows.
const offlineStoreRoot = offlineRoot({ platform: PLATFORM, userData: userDataPath, localBase: cloudFilesPaths.localBase })
// Open in default app: one session directory per temp copy, never in the roaming profile on Windows.
const openCopiesDir = openCopiesRoot({ platform: PLATFORM, userData: userDataPath, localBase: cloudFilesPaths.localBase })

// What a sign-out deletes (signOut.ts). Its steps run only once startup has finished.
const signOutFlow = createSignOut({
	steps: {
		fileProvider: userId => fileProvider.signedOut(userId),
		mounts: userId => mountsService.signOut(userId),
		stopHost: async userId => {
			// Before the host stops: its rows end cancelled, never interrupted. Their staging files go once it has
			// stopped writing them. Open copies stop being watched now; their edits move to Downloads once it stopped.
			let before: {
				releaseCopies: (() => Promise<void>) | null
				discardStaging: () => Promise<void>
				discardDragTemp: () => Promise<void>
			}

			try {
				before = {
					releaseCopies: userId === null ? null : openInAppService.signedOut(userId),
					discardStaging: transfersService.signedOut(),
					discardDragTemp: dragOut.signedOut()
				}
			} catch (error) {
				// The host stops all the same: while the sign-out holds it, an empty vault no longer does.
				await nativeSupervisor.signedOut()

				throw error
			}

			const { releaseCopies, discardStaging, discardDragTemp } = before
			const stopped = nativeSupervisor.signedOut()

			syncService.signedOut()
			mountsService.signedOut()

			try {
				await stopped
			} finally {
				// Once the host exited, so no round of the user follows; before their offline directory is deleted.
				await offlineService.signedOut()
				await discardStaging()
				await discardDragTemp()
				await releaseCopies?.()
			}
		},
		forget: (userId, parts) => {
			if (parts.includes("sync")) {
				syncStores.delete(userId)
			}

			if (parts.includes("mounts")) {
				mountsStores.delete(userId)
				credentialStores.delete(userId)
			}
		},
		discardStash: async () => {
			await migration.signedOut()
			await migrationStash.discard()
		},
		resetLock: async () => {
			await (await appLockLoading).reset()
			lockChanged()
		},
		clearAssistant: () => assistantService.wipe(),
		clearLogs: () => fileLog.clear(removeTree)
	},
	syncRoot: syncEngineRoot,
	mountsRoot,
	offlineRoot: offlineStoreRoot,
	signedInUser: async () => {
		const read = await sessionVault.get()

		if (read.status === "unreadable") {
			throw codedError("session unreadable")
		}

		return read.status === "present" ? ((await nativeSupervisor.user())?.userId ?? null) : null
	},
	lockFile: lockFilePath,
	marker: atomicFile(signOutMarkerPath),
	remove: removeTree,
	profile: () => profileWipe,
	...(PLATFORM === "win32" ? { fileProviderWaitMs: FILE_PROVIDER_WAIT_MS } : {}),
	log: { info, warn }
})
// Set before ready, once this instance holds the single-instance lock; see wipeProfileBeforeReady.
let profileWipe: ProfileOutcome = { result: "not-due" }

// What a sign-out left is deleted once this instance holds the single-instance lock, before ready.
const signOutResumed = Promise.withResolvers<void>()
// Settled once the staging files an earlier run left are swept; no host starts new downloads beside the sweep.
const stagingSwept = Promise.withResolvers<void>()
// Read from before ready like the prefs (decrypting waits for ready), once what a sign-out left is gone; no window is
// created before it has settled, and neither the sync nor the mounts stores are read before.
const appLockLoading = signOutResumed.promise.then(() => loadAppLock(atomicFile(lockFilePath), vaultCipher, warn))
let appLock: AppLock | null = null

// What the migration kept for the later phases (sync pairs, mounts), encrypted like the vault.
const migrationStashFile = atomicFile(path.join(userDataPath, "migration.stash"))
const migrationStash = createStashStore(migrationStashFile, vaultCipher, warn)

const migrationMarkerPath = path.join(userDataPath, "migration.json")
const migrationMarker = atomicFile(migrationMarkerPath)
// Set before ready, once this instance holds the single-instance lock; see purgeBeforeReady.
let earlyPurge: PurgeOutcome = { result: "not-due" }

// The one-time import from the old client. Runs after ready and before the first window; see migration.ts.
const migration = createMigration({
	marker: migrationMarker,
	legacyProfile: () => legacyProfileExists(userDataPath),
	readLegacy: () => runInLegacyOrigin(READ_SCRIPT),
	readOptions: async () => (await atomicFile(path.join(userDataPath, "options.v1.json")).read())?.toString("utf8") ?? null,
	wipeLegacy: async () => {
		if ((await runInLegacyOrigin(WIPE_SCRIPT)) !== true) {
			throw codedError("indexeddb not deleted")
		}
	},
	// The old client's generated rclone remote: the account's keys, merely obscured.
	removeRcloneConfig: () => rm(path.join(userDataPath, "rclone", "rclone.conf"), { force: true }),
	// Development and the test build have their own userData beside a real installation's, so only the packaged release
	// deletes the old logs.
	removeLegacyLogs: () => (app.isPackaged && BUILD.legacyData ? removeTree(legacyLogsDir(userDataPath)) : Promise.resolve()),
	earlyPurge: () => earlyPurge,
	vault: sessionVault,
	lock: {
		enabled: () => appLock?.status().enabled ?? true,
		set: async pin => (await (await appLockLoading).set(pin, null)).ok
	},
	prefs: { set: async patch => (await prefsLoading).set(patch) },
	launchesAtLogin: () =>
		PLATFORM !== "linux" && app.getLoginItemSettings(PLATFORM === "win32" ? { args: [HIDDEN_ARG] } : undefined).openAtLogin,
	applyLaunchAtLogin: enabled => applyLaunchAtLogin(enabled),
	writeStash: text => migrationStash.write(text),
	now: Date.now,
	info,
	warn
})

const syncStores = new Map<string, Promise<SyncStore>>()

async function engineDir(userId: string): Promise<string> {
	const dir = path.join(syncEngineRoot, userId)

	await mkdir(dir, { recursive: true, mode: 0o700 })

	return dir
}

async function offlineDirFor(userId: string): Promise<string> {
	const dir = path.join(offlineStoreRoot, userId)

	await mkdir(dir, { recursive: true, mode: 0o700 })

	return dir
}

// Read once per user; the directory is created by the first write, so a user without sync gets none.
function syncStoreFor(userId: string): Promise<SyncStore> {
	let store = syncStores.get(userId)

	if (store === undefined) {
		const file = atomicFile(path.join(syncEngineRoot, userId, "shell.json"))

		store = loadSyncStore(
			{
				...file,
				write: async data => {
					await engineDir(userId)
					await file.write(data)
				}
			},
			warn
		)
		syncStores.set(userId, store)
	}

	return store
}

const mountsStores = new Map<string, Promise<MountsStore>>()
const credentialStores = new Map<string, CredentialStore>()

async function mountsDir(userId: string): Promise<string> {
	const dir = path.join(mountsRoot, userId)

	await mkdir(dir, { recursive: true, mode: 0o700 })

	return dir
}

// Read once per user; the directory is created by the first write.
function mountsStoreFor(userId: string): Promise<MountsStore> {
	let store = mountsStores.get(userId)

	if (store === undefined) {
		const file = atomicFile(path.join(mountsRoot, userId, "mounts.json"))

		store = loadMountsStore(
			{
				...file,
				write: async data => {
					await mountsDir(userId)
					await file.write(data)
				}
			},
			warn
		)
		mountsStores.set(userId, store)
	}

	return store
}

function credentialStoreFor(userId: string): CredentialStore {
	let store = credentialStores.get(userId)

	if (store === undefined) {
		const file = atomicFile(path.join(mountsRoot, userId, "credentials.bin"))

		store = createCredentialStore(
			{
				...file,
				write: async data => {
					await mountsDir(userId)
					await file.write(data)
				}
			},
			vaultCipher,
			warn
		)
		credentialStores.set(userId, store)
	}

	return store
}

// Every other file the vault's cipher encrypted, for when the session's key is gone.
async function vaultDependents(): Promise<VaultDependent[]> {
	const users = await readdir(mountsRoot, { withFileTypes: true }).catch((error: unknown) => {
		if (errorCode(error) !== "ENOENT") {
			warn(`session recovery: mounts not listed: ${errorCode(error)}`)
		}

		return []
	})

	return [
		{
			label: "app lock",
			discard: async cipher => {
				const removed = await (await appLockLoading).discardUndecryptable(cipher)

				if (removed) {
					lockChanged()
				}

				return removed
			}
		},
		{ label: "migration stash", discard: cipher => removeIfUndecryptable(migrationStashFile, cipher) },
		...users
			.filter(entry => entry.isDirectory())
			.map(entry => ({
				label: "mount credentials",
				discard: (cipher: VaultCipher | null) =>
					removeIfUndecryptable(atomicFile(path.join(mountsRoot, entry.name, "credentials.bin")), cipher)
			}))
	]
}

const discardUnreadableSession = sessionDiscarder({ vault: sessionVault, cipher: vaultCipher, dependents: vaultDependents, info, warn })

// Where the bundled native files (addons, rclone) live, for every lookup below.
const nativeFiles: AddonPathContext = {
	packaged: app.isPackaged,
	resourcesPath: process.resourcesPath,
	env: process.env,
	appPath: app.getAppPath(),
	platform: process.platform,
	arch: process.arch,
	exists: existsSync
}

function loadNative(file: string): unknown {
	return createRequire(import.meta.url)(file)
}

// A cancellable timeout; an unref'd one does not keep the process alive.
function startTimer(run: () => void, ms: number, { unref }: { unref: boolean }): () => void {
	const timer = setTimeout(run, ms)

	if (unref) {
		timer.unref()
	}

	return () => {
		clearTimeout(timer)
	}
}

// The bundled rclone (on Linux with the digest the build baked in) and the FUSE installer shipped beside it.
const rclone = rclonePaths({ ...nativeFiles, sha256: bakedRcloneSha256 })

// The assistant's engine (llama.cpp through node-llama-cpp) ships beside the asar with its prebuilt backends
// (scripts/stageLlama.ts), in a utility process of its own: its crash or out-of-memory kill takes nothing else down.
const assistantEngine = path.join("llama", "engine.js")
const assistantService = createAssistantService({
	shipped: () => nativeFilePath(nativeFiles, assistantEngine) !== null,
	fork: () => {
		const engine = nativeFilePath(nativeFiles, assistantEngine)

		if (engine === null) {
			throw new Error("no assistant engine")
		}

		return utilityProcess.fork(engine, [], { serviceName: "Filen Assistant", stdio: "pipe" })
	},
	modelsRoot: path.join(assistantRoot, "models"),
	stateFile: atomicFile(path.join(assistantRoot, "engine.json")),
	version: app.getVersion(),
	log: { info, warn }
})
const fuseContext: FuseContext = {
	platform: process.platform,
	arch: process.arch,
	env: process.env,
	exists: existsSync,
	run: runProgram,
	fuseInstaller: rclone?.fuseInstaller ?? null
}
const { fuseInstaller } = fuseContext

// Resolved once the app is ready and asked again for each start of the host; the rclone it starts inherits its
// environment.
let hostProxy: HostProxy | null = null
// What the last host was started with.
let hostEnv: NodeJS.ProcessEnv | null = null
// After a wake or the network's return: a host started with another proxy than the network has now is restarted.
const recheckProxy = createProxyRecheck({
	proxy: () => hostProxy,
	isOnline: () => net.isOnline(),
	hostEnv: () => (nativeSupervisor.active() ? hostEnv : null),
	restart: due => {
		nativeSupervisor.restart("proxy changed", due)
	}
})

// Lazy closures: the supervisor and the Cloud Files addon are declared below. The one network state feeds both the
// native host and a running Cloud Files helper.
const networkState = createNetworkState(online => {
	nativeSupervisor.setNetworkOnline(online)
	cloudFiles?.networkChanged()
})
const networkNudge = createNetworkNudge({
	isOnline: () => net.isOnline(),
	nudge: () => {
		nativeSupervisor.reconnectSocket()
		openInAppService.networkBack()
		recheckProxy()
	},
	setOnline: networkState.set
})

// With no window the page's reachability is gone; main watches the network itself while the host or the Cloud Files
// helper runs.
function watchNetwork(): void {
	networkNudge.setWatching(mainWindow === null && (nativeSupervisor.state().state === "running" || cloudFiles?.active() === true))
}

const nativeSupervisor = createNativeSupervisor({
	cleared: () => Promise.all([signOutResumed.promise, stagingSwept.promise]).then(() => undefined),
	fork: () => {
		hostEnv = hostProxy?.env() ?? process.env

		// Started without a proxy the network had, whose return is watched for, or before the resolver answered.
		if (hostProxy?.lostProxy() === true || hostProxy?.unanswered() === true) {
			recheckProxy()
		}

		return utilityProcess.fork(path.join(import.meta.dirname, "native.js"), [], {
			serviceName: "Filen Helper",
			stdio: "pipe",
			env: hostEnv
		})
	},
	// Offline keeps the last answer: a PAC script out of reach would answer DIRECT. The network's return asks again.
	forkReady: async () => {
		await (net.isOnline() ? hostProxy?.refresh() : hostProxy?.ready)
	},
	vault: { get: () => sessionVault.get(), clear: () => revocation.clear() },
	addonPath: () => addonPath(nativeFiles),
	macAddonPath: () => macAddonPath(nativeFiles),
	dirFor: engineDir,
	offlineDirFor,
	openCopiesDir,
	holdRemotes: async userId => heldRemotes((await syncStoreFor(userId)).get()),
	demand: userId =>
		anyDemand([
			() => transfersService.demand(userId),
			() => openInAppService.waiting(userId) + openInAppService.saving(userId) > 0,
			() => dragOut.live() > 0,
			() => offlineService.hasItems(userId),
			() => syncService.preparing(userId),
			async () => (await syncStoreFor(userId)).hasPairs(),
			async () => (await migrationStash.pending(userId, "sync")) !== undefined,
			async () => (await mountsStoreFor(userId)).anyEnabled(),
			() => legacyMounts.wanted(userId),
			() => notificationsDemand(currentPrefs(), isLocked())
		]),
	speed: async () => nativeSpeedOf((await prefsLoading).get()),
	log: { info, warn },
	onMessage: (message, userId) => {
		if (message.t === "notification") {
			showChatNotification(message)

			return
		}

		if (message.t === "transfers") {
			transfersService.nativeEvent(message, userId)

			return
		}

		if (message.t === "offline") {
			offlineService.nativeEvent(message, userId)

			return
		}

		if (message.t === "ready" || message.t === "mounts" || message.t === "mountsStats") {
			mountsService.nativeEvent(message, userId)
		}

		if (message.t === "mounts" || message.t === "mountsStats") {
			return
		}

		if (message.t === "aggregate") {
			syncAggregate = message.state
			syncRunning = message.syncing
			applyTray()
		} else if (message.t === "activity") {
			trayView = { ...trayView, attentionPair: attentionPair(message.entries, trayView.attentionPair) }
		}

		syncService.nativeEvent(message, userId).catch((error: unknown) => {
			warn(`sync: ${message.t} not applied: ${errorCode(error)}`)
		})
	},
	onHostReset: () => {
		offlineService.hostReset()
	},
	onState: state => {
		if (state.state !== "running") {
			syncAggregate = "idle"
			syncRunning = false
		}

		if (state.state === "failed") {
			readStoppedMounts().catch((error: unknown) => {
				warn(`mounts: the settings of a failed host were not read: ${errorCode(error)}`)
			})
		} else {
			stoppedMounts = null
		}

		syncService.hostChanged(state)
		mountsService.hostChanged(state)
		transfersService.hostChanged(state, nativeSupervisor.generation())

		// Saves that waited on the host (a crash, a restart) go once it runs again, the network up or not.
		if (state.state === "running") {
			openInAppService.hostRunning()
		}

		applyTray()
		watchNetwork()
	},
	onRevoked: userId => {
		info("session revoked by the server; signed out")
		void signOut(userId)
		mainWindow?.webContents.send(CHANNELS.sessionRevoked)
	}
})

// The directory chooser of a sync pair and of the drive's mount point; logged without the path, so main.log shows
// whether a page's call reached the dialog and how long it took to answer (the OS opening it included).
async function showOpenDialog(options: OpenDialogOptions): Promise<OpenDialogReturnValue> {
	const started = Date.now()

	info(`directory chooser opening (${options.title ?? "untitled"})`)

	try {
		const result = await openDialogOn(mainWindow, options)

		info(`directory chooser answered (${result.canceled ? "canceled" : "chosen"}) in ${String(Date.now() - started)} ms`)

		return result
	} catch (error) {
		warn(`directory chooser failed after ${String(Date.now() - started)} ms: ${errorCode(error)}`)

		throw error
	}
}

async function showSaveDialog(options: SaveDialogOptions): Promise<string | null> {
	const result = await saveDialogOn(mainWindow, options)

	return result.canceled || result.filePath.length === 0 ? null : result.filePath
}

// The staging files of downloads in flight, swept at startup after an unclean exit.
const transfersJournal = createStagingJournal({
	file: atomicFile(path.join(userDataPath, "transfers-staging.json")),
	fs: { lstat, unlink, readdir: dir => readdir(dir, { withFileTypes: true }) },
	schedule: run => {
		setImmediate(run)
	},
	setTimer: (run, ms) => startTimer(run, ms, { unref: true }),
	log: { warn }
})

const transfersService = createTransfersService({
	supervisor: nativeSupervisor,
	prefs: {
		get: currentPrefs,
		setDownloadDirectory: async downloadDirectory => (await prefsLoading).setDownloadDirectory(downloadDirectory)
	},
	dialogs: {
		save: showSaveDialog,
		open: async options => {
			const result = await showOpenDialog(options)

			return result.canceled || result.filePaths.length === 0 ? null : result.filePaths
		}
	},
	fs: {
		stat: target => stat(target).catch(() => null),
		exists: target =>
			lstat(target).then(
				() => true,
				(error: unknown) => errorCode(error) !== "ENOENT"
			)
	},
	shell: { showItemInFolder: target => shell.showItemInFolder(target), openPath: target => shell.openPath(target) },
	journal: transfersJournal,
	// Read only when a download is planned, after the offline service below exists.
	offline: {
		localPath: uuid => offlineService.localPath(uuid),
		holdsDirectory: uuid => offlineService.holdsDirectory(uuid)
	},
	downloadsDir: () => app.getPath("downloads"),
	platform: process.platform,
	now: Date.now,
	log: { info, warn }
})

// Items kept for offline use, in the host's store; their marks show as transfers rows.
const offlineService = createOfflineService({
	supervisor: nativeSupervisor,
	transfers: transfersService,
	dirFor: offlineDirFor,
	statusFile: dir => atomicFile(offlineStatusPath(dir)),
	log: { info, warn }
})

// Drag-out: drive items dragged out of the window onto the OS (src/main/dragOut). Temp copies live under userData,
// per app identity.
const dragTemp = createDragTemp({
	root: path.join(userDataPath, "drag-out"),
	label: "drag-out",
	uid: process.getuid?.() ?? null,
	now: Date.now,
	setTimer: (run, ms) => startTimer(run, ms, { unref: true }),
	log: { warn }
})

// Open in default app: one temp copy per open under the open-copies root, its saves going back to Filen. The temp is
// never emptied wholesale (a sign-out or a quit must not delete an edit): the service deletes copies one by one.
const openInAppTemp = createDragTemp({
	root: openCopiesDir,
	label: "open-in-app",
	uid: process.getuid?.() ?? null,
	now: Date.now,
	setTimer: (run, ms) => startTimer(run, ms, { unref: true }),
	log: { warn }
})

// journal.json beside the copies in their root, owner-only: <userData>/open-copies on macOS and Linux, under LOCALAPPDATA on
// Windows, so a roaming profile never carries entries for copies another machine holds.
const openInAppJournal = deferredJournal(
	async () => {
		await mkdir(openCopiesDir, { recursive: true, mode: 0o700 })

		return openJournal(atomicFile(path.join(openCopiesDir, JOURNAL_FILE)), { warn })
	},
	{ warn }
)

// Every notification main shows goes through it.
const notifier = createNotifier({
	platform: PLATFORM,
	supported: () => Notification.isSupported(),
	sound: () => currentPrefs().notificationSound,
	create: options => new Notification(options)
})

// Edits that need the user: always told, with or without a window.
function notifyOpenInApp(title: string, body: string, onClick: () => void): void {
	notifier.notify({ title, body, onClick })
}

// A sign-out moved edits not saved to Filen into Downloads: always told; without notifications the directory opens.
function notifyOpenCopiesMoved(dir: string): void {
	const open = () => {
		void shell.openPath(dir)
	}

	if (!notifier.notify({ title: "Filen", body: shellText("shellOpenInAppMovedToDownloads"), onClick: open })) {
		open()
	}
}

// A sign-out could not move the unsaved edits of `count` copies, `target` among them: always told; without notifications
// its directory opens.
function notifyOpenCopiesKept(count: number, target: string): void {
	const reveal = () => {
		shell.showItemInFolder(target)
	}

	if (!notifier.notify({ title: "Filen", body: shellPlural("shellOpenInAppKept", count), onClick: reveal })) {
		reveal()
	}
}

async function confirmOpenCopiesSignOut(unsynced: number): Promise<boolean> {
	const options = openCopiesSignOutOptions(shellPlural("shellOpenInAppSignOutDetail", unsynced))
	const { response } = await messageBoxOn(mainWindow, options)

	return response === SIGN_OUT_ANYWAY
}

// Asked on the window of the page that opened it, by main alone: a page cannot skip it.
async function confirmOpenExecutable(pageId: number, name: string): Promise<boolean> {
	const contents = webContents.fromId(pageId)
	const window = contents === undefined ? null : BrowserWindow.fromWebContents(contents)
	const options = {
		type: "warning" as const,
		buttons: [shellText("shellCancel"), shellText("shellOpenInAppExecutableOpen")],
		defaultId: 0,
		cancelId: 0,
		message: shellText("shellOpenInAppExecutableTitle", { name }),
		detail: shellText("shellOpenInAppExecutableDetail")
	}
	const { response } = await messageBoxOn(window, options)

	return response === 1
}

const openInAppService = createOpenInAppService({
	root: openCopiesDir,
	temp: openInAppTemp,
	transfers: transfersService,
	journal: openInAppJournal,
	openPath: target => shell.openPath(target),
	lstat: readSnapshot,
	platform: localPlatformOf(PLATFORM),
	now: Date.now,
	log: { info, warn },
	resolve: args => nativeSupervisor.callTransfers("transfersOpenResolve", args),
	freeName: ({ parent, name, style }) =>
		parent.variant === "AnyNormalDir.Dir" || parent.variant === "AnyNormalDir.Root"
			? nativeSupervisor.callTransfers("transfersFreeName", { parent: { variant: parent.variant, value: parent.value }, name, style })
			: Promise.resolve({ ok: false, error: { code: "invalidItem", message: "not a directory" } }),
	watch: (dir, listener, onError) => {
		const watcher = watchFs(dir, { persistent: false }, (_event, filename) => {
			listener(filename)
		})

		watcher.on("error", onError)

		return watcher
	},
	unlinkFile,
	nodeKind,
	rmdir: target =>
		rmdir(target).then(
			() => true,
			(error: unknown) => {
				const code = errorCode(error)

				if (code === "ENOENT") {
					return true
				}

				if (code === "ENOTEMPTY" || code === "EEXIST") {
					return false
				}

				throw error
			}
		),
	listDir: target => readdir(target),
	moveToDownloads: paths =>
		moveIntoDirectory(
			path.join(app.getPath("downloads"), localName(shellText("shellOpenInAppUnsavedDirectory"), localPlatformOf(PLATFORM))),
			paths,
			{
				mkdir: dir => mkdir(dir, { recursive: true }),
				rename,
				copyFile,
				unlink,
				exists: target =>
					lstat(target).then(
						() => true,
						(error: unknown) => errorCode(error) !== "ENOENT"
					)
			},
			{ warn }
		),
	user: async () => (await nativeSupervisor.user())?.userId ?? null,
	shell: { showItemInFolder: target => shell.showItemInFolder(target) },
	dialogs: { confirmSignOut: confirmOpenCopiesSignOut },
	alerts: createOpenInAppAlerts({
		notify: notifyOpenInApp,
		open: () => {
			showWindow()
			openNotificationTarget({ kind: "openInAppAttention" })
		},
		locked: isLocked,
		now: Date.now,
		setTimer: (run, ms) => startTimer(run, ms, { unref: true }),
		text: shellText,
		plural: shellPlural
	}),
	notifyMoved: notifyOpenCopiesMoved,
	notifyKept: notifyOpenCopiesKept,
	demandChanged: () => {
		nativeSupervisor.ensure("open-in-app")
	},
	setTimer: (run, ms) => startTimer(run, ms, { unref: true })
})

// Any transfer that finished is evidence the network works: saves waiting for it go now.
transfersService.onSettledDone(() => {
	openInAppService.networkBack()
})
// The user is back at the app: saves that waited (a timeout, a host that did not answer) go again. Free while none wait.
app.on("browser-window-focus", () => {
	openInAppService.activated()
})
app.on("activate", () => {
	openInAppService.activated()
})

function dragOutNative(): DragOutNative {
	const context = { ...nativeFiles, load: loadNative }

	if (PLATFORM === "darwin") {
		// Loaded on the first drag out.
		let addon: DragOutAddonMac | null | undefined

		return { mode: "promise", addon: () => (addon ??= createDragOutAddon({ ...context, warn })) }
	}

	return PLATFORM === "win32" ? { mode: "virtual", addon: createDragOutAddonWin(context) } : { mode: "staged" }
}

const dragNative = dragOutNative()

const dragSessions = new DragSessions(
	{
		transfers: transfersService,
		temp: dragTemp,
		emit: (state, owner) => {
			dragOut.emit(state, owner)
		},
		now: Date.now,
		setTimer: (run, ms) => startTimer(run, ms, { unref: false })
	},
	PLATFORM,
	dragNative.mode
)

const foregroundRendering = createForegroundRendering()

const dragOut = createDragOutService<NativeImage>({
	sessions: dragSessions,
	temp: dragTemp,
	native: dragNative,
	user: async () => (await nativeSupervisor.user())?.userId ?? null,
	windows: {
		focused: owner => {
			const contents = webContents.fromId(owner)
			const window = contents === undefined ? null : BrowserWindow.fromWebContents(contents)

			if (contents === undefined || window === null || !window.isFocused()) {
				return null
			}

			return {
				handle: () => window.getNativeWindowHandle(),
				startDrag: (files, icon) => {
					contents.startDrag({ file: files[0] ?? "", files, icon })
				}
			}
		}
	},
	decodeIcon: (png, scaleFactor) => nativeImage.createFromBuffer(png, { scaleFactor }),
	log: { info, warn }
})
// Before-quit waits for a native drag to return (Linux's nested loop and macOS's drag tracking run IPC and the tray).
const quitAfterDrag = createQuitAfterDrag({
	running: () => dragOut.nativeDragRunning(),
	idle: () => dragOut.idle(),
	quit: () => {
		app.quit()
	}
})

// Where neither a sync pair nor the network drive of `userId` may be.
async function reservedDirectories(userId: string) {
	return {
		platform: process.platform,
		home: app.getPath("home"),
		// Windows: Filen in File Explorer's state and data are in the non-roaming app data.
		appData: [userDataPath, app.getPath("appData"), ...(PLATFORM === "win32" ? [cloudFilesPaths.localBase] : [])],
		temporary: [app.getPath("temp"), os.tmpdir()],
		fileProviderRoots:
			PLATFORM === "win32" && fileProviderSupported()
				? await reservedCloudFilesRoots({
						root: cloudFilesPaths.root,
						registered: cloudFiles?.registered() ?? null,
						status: () => fileProviderStore.status(userId)
					})
				: []
	}
}

const syncService = createSyncService({
	supervisor: nativeSupervisor,
	storeFor: syncStoreFor,
	tokens: createRootTokens(Date.now),
	dialogs: {
		showOpenDialog,
		rootContext: async userId => ({
			...(await reservedDirectories(userId)),
			oneDrive:
				PLATFORM === "win32"
					? ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"].flatMap(name => {
							const dir = process.env[name]

							return dir === undefined || dir.length === 0 ? [] : [dir]
						})
					: []
		}),
		mountPoints: async userId => configuredMountPoints((await mountsStoreFor(userId)).get(), process.platform)
	},
	shell: { openPath: target => shell.openPath(target) },
	legacySync: {
		pending: userId => migrationStash.pending(userId, "sync"),
		consume: userId => migrationStash.consume(userId, "sync"),
		ignorer: uuid => readLegacyIgnorer(userDataPath, uuid, warn),
		retire: async () => {
			const retired = await retireLegacySyncState(userDataPath, Date.now())

			if (retired !== "absent") {
				info(`sync: the previous app's sync state was kept as ${retired.renamedTo}`)
			}
		}
	},
	driveRoot: async userId => {
		const read = await sessionVault.get()
		const session = read.status === "present" ? parseSessionBlob(read.blob) : null

		return session !== null && String(session.userId) === userId ? session.rootUuid : null
	},
	onHeld: held => {
		syncHeld = held
		applyTray()
	},
	onPairs: pairs => {
		syncPairs = pairs
		applyTray()
	},
	now: Date.now,
	log: { info, warn }
})

// Uploads the drive still holds ask before a sign-out; with none, the user's cache goes with the session.
async function confirmMountsSignOut(pending: number): Promise<boolean> {
	const options = {
		type: "warning" as const,
		buttons: [shellText("shellWait"), shellText("shellSignOut")],
		defaultId: 0,
		cancelId: 0,
		message: shellText("shellSignOutUploadingTitle"),
		detail: shellPlural("shellSignOutUploadingDetail", pending)
	}
	const { response } = await messageBoxOn(mainWindow, options)

	return response === 1
}

// Files the drive left on this device when the last role that uploads them went ask before a sign-out too.
async function confirmParkedMountsSignOut(parked: number): Promise<boolean> {
	const { response } = await messageBoxOn(mainWindow, parkedSignOutOptions(parked))

	return response === PARKED_SIGN_OUT
}

// Switching off the last role that uploads stops the drive's uploads until one is on again.
async function confirmLastRoleOff(waiting: number): Promise<boolean> {
	const { response } = await messageBoxOn(mainWindow, lastRoleOffOptions(waiting))

	return response === TURN_OFF_ANYWAY
}

// Windows: edits in the Filen in File Explorer root not uploaded yet ask before a sign-out, which keeps them aside once
// the root is unregistered, or holds the root when that fails (a changed file not all on disk that cannot be fetched,
// a file open in another program, a helper failure). getState gives a count only, never whether the changed files are
// all on disk, so one text tells both outcomes.
async function confirmCloudFilesSignOut(): Promise<boolean> {
	// null: the helper cannot say yet, or did not in time, so some may be pending.
	const pending = cloudFiles === null ? 0 : await cloudFiles.pendingUploads()

	if (pending === 0) {
		return true
	}

	const options = {
		type: "warning" as const,
		buttons: [shellText("shellWait"), shellText("shellSignOut")],
		defaultId: 0,
		cancelId: 0,
		message: shellText("shellSignOutCloudFilesTitle"),
		detail: pending === null ? shellText("shellSignOutCloudFilesBusyDetail") : shellPlural("shellSignOutCloudFilesDetail", pending)
	}
	const { response } = await messageBoxOn(mainWindow, options)

	return response === 1
}

// Where the network drive may not be, with the user's sync pairs.
async function mountPointContext(userId: string) {
	return { ...(await reservedDirectories(userId)), pairRoots: (await syncStoreFor(userId)).get().pairs.map(pair => pair.localRoot) }
}

// A slow DNS answer for an old server's host name only turns that server off.
const LEGACY_HOST_LOOKUP_TIMEOUT_MS = 3000

// The old client's rclone, caches and mount settings.
const legacyMounts = createLegacyMounts({
	userData: userDataPath,
	mountsDir: userId => path.join(mountsRoot, userId),
	owner: async () => legacyOwner(parseMarker((await migrationMarker.read())?.toString("utf8") ?? null)),
	binary: rclone?.binary ?? null,
	platform: process.platform,
	call: (op, args, userId, timeoutMs) => nativeSupervisor.callMounts(op, args, userId, timeoutMs),
	stash: migrationStash,
	storeFor: mountsStoreFor,
	credentialsFor: credentialStoreFor,
	mountPointContext,
	resolveHost: createHostResolver({ lookup, interfaces: () => os.networkInterfaces(), timeoutMs: LEGACY_HOST_LOOKUP_TIMEOUT_MS }),
	endLegacyDriveRclone: networkDrive =>
		endLegacyDriveRclone(
			{
				platform: PLATFORM,
				userData: userDataPath,
				env: process.env,
				run: runProgram,
				kill: (pid, signal) => process.kill(pid, signal),
				log: { info, warn }
			},
			networkDrive
		),
	log: { info, warn }
})

const mountsService = createMountsService({
	supervisor: nativeSupervisor,
	platform: process.platform,
	storeFor: mountsStoreFor,
	credentialsFor: credentialStoreFor,
	mountsDir: userId => path.join(mountsRoot, userId),
	logFile: path.join(userDataPath, "logs", "rclone.log"),
	mountName: identity.name,
	binary: rclone?.binary ?? null,
	fuse: {
		status: () => fuseStatus(fuseContext),
		gap: () => (PLATFORM === "linux" ? linuxFuseGap(fuseContext) : null),
		install: PLATFORM === "win32" && fuseInstaller !== null ? () => installWinFsp(fuseContext, fuseInstaller) : null
	},
	certificate: ensureCertificate,
	interfaces: () => os.networkInterfaces(),
	tokens: createRootTokens(Date.now),
	dialogs: {
		showOpenDialog,
		mountPointContext,
		confirmSignOut: confirmMountsSignOut,
		confirmParkedSignOut: confirmParkedMountsSignOut,
		confirmLastRoleOff,
		confirmOpenCopies: () => openInAppService.confirmSignOut(),
		...(PLATFORM === "win32" ? { confirmFileProviderSignOut: confirmCloudFilesSignOut } : {}),
		...(PLATFORM === "darwin" ? { confirmFileProviderSignOut: () => fileProvider.confirmOff("signOut") } : {})
	},
	shell: { openPath: target => shell.openPath(target) },
	clipboard: { writeText: text => clipboard.writeText(text) },
	legacy: legacyMounts,
	statusChanged: failed => {
		applyTray()
		notifyMountsFailed(failed)
	},
	now: Date.now,
	log: { info, warn }
})

// System Settings where extensions (File Providers among them) are switched on.
const FILE_PROVIDER_SETTINGS_URL = "x-apple.systempreferences:com.apple.ExtensionsPreferences"
const CLOUD_STORAGE = path.join(os.homedir(), "Library", "CloudStorage")

// Filen in Finder (macOS 14 and later) and Filen in File Explorer (Windows 10 version 2004 and later): the addon loads,
// or the helper starts, only for a user who has it on, or to switch it off.
const fileProviderContext: FileProviderAddonContext = {
	...nativeFiles,
	release: os.release(),
	execPath: process.execPath,
	load: loadNative
}
let fileProviderSupport: boolean | undefined

// Never in a build whose identity cannot have its own extension and helper registration (desktopVariant.ts).
function fileProviderSupported(): boolean {
	return (fileProviderSupport ??= BUILD.fileProvider && fileProviderSupportedOn(fileProviderContext))
}

const fileProviderStore = createFileProviderStore(
	userId => {
		const file = atomicFile(path.join(mountsRoot, userId, "fileProvider.json"))

		return {
			...file,
			write: async data => {
				await mountsDir(userId)
				await file.write(data)
			}
		}
	},
	warn,
	{ rereadUnreadable: PLATFORM === "win32" }
)

// macOS: files of a removed domain that were not uploaded yet: always told, with where they are, as they are the user's
// only copy. Where no notification can be shown, also as the user allows Filen none, the directory opens.
async function notifyFinderKept(directory: string): Promise<void> {
	if (!(await holdsKeptFiles(directory, readdir))) {
		return
	}

	info("file provider: files that were not uploaded yet were kept")

	const open = () => {
		void shell.openPath(directory)
	}
	const body = shellText("shellFinderKept", { path: shortenHome(directory, os.homedir()) })

	if (!notifier.notify({ title: "Filen", body, onClick: open, onFailed: open })) {
		open()
	}
}

// macOS: asked before the user's switch-off, sign-out or first PIN; a revoked session cannot wait and never asks.
async function confirmFinderOff(action: FileProviderOffAction, pending: number | null): Promise<boolean> {
	const { response } = await messageBoxOn(mainWindow, finderOffOptions(action, pending))

	return response === FINDER_OFF_ANYWAY
}

let cloudFiles: CloudFilesAddon | null = null

// Items an unregister kept, renamed aside: always told, as they are the user's only copy of those changes. Without
// notifications, the folder they are in is opened instead, as the helper forgets a report once main read it.
function notifyCloudFilesKept(kept: { count: number; path: string }): void {
	const open = () => {
		void shell.openPath(kept.path)
	}

	if (!notifier.notify({ title: "Filen", body: shellPlural("shellCloudFilesKept", kept.count), onClick: open })) {
		warn("cloud-files: notifications are not supported; opening where the kept items are")
		open()
	}
}

// A switch-off the helper held back, as it would delete changed files not downloaded yet: told, as the user expects
// Filen in File Explorer gone.
function notifyCloudFilesHeld(): void {
	if (!notifier.notify({ title: "Filen", body: shellText("shellCloudFilesSwitchOffHeld") })) {
		warn("cloud-files: notifications are not supported; the held switch-off is not told")
	}
}

// Conflict copies and kept items in the served root, as the addon gathers them: told, a click opens the Filen
// directory. Without notifications they are in the log's counts only.
function notifyCloudFilesNoticed(notice: CloudFilesNotice): void {
	const bodies = [
		...(notice.conflicts > 0 ? [shellPlural("shellCloudFilesConflicts", notice.conflicts)] : []),
		...(notice.kept > 0 ? [shellPlural("shellCloudFilesKeptLocal", notice.kept)] : [])
	]

	for (const body of bodies) {
		const told = notifier.notify({
			title: "Filen",
			body,
			onClick: () => {
				void shell.openPath(cloudFilesPaths.root)
			}
		})

		if (!told) {
			warn("cloud-files: notifications are not supported; conflict copies and kept items are not told")

			return
		}
	}
}

function cloudFilesAddon(): CloudFilesAddon {
	return (cloudFiles ??= createCloudFilesAddon({
		helper: {
			command: () => ({
				file: cloudFilesHelperPath(fileProviderContext) ?? path.join(process.resourcesPath, "native", CLOUD_FILES_EXE),
				args: ["--state-dir", cloudFilesPaths.state]
			}),
			spawn: (file, args) => spawnHelperProcess(file, args, cloudFilesHelperEnvironment(process.env, { packaged: app.isPackaged })),
			log: { info, warn },
			now: Date.now,
			networkOnline: networkState.online,
			maxConcurrentFiles: () => transfersFilesAtOnce(currentPrefs()),
			runningChanged: watchNetwork
		},
		root: cloudFilesPaths.root,
		branding: { displayName: CLOUD_FILES_DISPLAY_NAME, icon: cloudFilesIcon(fileProviderContext, warn) },
		explorerCommands: () =>
			cloudFilesCommands(
				{ packaged: app.isPackaged, execPath: process.execPath },
				{
					menu: shellText("shellExplorerMenu"),
					share: shellText("shellExplorerShare"),
					web: shellText("shellExplorerWeb"),
					versions: shellText("shellExplorerVersions")
				},
				warn
			),
		base: cloudFilesPaths.base,
		stateDir: cloudFilesPaths.state,
		dataDir: cloudFilesPaths.data,
		rootConflict: async userId => {
			const taken = [
				...(await syncStoreFor(userId)).get().pairs.map(pair => pair.localRoot),
				...configuredMountPoints((await mountsStoreFor(userId)).get(), process.platform)
			]

			// Pair roots are real paths; the root is compared as spelled and as its real path (a junctioned home).
			const roots = [cloudFilesPaths.root, await realOrBelowParent(cloudFilesPaths.root)]

			return taken.some(dir => roots.some(root => overlaps(root, dir, process.platform)))
		},
		onKept: notifyCloudFilesKept,
		onNoticed: notifyCloudFilesNoticed,
		fs: {
			mtimeMs: async file => {
				try {
					return (await stat(file)).mtimeMs
				} catch (error) {
					if (errorCode(error) === "ENOENT") {
						return null
					}

					throw error
				}
			},
			listDirs: async dir => {
				try {
					return (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)
				} catch (error) {
					if (errorCode(error) === "ENOENT") {
						return []
					}

					throw error
				}
			},
			removeDir: dir => rm(dir, { recursive: true, force: true })
		},
		swept: atomicFile(path.join(userDataPath, "cloudFiles.swept")),
		log: { info, warn }
	}))
}

// Windows, before the launch registers anything: roots an elevated uninstall or an unfinished sign-out left.
async function sweepCloudFiles(): Promise<void> {
	if (PLATFORM !== "win32" || !fileProviderSupported() || cloudFilesHelperMissing(fileProviderContext)) {
		return
	}

	await sweepAtLaunch({ vault: sessionVault, store: fileProviderStore, sweep: keepUser => cloudFilesAddon().sweep(keepUser) })
}

const fileProvider = createFileProviderService({
	supported: fileProviderSupported,
	addon: createFileProviderAddon(fileProviderContext, cloudFilesAddon),
	vault: sessionVault,
	store: fileProviderStore,
	clearOwed: atomicFile(path.join(userDataPath, "fileProvider.clearOwed")),
	removeOwed: atomicFile(path.join(userDataPath, "fileProvider.removeOwed")),
	pinSet: () => appLock?.status().enabled ?? true,
	// isInApplicationsFolder exists on macOS only.
	translocated: () =>
		PLATFORM === "darwin" &&
		runsTranslocated({ packaged: app.isPackaged, inApplications: app.isInApplicationsFolder(), appPath: app.getAppPath() }),
	cloudStorage: {
		root: CLOUD_STORAGE,
		list: async () => {
			try {
				const entries = await readdir(CLOUD_STORAGE, { withFileTypes: true })

				return entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
			} catch (error) {
				if (errorCode(error) === "ENOENT") {
					return []
				}

				throw error
			}
		}
	},
	openPath: target => shell.openPath(target),
	...(PLATFORM === "darwin"
		? {
				onKept: (directory: string) => {
					void notifyFinderKept(directory)
				},
				confirmOff: confirmFinderOff,
				networkOnline: networkState.online
			}
		: {}),
	...(PLATFORM === "win32"
		? {
				windows: {
					startOver: () => {
						cloudFilesAddon().retry()
					},
					onSwitchOffHeld: notifyCloudFilesHeld,
					unbranded: () => cloudFiles?.unbranded() ?? false,
					unsettledRoots: () => cloudFiles?.unsettledRoots() ?? [],
					heldRoots: () => cloudFiles?.heldRoots() ?? [],
					abandon: async userId => abandonedOf(await cloudFilesAddon().abandon(userId)),
					revealDirectory: () => Promise.resolve(existsSync(cloudFilesPaths.root) ? cloudFilesPaths.root : null),
					helperMissing: () => cloudFilesHelperMissing(fileProviderContext)
				}
			}
		: {}),
	// Windows has no settings of its own for a sync root.
	openSettings: () => (PLATFORM === "darwin" ? shell.openExternal(FILE_PROVIDER_SETTINGS_URL) : Promise.resolve()),
	log: { info, warn }
})

// The session left the vault: rclone stops, then the host, then the user's local data goes (signOut.ts).
// Where the page last was, kept in memory so a window recreated after the idle destroy reopens there (reopenUrl).
let lastPageUrl: string | null = null

function signOut(userId: string | null): Promise<void> {
	lastPageUrl = null
	badge.clear()

	return signOutFlow.signOut(userId)
}

function isLocked(): boolean {
	return appLock?.status().locked ?? true
}

// Only a packaged app has a feed (electron-builder's app-update.yml) and an install to replace.
let updater: Updater | null = null

function currentPrefs() {
	return prefs?.get() ?? DEFAULT_PREFS
}

// The Finder extension reads the Transfers card's files-at-once cap from the app group; only a packaged app of a build
// with the extension has it and the group's entitlement.
const filesAtOnceFile =
	PLATFORM === "darwin" && app.isPackaged && BUILD.fileProvider
		? createFilesAtOnceFile({
				file: atomicFile(path.join(macAppGroupDir(app.getPath("home")), FILES_AT_ONCE_FILE_NAME)),
				ensureDir: async () => {
					await mkdir(macAppGroupDir(app.getPath("home")), { recursive: true })
				},
				log: { warn }
			})
		: null

// The Transfers card's cap reaches the Finder extension and a running Cloud Files helper; each is written or told only
// when it differs from what it has.
function applyTransfersFilesAtOnce(): void {
	filesAtOnceFile?.set(transfersFilesAtOnce(currentPrefs()))
	cloudFiles?.maxConcurrentFilesChanged()
}

let mainWindow: BrowserWindow | null = null
let quitting = false
// Set once will-quit runs and never reset (unlike `quitting`): the host is stopping, so no window opens and no page
// can cancel the quit.
let shuttingDown = false
const sessionEnd = createSessionEnd(source => {
	info(`quit: the OS session ends (${source}); no confirm`)
})

// A SIGTERM ends the app as the OS session's end does: no busy prompt (a user's quit still asks).
// Squirrel.Mac resets SIGTERM to the default action after staging (lifecycle.ts createSquirrelRearm).
const rearmSigtermAfterSquirrel = createSquirrelRearm(
	sigterm,
	(run, ms) => {
		const timer = setTimeout(run, ms)

		timer.unref()

		return () => {
			clearTimeout(timer)
		}
	},
	info
)

function endBySigterm(): void {
	info("quit: SIGTERM")
	// On disk before anything else can end the process.
	fileLog.flushSync()
	sessionEnd.signaled()
	app.quit()
}
// Set once the update installer is launched: the page's unload confirm was answered for it (or there was nothing to
// confirm), and a cancel could not stop the installer anyway.
let installingUpdate = false
// The versions the tray's restart item and an install on quit were last logged for: each is logged once per version
// (scripts/ci/e2e/updateFlow.ts reads these lines, and every reminder's).
let trayOfferLogged: string | null = null
let quitInstallLogged: string | null = null

// Restart into the downloaded update: what the user asked for, or right away under the install tests' feed. Nothing
// else ever restarts the app; an update otherwise installs on the next quit.
function installUpdateNow(): void {
	if (updater === null || installingUpdate) {
		return
	}

	// The window's close handler would otherwise only hide it, and the install waits for every window to close.
	quitting = true
	installingUpdate = true
	applyTrayMenu()
	// Squirrel's install runs its own transaction: the handler it may have reset is back for the quit that follows.
	sigterm.rearm()

	if (!updater.install()) {
		warn("updater: nothing to install")
		quitting = false
		installingUpdate = false
		applyTrayMenu()
	}
}

// The page's Restart (the toast, Settings) and the tray's item: asked here, before the installer starts (Windows and
// Linux launch it before quitting, so the page's own unload confirm would come too late). A cancel installs nothing;
// the update still installs on the next quit.
function restartToUpdate(window: BrowserWindow | null): void {
	if (updater === null || updater.ready() === null || installingUpdate) {
		return
	}

	const busy = busyNow()

	if (shouldConfirmRestart(busy)) {
		const detailKeys = busyDetailKeys(busy)

		info(`updater: restart asked while busy (${detailKeys.join(", ")})`)

		if (!confirmUnload(window, shellText("shellBusyRestart"), busyDetail(detailKeys, shellText))) {
			info("updater: restart cancelled while busy")

			return
		}

		info("updater: restart confirmed while busy")
	}

	installUpdateNow()
}

// The installer did not start (a declined elevation, Squirrel's error): the app keeps running and says so.
function updateInstallFailed(): void {
	quitting = false
	installingUpdate = false
	applyTrayMenu()

	const options = {
		type: "warning" as const,
		message: shellText("shellUpdateFailedTitle"),
		detail: shellText("shellUpdateFailedDetail")
	}

	void messageBoxOn(mainWindow, options)
}

function currentUpdateState(): DesktopUpdateState {
	return updater === null
		? { available: false, ready: null, checking: false, downloading: null, lastCheck: null, failure: null }
		: { available: true, ...updater.status() }
}

function pushUpdateState(): void {
	mainWindow?.webContents.send(CHANNELS.updateState, currentUpdateState())
}

// When the update toast last showed (UPDATE_REMINDER_FILE): read once, then kept here and written behind, one write
// after the other. Null until read, and no reminder before.
const reminderFile = atomicFile(path.join(userDataPath, UPDATE_REMINDER_FILE))
let reminderStore: StoreFileRead<UpdateReminderRecord | null> | null = null
let reminderRecord: UpdateReminderRecord | null = null
let reminderWrite = Promise.resolve()
// The main window's page finished loading and has not started another since.
let pageLoaded = false

// Read once the single-instance lock is held, as the window state is.
function loadUpdateReminder(): void {
	void readStoreFile(reminderFile, parseUpdateReminder, null, "update reminder", warn).then(stored => {
		reminderStore = stored
		reminderRecord = stored.value
		maybeRemind()
	})
}

// The page's "Update ready" toast, at most once a day across versions and only while the window is in use. Asked only
// when the window is focused or shown, its page loaded, or an update became ready: no timer.
function maybeRemind(): void {
	const version = updater?.ready() ?? null
	const window = mainWindow
	const store = reminderStore

	if (version === null || window === null || store === null || installingUpdate) {
		return
	}

	const now = Date.now()

	if (
		!windowInUse({ visible: window.isVisible(), minimized: window.isMinimized(), focused: window.isFocused(), loaded: pageLoaded }) ||
		!reminderDue(reminderRecord, now)
	) {
		return
	}

	window.webContents.send(CHANNELS.updateReminder, version)
	info(`updater: reminder shown for ${version}`)

	const record: UpdateReminderRecord = { version: 1, shownAt: now }

	reminderRecord = record
	reminderWrite = reminderWrite
		.then(async () => {
			await store.beforeWrite()
			await reminderFile.write(Buffer.from(JSON.stringify(record)))
		})
		.catch((error: unknown) => {
			warn(`update reminder not saved: ${errorCode(error)}`)
		})
}

// The window needs the app protocol and the migration; a show asked for before (activate, second-instance, the
// tray) is remembered and honoured once startup finished.
let started = false
let showRequested = false
// Settles where `started` is set.
const startup = Promise.withResolvers<void>()

// What the current page reported; a new page starts from nothing.
let unloadHolds = 0
let audioPlaying = false
let mediaTransport: DesktopMediaTransport = "none"
let smoothTransitions = false
let assistantHidden = false
// The page listens for menu actions; until then clicked ones wait here.
let menuReady = false
let pendingMenuActions: readonly DesktopMenuAction[] = []

// Windows and Linux: each window's last title bar style from its page, so a zoom change re-sizes an open layer's row.
const titleBarStyles = new WeakMap<BrowserWindow, TitleBarStyle>()

function applyTitleBarStyle(window: BrowserWindow, style: TitleBarStyle): void {
	titleBarStyles.set(window, style)
	window.setTitleBarOverlay(titleBarOverlayOf(style, window.webContents.getZoomFactor()))
}

// macOS: the windows whose page has a full-window layer open, so a zoom change re-centres the lights on its header.
const windowLayersOpen = new WeakSet<BrowserWindow>()

function applyWindowLayerOpen(window: BrowserWindow, open: boolean): void {
	if (open) {
		windowLayersOpen.add(window)
	} else {
		windowLayersOpen.delete(window)
	}

	window.setWindowButtonPosition(trafficLightPosition(open, window.webContents.getZoomFactor()))
}

// Each window's push of its state to the page (trackWindowState), for a zoom change, which no window event reports.
const windowStateSenders = new WeakMap<BrowserWindow, () => void>()

// After a zoom change: the open layer's row (Windows, Linux) or lights (macOS) follow the header's new size, and the
// page hears the new zoom.
function windowZoomChanged(window: BrowserWindow | null): void {
	if (window === null || window.isDestroyed()) {
		return
	}

	if (PLATFORM === "darwin") {
		if (windowLayersOpen.has(window)) {
			applyWindowLayerOpen(window, true)
		}
	} else {
		const style = titleBarStyles.get(window)

		if (style?.layerOpen === true) {
			applyTitleBarStyle(window, style)
		}
	}

	windowStateSenders.get(window)?.()
}

// The window keys and the View menu's zoom items: one step of the focused page's zoom.
function zoomWindow(contents: WebContents, step: DesktopZoomStep): void {
	contents.setZoomLevel(zoomLevelAfter(contents.getZoomLevel(), step))
	windowZoomChanged(BrowserWindow.fromWebContents(contents))
}

function resetPageState(): void {
	// A new or crashed page has no layer; the strip and the lights come back even if the page never reports again.
	const style = mainWindow === null || mainWindow.isDestroyed() ? undefined : titleBarStyles.get(mainWindow)

	if (mainWindow !== null && style?.layerOpen === true) {
		applyTitleBarStyle(mainWindow, { ...style, layerOpen: false })
	}

	if (PLATFORM === "darwin" && mainWindow !== null && !mainWindow.isDestroyed()) {
		applyWindowLayerOpen(mainWindow, false)
	}

	unloadHolds = 0
	pageLoaded = false
	audioPlaying = false
	menuReady = false
	setSmoothTransitions(false)
	setAssistantHidden(false)
	setMediaTransport("none")
	scheduleIdleDestroy()
}

// Smooth Transitions' check in the Controls menu and the tray: whether the page's player blends tracks now.
function setSmoothTransitions(active: boolean): void {
	if (active === smoothTransitions) {
		return
	}

	smoothTransitions = active
	applyMenu()
	applyTrayMenu()
}

// The View menu's Toggle Assistant is left out while the page reports the assistant hidden.
function setAssistantHidden(hidden: boolean): void {
	if (hidden === assistantHidden) {
		return
	}

	assistantHidden = hidden
	applyMenu()
}

// The Controls menu and the tray offer the transport only while the page has something queued.
function setMediaTransport(state: DesktopMediaTransport): void {
	if (state === mediaTransport) {
		return
	}

	mediaTransport = state
	applyMenu()
	applyTrayMenu()
}

function showWindow(): void {
	// The tray, dock, menu and page all come here: a quitting app opens no window.
	if (shuttingDown) {
		return
	}

	if (!started) {
		showRequested = true

		return
	}

	// Before anything shows again, so a window hidden through a sleep never shows its page unlocked.
	lockInactivity.check()

	if (mainWindow === null) {
		createWindow()

		return
	}

	if (mainWindow.isMinimized()) {
		mainWindow.restore()
	}

	mainWindow.show()
	mainWindow.focus()
}

function openExternally(url: string): void {
	if (classifyNavigation(url, APP_ORIGIN) === "external") {
		void shell.openExternal(url)
	}
}

const DRAWS_OWN_BORDER = drawsOwnBorder(PLATFORM, process.getSystemVersion())

// The page keys its chrome off this state (the Windows 10 border, the macOS traffic-light inset in fullscreen).
// Windows has no snap event, so resize re-reads it; unchanged states are not resent.
function trackWindowState(window: BrowserWindow): void {
	let sent = ""

	const send = () => {
		const state: WindowState = {
			maximized: window.isMaximized(),
			fullScreen: window.isFullScreen(),
			snapped: PLATFORM === "win32" && window.snapped,
			drawsBorder: DRAWS_OWN_BORDER,
			zoomFactor: window.webContents.getZoomFactor()
		}
		const serialized = JSON.stringify(state)

		if (serialized !== sent) {
			sent = serialized
			window.webContents.send(CHANNELS.windowState, state)
		}
	}

	windowStateSenders.set(window, send)

	window.webContents.on("dom-ready", () => {
		sent = ""
		send()
	})

	for (const event of ["maximize", "unmaximize", "enter-full-screen", "leave-full-screen", "resize"] as const) {
		window.on(event as "maximize", send)
	}
}

// Presenter View's second window, by the app window whose page opens it.
const presenterViews = new WeakMap<BrowserWindow, PresenterView<BrowserWindow>>()

function presenterViewOf(window: BrowserWindow | null): PresenterView<BrowserWindow> | undefined {
	return window === null ? undefined : presenterViews.get(window)
}

// A native Wayland client cannot place its windows: they stay where the compositor puts them.
const PLACES_WINDOWS = PLATFORM !== "linux" || process.env["XDG_SESSION_TYPE"] !== "wayland"

function trackPresenterView(window: BrowserWindow): PresenterView<BrowserWindow> {
	const view = createPresenterView<BrowserWindow>({
		window,
		locked: isLocked,
		placement: () =>
			PLACES_WINDOWS
				? presenterPlacement(
						screen.getAllDisplays(),
						screen.getPrimaryDisplay().id,
						screen.getDisplayMatching(window.getBounds()).id
					)
				: null,
		options: bounds => presenterWindowOptions(initialColors(nativeTheme.shouldUseDarkColors).color, !app.isPackaged, bounds),
		workAreaNear: bounds => screen.getDisplayMatching(bounds).workArea,
		primaryWorkArea: () => screen.getPrimaryDisplay().workArea,
		changed: notes => {
			info(notes === null ? "window: presenter view closed" : "window: presenter view opened")
			// Its input counts too.
			lockInactivity.rearm()
			scheduleIdleDestroy()
		}
	})

	presenterViews.set(window, view)
	window.webContents.on("did-create-window", view.created)

	return view
}

// The window's normal bounds and whether it is maximized; null while fullscreen or minimized, and once it is gone. While
// the presenter view has it on another display, what it was before.
function captureWindow(window: BrowserWindow): SavedWindowState | null {
	if (window.isDestroyed()) {
		return null
	}

	const saved = presenterViewOf(window)?.savedState()

	if (saved !== undefined) {
		return saved
	}

	return captureState({
		normalBounds: window.getNormalBounds(),
		maximized: window.isMaximized(),
		fullScreen: window.isFullScreen(),
		minimized: window.isMinimized()
	})
}

// Debounced: a burst of moves costs a timer reset each, the capture runs once when it settles.
function trackWindowBounds(window: BrowserWindow): void {
	const capture = () => captureWindow(window)
	const record = () => {
		windowStates?.record(capture)
	}

	for (const event of ["move", "resize", "maximize", "unmaximize"] as const) {
		window.on(event as "move", record)
	}
}

// At once (hide, idle destroy), except while quitting: then it waits for will-quit's synchronous write, so no async
// write starts on the quit path.
function saveWindowState(window: BrowserWindow): void {
	if (quitting) {
		windowStates?.stage(captureWindow(window))
	} else {
		void windowStates?.saveNow(captureWindow(window))
	}
}

let idleTimer: NodeJS.Timeout | undefined

// A hidden window gives its renderer back after a while, unless the page still has work that must not be dropped.
function scheduleIdleDestroy(): void {
	clearTimeout(idleTimer)
	idleTimer = undefined

	const window = mainWindow

	if (window === null) {
		return
	}

	// The app's window may count as hidden while the presenter window covers it.
	const idle = () =>
		idleDestroyDue({
			visible: window.isVisible() || (presenterViewOf(window)?.window() ?? null) !== null,
			current: mainWindow === window,
			unloadHolds,
			audioPlaying
		})

	if (!idle()) {
		return
	}

	idleTimer = setTimeout(() => {
		idleTimer = undefined

		if (idle()) {
			saveWindowState(window)
			window.destroy()
		}
	}, IDLE_DESTROY_DELAY_MS)
}

// Every lock change the page did not just ask for reaches it here; the menu and tray offer "Lock" only while unlocked.
function lockChanged(): void {
	if (appLock !== null) {
		mainWindow?.webContents.send(CHANNELS.lockChanged, appLock.status())
	}

	presenterViewOf(mainWindow)?.lockChanged()

	lockInactivity.rearm()
	applyMenu()
	applyTrayMenu()
	applyNotifications()
}

function lockNow(): void {
	if (appLock?.lock() === true) {
		info("app lock: locked")
		lockChanged()
	}
}

// Pointer movement does not count: a pointer drifting across the window must not keep the app unlocked, and it is by
// far the noisiest input.
const PASSIVE_INPUT = new Set<string>(["mouseMove", "mouseEnter", "mouseLeave", "pointerMove", "pointerRawUpdate"])

function onInputEvent(_event: unknown, input: { type: string }): void {
	if (!PASSIVE_INPUT.has(input.type)) {
		lockInactivity.activity()
	}
}

// The contents the input listener is on, the app window's and the presenter window's; only while the lock can come, so
// without a PIN, while locked or under Never no input reaches JS at all.
let inputContents: readonly WebContents[] = []

function listenForInput(listen: boolean): void {
	const contents = listen
		? [mainWindow?.webContents, presenterViewOf(mainWindow)?.window()?.webContents].filter(entry => entry !== undefined)
		: []

	for (const left of inputContents) {
		if (!contents.includes(left) && !left.isDestroyed()) {
			left.off("input-event", onInputEvent)
		}
	}

	for (const added of contents) {
		if (!inputContents.includes(added)) {
			added.on("input-event", onInputEvent)
		}
	}

	inputContents = contents
}

// "Lock after": no input in Filen's windows for the chosen time, hidden time included. Never (0) still locks at launch,
// on Lock now and on the OS screen lock.
const lockInactivity = inactivityLock({
	lockAfterSeconds: () => currentPrefs().lockAfterSeconds,
	armed: canLock,
	lock: lockNow,
	listen: listenForInput
})

function hideWindow(window: BrowserWindow): void {
	presenterViewOf(window)?.hiding()

	// Hiding a fullscreen window leaves an empty fullscreen Space behind on macOS.
	if (window.isFullScreen()) {
		window.once("leave-full-screen", () => window.hide())
		window.setFullScreen(false)
	} else {
		window.hide()
	}
}

// The page's beforeunload asks to stay only while lib/unloadGuard.ts holds something (transfers, unsaved changes);
// main asks the same before quitting while native transfers run (no window when the idle one was destroyed). `detail`:
// the body, the general one unless main knows only open copies' edits are pending.
function confirmUnload(window: BrowserWindow | null, action: string, detail = shellText("shellBusyDetail")): boolean {
	if (window !== null && !window.isVisible()) {
		window.show()
	}

	const options = busyConfirmOptions(action, detail)

	// The box blocks main until it is answered, and a batched line with it: what led to it is on disk first.
	fileLog.flushSync()
	return messageBoxSyncOn(window, options) === BUSY_CONFIRM_PROCEED
}

let badgeDot: NativeImage | null = null

const badge = createBadge(count => {
	if (PLATFORM !== "win32") {
		// Linux shows it only in launchers that support the Unity count.
		app.setBadgeCount(count)

		return
	}

	if (count > 0) {
		badgeDot ??= nativeImage.createFromBitmap(badgeDotBitmap(), { width: BADGE_DOT_SIZE, height: BADGE_DOT_SIZE })
	}

	mainWindow?.setOverlayIcon(count > 0 ? badgeDot : null, count > 0 ? shellPlural("shellBadgeUnread", count) : "")
}, warn)

// The main window as a log line says it: none, or visible, minimized or hidden.
function windowState(window: BrowserWindow | null): string {
	if (window === null) {
		return "none"
	}

	return window.isMinimized() ? "minimized" : window.isVisible() ? "visible" : "hidden"
}

function createWindow(): void {
	info("window: creating")

	// From memory: a window recreated after the idle destroy reads no file.
	const saved = windowStates?.current() ?? null
	const placement = placeWindow(
		saved,
		saved === null ? null : screen.getDisplayMatching(saved).workArea,
		screen.getPrimaryDisplay().workArea
	)
	const window = new BrowserWindow(
		windowOptions(
			PLATFORM,
			initialColors(nativeTheme.shouldUseDarkColors),
			path.join(import.meta.dirname, "preload.cjs"),
			!app.isPackaged,
			app.getVersion(),
			fileProviderSupported(),
			placement
		)
	)

	trackWindowState(window)
	trackWindowBounds(window)

	const presenterView = trackPresenterView(window)

	// Development builds only: Windows and Linux have no View menu to hold the dev tools item. The page's own keys
	// (zoom, full screen, close) are the web keymap's, so they stay rebindable and a viewer can take them first.
	if (!app.isPackaged && PLATFORM !== "darwin") {
		window.webContents.on("before-input-event", (event, input) => {
			if (isDevToolsKey(input)) {
				event.preventDefault()
				window.webContents.toggleDevTools()
			}
		})
	}

	// Kept: the contents are gone by the time "destroyed" fires.
	const contentsId = window.webContents.id

	window.webContents.on("did-finish-load", () => {
		pageLoaded = true
		pushUpdateState()
		maybeRemind()

		if (pendingOpenPair !== null) {
			window.webContents.send(CHANNELS.syncOpenPair, pendingOpenPair)
			pendingOpenPair = null
		}

		if (pendingExplorerCommand !== null) {
			window.webContents.send(CHANNELS.explorerCommand, pendingExplorerCommand)
			pendingExplorerCommand = null
		}

		if (pendingNotificationTarget !== null) {
			window.webContents.send(CHANNELS.notificationOpen, pendingNotificationTarget)
			pendingNotificationTarget = null
		}
	})

	// A new document or none: the old page's sync subscription and plans go, and its assistant engine.
	window.webContents.on("did-navigate", () => {
		assistantService.pageGone(contentsId)
		syncService.pageGone(contentsId)
		mountsService.pageGone(contentsId)
		transfersService.pageGone(contentsId)
		offlineService.pageGone(contentsId)
		openInAppService.pageGone(contentsId)
		foregroundRendering.pageGone(contentsId)
	})
	window.webContents.on("destroyed", () => {
		assistantService.pageGone(contentsId)
		syncService.pageGone(contentsId)
		mountsService.pageGone(contentsId)
		transfersService.pageGone(contentsId)
		offlineService.pageGone(contentsId)
		openInAppService.pageGone(contentsId)
		dragOut.pageGone(contentsId)
		foregroundRendering.pageGone(contentsId)
	})
	// Before the old document goes: its unbegun drag sessions (and their downloads) end at once.
	window.webContents.on("did-start-navigation", details => {
		if (details.isMainFrame && !details.isSameDocument) {
			pageLoaded = false
			dragOut.pageGone(contentsId)
		}
	})

	window.webContents.setWindowOpenHandler(({ url, frameName }) => {
		if (opensPresenterWindow(url, frameName)) {
			return presenterView.open()
		}

		openExternally(url)

		return { action: "deny" }
	})

	window.webContents.on("will-navigate", (event, url) => {
		if (classifyNavigation(url, APP_ORIGIN) !== "inApp") {
			event.preventDefault()
			openExternally(url)
		}
	})

	window.webContents.on("did-navigate", resetPageState)

	// Ctrl+wheel: the request comes before the new zoom applies. Chromium sends none on macOS.
	if (PLATFORM !== "darwin") {
		window.webContents.on("zoom-changed", () => {
			setImmediate(() => {
				windowZoomChanged(window)
			})
		})
	}

	const rememberUrl = (_event: unknown, url: string) => {
		if (mainWindow === window && classifyNavigation(url, APP_ORIGIN) === "inApp") {
			lastPageUrl = url
		}
	}

	window.webContents.on("did-navigate", rememberUrl)
	window.webContents.on("did-navigate-in-page", rememberUrl)

	// A reload after a crash that crashes again before its page came up leaves the window to be recreated.
	let recovering = false

	window.webContents.on("dom-ready", () => {
		recovering = false
	})

	// The page's own load failing, and the renderer hanging: no URL logged, as it can name a drive item.
	window.webContents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
		if (isMainFrame) {
			warn(`page load failed: ${String(code)} ${description}`)
		}
	})
	window.on("unresponsive", () => {
		warn("window: unresponsive")
	})
	window.on("responsive", () => {
		info("window: responsive again")
	})

	window.webContents.on("render-process-gone", (_event, details) => {
		resetPageState()
		presenterView.gone()
		assistantService.pageGone(contentsId)
		// Its uploads' file turns at once, whether the page is reloaded, the window recreated or left closed.
		transfersService.pageGone(contentsId)
		dragOut.pageGone(contentsId)
		foregroundRendering.pageGone(contentsId)

		const action = rendererGoneAction(details.reason, window.isVisible(), recovering)
		const gone = `renderer gone: ${details.reason} (exit code ${String(details.exitCode)}); ${action}`

		// A clean exit (the window closed) is no warning.
		if (action === "ignore") {
			info(gone)

			return
		}

		warn(gone)

		if (action === "reload") {
			recovering = true
			window.webContents.reload()
		} else {
			// It crashed again while recovering: the next window starts at the root, not on the page that crashed.
			lastPageUrl = null
			window.destroy()
		}
	})

	sessionEnd.watchWindow(window)
	window.webContents.on("will-prevent-unload", event => {
		if (
			shuttingDown ||
			!unloadGuardAsks({ installingUpdate, sessionEnding: sessionEnd.ending() }) ||
			confirmUnload(window, shellText(quitting ? "shellBusyQuit" : "shellBusyLeave"))
		) {
			event.preventDefault()
		} else {
			quitting = false
			quitAfterDrag.reset()
		}
	})

	window.once("ready-to-show", () => {
		const actions = readyToShowActions(placement, window.getBounds(), PLATFORM)

		if (actions.setBounds !== null) {
			window.setBounds(actions.setBounds)
		}

		// Before show, so the window appears maximized over its restored normal bounds.
		if (actions.maximize) {
			window.maximize()
		}

		window.show()
	})

	window.on("close", event => {
		const action = closeAction(PLATFORM, quitting, currentPrefs().minimizeToTray)

		if (action === "close") {
			// Quitting: a window closed before before-quit (the update install) still hands will-quit its bounds.
			windowStates?.stage(captureWindow(window))

			return
		}

		event.preventDefault()

		if (action === "hide") {
			hideWindow(window)
		} else {
			// Through app.quit, so the page's unload guard gets its confirm and a cancel keeps everything running; after
			// this close event, which the quit would otherwise re-enter.
			setImmediate(() => {
				app.quit()
			})
		}
	})

	window.on("hide", () => {
		saveWindowState(window)
		scheduleIdleDestroy()
	})
	window.on("show", () => {
		scheduleIdleDestroy()
		lockInactivity.check()
		maybeRemind()
		badge.apply()
	})
	window.on("focus", maybeRemind)

	// The taskbar button takes no overlay while the window is hidden and comes back without one; Windows may add it only
	// after "show".
	if (PLATFORM === "win32") {
		window.on("focus", () => {
			badge.apply()
		})
	}

	window.on("restore", () => {
		lockInactivity.check()
	})

	window.on("closed", () => {
		if (mainWindow === window) {
			mainWindow = null
			watchNetwork()
			resetPageState()
			lockInactivity.rearm()
		}

		presenterView.gone()
	})

	mainWindow = window
	watchNetwork()
	// The input listener moves to the new contents.
	lockInactivity.rearm()
	void window.loadURL(reopenUrl(lastPageUrl, APP_ORIGIN))
}

// A menu click reaches the page once it listens; with no window one is created and the action waits for it.
function runMenuAction(action: DesktopMenuAction): void {
	const delivery = deliverMenuAction(action, pendingMenuActions, {
		locked: isLocked(),
		listening: mainWindow !== null && menuReady
	})

	pendingMenuActions = delivery.pending

	if (delivery.send !== null) {
		mainWindow?.webContents.send(CHANNELS.menuAction, delivery.send)
	}

	showWindow()
}

// The audio transport from the tray or the Controls menu acts on the page that has the queue, without bringing the
// window up; with no page listening there is nothing queued to act on.
function runTransportAction(action: DesktopMenuAction): void {
	if (mainWindow !== null && menuReady && !isLocked()) {
		mainWindow.webContents.send(CHANNELS.menuAction, action)
	}

	// A checkbox item flips its own check when clicked; the menus show the page's state again until it reports a change
	// (none when the page refused, e.g. while the feature is unavailable).
	if (action === "audio.smoothTransitions") {
		applyMenu()
		applyTrayMenu()
	}
}

// File > Close: another of the app's windows closes itself; the page closes its open dialog first (a file preview),
// or the window when none is open. While it is locked or not listening, the window closes right away.
function closeFocusedWindow(): void {
	const focused = BrowserWindow.getFocusedWindow()

	if (focused !== null && focused !== mainWindow) {
		focused.close()

		return
	}

	if (mainWindow === null) {
		return
	}

	if (menuReady && !isLocked()) {
		mainWindow.webContents.send(CHANNELS.menuAction, "desktop.close")
	} else {
		mainWindow.close()
	}
}

let menuShortcuts: MenuShortcuts = {}

// Windows and Linux have no menu bar (and no default menu's accelerators); macOS gets the full one.
function applyMenu(): void {
	Menu.setApplicationMenu(
		PLATFORM === "darwin"
			? Menu.buildFromTemplate(
					menuTemplate({
						shortcuts: menuShortcuts,
						devTools: !app.isPackaged,
						transport: mediaTransport,
						smoothTransitions,
						assistantHidden,
						locked: isLocked(),
						onAction: action => {
							if (TRANSPORT_ACTIONS.has(action)) {
								runTransportAction(action)
							} else {
								runMenuAction(action)
							}
						},
						onLock: canLock() ? lockNow : null,
						onClose: closeFocusedWindow,
						onZoom: step => {
							if (mainWindow !== null && !mainWindow.isDestroyed()) {
								zoomWindow(mainWindow.webContents, step)
							}
						},
						onWebsite: () => {
							void shell.openExternal("https://filen.io")
						}
					})
				)
			: null
	)
}

// Kept for the app's lifetime: the tray is how a window-less app (start minimized, minimize to tray, idle destroy)
// comes back on Windows and Linux.
let tray: Tray | null = null
const trayDirectory = app.isPackaged ? path.join(process.resourcesPath, "tray") : path.join(app.getAppPath(), "build", "tray")

// What the tray shows: sync's last aggregate while the host runs (or attention while a pair waits for the user), and
// what the mounts report.
let syncAggregate: NativeAggregate = "idle"
// A pass runs or waits to in any pair, which the aggregate hides behind attention, offline or idle.
let syncRunning = false
let syncHeld = false
let syncPairs: SyncPairs | null = null
// What a failed host no longer runs: its user's mounts, and whether the previous app's still wait to be taken over.
let stoppedMounts: { store: MountsStore; legacy: boolean } | null = null
let trayView: TrayView = INITIAL_TRAY_VIEW
// A pair to open once the page has loaded.
let pendingOpenPair: string | null = null
// Windows: a File Explorer command's dialog to open once the page has loaded.
let pendingExplorerCommand: DesktopExplorerCommand | null = null

// What a quit or a restart would interrupt now, from state already held.
function busyNow(): BusyState {
	return {
		unloadHolds,
		nativeTransfers: transfersService.active(),
		openCopies: openInAppService.unsynced(),
		syncing: syncRunning,
		mountUploads: mountsService.pendingUploads(),
		cloudFilesUploads: cloudFiles?.heldPendingUploads() ?? 0
	}
}

function trayImage(state: TrayState): NativeImage {
	return nativeImage.createFromPath(path.join(trayDirectory, trayIconFile(PLATFORM, state, trayView.update !== null)))
}

// Windows: the page opens a File Explorer command's dialog; the preload holds it until the page listens.
function sendExplorerCommand(command: DesktopExplorerCommand): void {
	const contents = mainWindow?.webContents

	if (contents !== undefined && !contents.isLoading()) {
		contents.send(CHANNELS.explorerCommand, command)
	} else {
		pendingExplorerCommand = command
	}
}

function openSyncPair(pairId: string): void {
	const contents = mainWindow?.webContents

	if (contents !== undefined && !contents.isLoading()) {
		contents.send(CHANNELS.syncOpenPair, pairId)
	} else {
		pendingOpenPair = pairId
	}
}

// A clicked notification's target, to open once the page has loaded.
let pendingNotificationTarget: DesktopNotificationTarget | null = null
// Whether the host was last told to raise any: a change is a change of demand.
let notificationsWanted: boolean | null = null

// What the host raises follows the prefs, the lock and the UI language.
function applyNotifications(): void {
	const config = notificationsConfig(currentPrefs(), isLocked(), shellText)
	const wanted = config.chat || config.contact

	nativeSupervisor.setNotifications(config)

	if (started && wanted !== notificationsWanted) {
		notificationsWanted = wanted
		nativeSupervisor.ensure(wanted ? "notifications on" : "notifications off")
	}
}

function openNotificationTarget(target: DesktopNotificationTarget): void {
	const contents = mainWindow?.webContents

	if (contents !== undefined && !contents.isLoading()) {
		contents.send(CHANNELS.notificationOpen, target)
	} else {
		pendingNotificationTarget = target
	}
}

// A chat message or contact request the host raised, as the page showed them: only while the user is elsewhere, with
// that kind's pref on and the app unlocked; one per chat or request, replacing the one before.
function showChatNotification(message: Extract<FromNative, { t: "notification" }>): void {
	if (!showsNotification(message.target, currentPrefs(), isLocked(), BrowserWindow.getFocusedWindow() !== null)) {
		return
	}

	const opens = notificationOpens(message.target)

	notifier.notify({
		title: message.title,
		body: message.body,
		tag: notificationTag(message.target),
		onClick: () => {
			showWindow()
			openNotificationTarget(opens)
		}
	})
}

// Sync and mount alerts, only while the user is elsewhere and wants them.
function notifyAlert(body: string, opens: AlertTarget): void {
	if (!currentPrefs().syncNotifications || BrowserWindow.getFocusedWindow() !== null) {
		return
	}

	notifier.notify({
		title: "Filen",
		body,
		onClick: () => {
			showWindow()

			if (opens.kind === "syncPair") {
				openSyncPair(opens.pairId)
			} else {
				openNotificationTarget(opens)
			}
		}
	})
}

function notifySyncAttention(host: DesktopSyncHostState): void {
	notifyAlert(
		shellText(host.state === "failed" ? "shellNotifySyncStopped" : "shellNotifySyncAttention"),
		syncAlertOpens(host, trayView.attentionPair)
	)
}

function notifyMountsFailed(roles: readonly DesktopMountsRole[]): void {
	const opens = mountsAlertOpens(roles)

	if (opens !== null) {
		notifyAlert(roleFailureMessage(roles), opens)
	}
}

async function readStoppedMounts(): Promise<void> {
	const user = await nativeSupervisor.user()

	if (user === null) {
		return
	}

	const store = await mountsStoreFor(user.userId)
	const legacy = await legacyMounts.wanted(user.userId)

	if (nativeSupervisor.state().state === "failed") {
		stoppedMounts = { store, legacy }
		applyTray()
	}
}

function applyTray(): void {
	const host = nativeSupervisor.state()
	const stopped = stoppedMounts === null ? [] : enabledRoles(stoppedMounts.store.get())
	const update = nextTray(trayView, {
		syncAggregate,
		syncRunning,
		syncHeld,
		syncPairs,
		host,
		mounts: mountsService.trayView(),
		mountsWanted: stopped.length > 0 || stoppedMounts?.legacy === true,
		update: updater?.ready() ?? null
	})

	trayView = update.view

	if (update.image) {
		tray?.setImage(trayImage(trayView.icon))
	}

	if (update.menu) {
		tray?.setToolTip(trayTooltip(trayView.lines))
		applyTrayMenu()
	}

	if (update.notify) {
		notifySyncAttention(host)
	}

	if (update.notifyMounts) {
		notifyAlert(roleFailureMessage(stopped), mountsAlertOpens(stopped) ?? { kind: "mounts", role: "drive" })
	}
}

function canLock(): boolean {
	const status = appLock?.status()

	return status !== undefined && status.enabled && !status.locked
}

function applyTrayMenu(): void {
	const updateLabel = trayUpdateLabel(trayView.update, installingUpdate)

	if (tray !== null && updateLabel !== null && trayView.update !== null && trayOfferLogged !== trayView.update) {
		trayOfferLogged = trayView.update
		info(`updater: tray offers restart to ${trayView.update}`)
	}

	tray?.setContextMenu(
		Menu.buildFromTemplate([
			// First while an update waits; the dot on the icon points here.
			...(updateLabel === null
				? []
				: [
						{
							label: updateLabel,
							click: () => {
								restartToUpdate(mainWindow)
							}
						},
						{ type: "separator" as const }
					]),
			...trayView.lines.map(label => ({ label, enabled: false })),
			...(trayView.drive === null
				? []
				: [
						{
							label: shellText("shellOpenNetworkDrive"),
							click: () => {
								void mountsService.revealDrive()
							}
						}
					]),
			...(trayView.lines.length === 0 ? [] : [{ type: "separator" as const }]),
			...transportItems(mediaTransport, smoothTransitions).map(({ action, ...item }) => ({
				...item,
				enabled: !isLocked(),
				click: () => {
					runTransportAction(action)
				}
			})),
			...(mediaTransport === "none" ? [] : [{ type: "separator" as const }]),
			{ label: shellText("shellOpen"), click: showWindow },
			...(canLock() ? [{ label: shellText("shellLock"), click: lockNow }] : []),
			{ type: "separator" },
			{ label: shellText("shellQuit"), click: () => app.quit() }
		])
	)
}

function createTray(): void {
	tray = new Tray(trayImage(trayView.icon))
	tray.setToolTip(trayTooltip(trayView.lines))
	applyTrayMenu()

	// macOS opens the menu on the same click.
	if (PLATFORM !== "darwin") {
		tray.on("click", showWindow)
	}
}

function linuxAutostartFile(): string {
	return autostartFile(process.env["XDG_CONFIG_HOME"], app.getPath("home"), BUILD.desktopName)
}

// An AppImage runs from a temporary mount; the image itself is what must start.
function linuxProgram(): string {
	return runningAppImage(process.env, process.execPath) ?? process.execPath
}

// Linux: the autostart entry follows an AppImage that was moved or renamed. Never throws: an update's install calls it.
function repairLaunchAtLogin(program: string): void {
	if (!app.isPackaged || PLATFORM !== "linux" || prefs?.get().launchAtLogin !== true) {
		return
	}

	try {
		if (repairAutostart(linuxAutostartFile(), program)) {
			info("launch at login: the autostart entry named a program that is gone, now this one")
		}
	} catch (error) {
		warn(`launch at login: could not repair the autostart entry: ${errorMessage(error)}`)
	}
}

async function applyLaunchAtLogin(enabled: boolean): Promise<void> {
	// Registering the development Electron binary would start it at every login.
	if (!app.isPackaged) {
		warn("launch at login is only applied to a packaged app")

		return
	}

	if (PLATFORM === "linux") {
		await setAutostart(linuxAutostartFile(), BUILD.productName, enabled ? [linuxProgram(), HIDDEN_ARG] : null)

		return
	}

	// macOS reports a login launch through wasOpenedAtLogin; Windows passes the argument.
	app.setLoginItemSettings(PLATFORM === "win32" ? { openAtLogin: enabled, args: [HIDDEN_ARG] } : { openAtLogin: enabled })
}

// One redacted text file: the shell's log and the page's. The destination comes from the save dialog only.
async function exportLogs(webLog: string): Promise<DesktopLogsExport> {
	const stamp = new Date()
		.toISOString()
		.replaceAll(":", "-")
		.replace(/\.\d+Z$/, "Z")
	const options = {
		title: shellText("shellExportLogsTitle"),
		defaultPath: path.join(app.getPath("downloads"), `filen-desktop-logs-${stamp}.txt`),
		filters: [{ name: shellText("shellTextFiles"), extensions: ["txt"] }]
	}
	const choice = await saveDialogOn(mainWindow, options)

	if (choice.canceled || choice.filePath === undefined || choice.filePath.length === 0) {
		return "canceled"
	}

	const header = `Filen ${app.getVersion()} (Electron ${process.versions.electron}, ${PLATFORM} ${process.arch} ${os.release()})\nExported ${new Date().toISOString()}\n`

	await writeFile(choice.filePath, `${header}\n== Shell ==\n${redact(await fileLog.read())}\n== Web ==\n${redact(webLog)}\n`, {
		mode: 0o600
	})
	info("logs exported")

	return "saved"
}

// Whether a sender URL is the app's own top-level document.
function isTrustedUrl(url: string | undefined): boolean {
	return isTrustedSender(url, APP_ORIGIN)
}

function isTrusted(senderFrame: WebFrameMain | null): boolean {
	return isTrustedUrl(senderFrame?.url)
}

// Windows: the File Explorer command this launch carries, handed to a running instance or run here.
const launchCommand = launchExplorerCommand(PLATFORM, process.argv, info)

// Windows: File Explorer's context menu commands on the Filen directory's items.
const explorerCommands: ExplorerCommands | null =
	PLATFORM === "win32"
		? createExplorerCommands({
				root: cloudFilesPaths.root,
				whenStarted: startup.promise,
				checkInactivity: () => {
					lockInactivity.check()
				},
				isLocked,
				showWindow,
				identify: target =>
					cloudFiles === null ? Promise.reject(new CloudFilesError("notRegistered", "local")) : cloudFiles.identify(target),
				sendToPage: sendExplorerCommand,
				openExternal: url => shell.openExternal(url),
				messageBox: async message => {
					const options = { type: "info" as const, message: shellText(message) }

					await messageBoxOn(mainWindow, options)
				},
				log: { info, warn },
				now: Date.now,
				sleep: ms =>
					new Promise(resolve => {
						setTimeout(resolve, ms)
					})
			})
		: null

const instanceLock = acquireInstanceLock({
	request: () => requestInstanceLock(launchCommand, (...args) => app.requestSingleInstanceLock(...args)),
	relaunched: process.env[UPDATER_RELAUNCH_ENV] === "true",
	now: Date.now,
	sleep: ms => {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
	}
})

if (!instanceLock.held) {
	info(
		`another instance holds the single-instance lock${instanceLock.attempts > 1 ? ` (waited ${String(instanceLock.waitedMs)} ms)` : ""}; quitting`
	)
	// Electron tears down next; a batched line would never reach the disk.
	fileLog.flushSync()
	app.quit()
} else {
	if (instanceLock.attempts > 1) {
		info(`single-instance lock taken after ${String(instanceLock.waitedMs)} ms (the previous instance was quitting)`)
	}

	// Past the lock, so a relaunch reads what the previous instance wrote at its exit; a losing instance reads nothing.
	const windowStateLoading = loadWindowState(
		atomicFile(path.join(userDataPath, WINDOW_STATE_FILE)),
		atomicFile(path.join(userDataPath, LEGACY_WINDOW_STATE_FILE)),
		warn
	)

	loadUpdateReminder()

	// The main module runs to its end before Electron creates the default session and emits ready, so nothing holds the
	// profile's storage open yet. Synchronous, so it is done before that.
	profileWipe = wipeProfileBeforeReady({
		readMarker: () => {
			try {
				return readFileSync(signOutMarkerPath, "utf8")
			} catch (error) {
				if (errorCode(error) === "ENOENT") {
					return null
				}

				throw error
			}
		},
		sessionStored: () => existsSync(sessionVaultPath),
		deleteProfile: () => {
			deleteProfileStorage(userDataPath)
		}
	})
	earlyPurge = purgeBeforeReady({
		readMarker: () => {
			try {
				return readFileSync(migrationMarkerPath, "utf8")
			} catch (error) {
				if (errorCode(error) === "ENOENT") {
					return null
				}

				throw error
			}
		},
		deleteStores: () => {
			deleteLegacyStores(userDataPath)
		}
	})
	void signOutFlow.resume().then(signOutResumed.resolve)
	// A quitting app opens no window: the updater's relaunch asks for the lock while this one stops its native host.
	// Its argv may differ from what it was started with; a File Explorer command comes in its additional data.
	app.on("second-instance", (_event, _argv, _workingDirectory, additionalData) => {
		// Read before the decision, which may create the window. Never the additional data: it carries a path.
		const state = `started ${String(started)}, shutting down ${String(shuttingDown)}, window ${windowState(mainWindow)}`

		info(
			`second-instance: ${onSecondInstance({ platform: PLATFORM, quitting, additionalData, explorer: explorerCommands, showWindow })} (${state})`
		)
	})

	if (launchCommand !== null) {
		explorerCommands?.submit(launchCommand)
	}
	// Native transfers hold no page unload guard: main asks itself. Quit never waits for them; will-quit stops the host,
	// which aborts them. A running OS drag defers the quit (and the prompt) until it ends.
	app.on("before-quit", event => {
		// Every quit asked, whatever follows: a quit that ends the app without its later lines still shows it came.
		info(`quit: asked${quitting ? " again" : ""}`)
		// A quit while the update waits installs it on quit (Squirrel on macOS): a SIGTERM meanwhile still ends it cleanly.
		sigterm.rearm()

		if (quitAfterDrag.defer()) {
			event.preventDefault()
			info("quit: waiting for the drag out to end")

			return
		}

		const busy = busyNow()

		if (shouldConfirmQuit({ ...busy, installingUpdate, confirmed: quitting, sessionEnding: sessionEnd.ending() })) {
			if (!confirmUnload(mainWindow, shellText("shellBusyQuit"), busyDetail(busyDetailKeys(busy), shellText))) {
				event.preventDefault()
				info("quit: canceled while busy")

				return
			}

			info("quit: confirmed while busy")
		}

		if (!quitting) {
			info("quit: closing windows")
		}

		quitting = true

		// Staged, no timer: will-quit writes it synchronously. A later pass finds the window gone.
		if (mainWindow !== null && !mainWindow.isDestroyed()) {
			windowStates?.stage(captureWindow(mainWindow))
		}
	})
	// After the windows closed (and the page's unload guard agreed): the native host closes its engine first.
	app.on("will-quit", event => {
		shuttingDown = true
		// The windows closed and the page agreed: drags end (Finder's waiting writes and Explorer's reads fail) before
		// the host stops; their temp goes once it has. The assistant's engine holds nothing to close.
		dragOut.quit()
		assistantService.stop()
		networkNudge.stop()

		if (
			stopBeforeQuit({
				nativeHost: nativeSupervisor,
				cloudFiles,
				info,
				quit: () => {
					app.quit()
				}
			})
		) {
			event.preventDefault()

			return
		}

		dragTemp.removeAllSync()

		// Past every cancel: a waiting update no Restart started, which electron-updater installs once the app quit.
		const waiting = updater?.ready() ?? null

		if (waiting !== null && !installingUpdate && quitInstallLogged !== waiting) {
			quitInstallLogged = waiting
			info(`updater: install on quit of ${waiting}`)
		}

		// Final pass only: unsaved() seals the store, so no queued or later write lands over this one. An async write
		// already past its open (a hide or debounce before the quit) can still rename after it; it holds a capture from
		// moments earlier, so at worst the rect from just before the quit is kept.
		const windowStateData = windowStates?.unsaved() ?? null

		if (windowStateData !== null) {
			try {
				writeAtomicSync(path.join(userDataPath, WINDOW_STATE_FILE), windowStateData)
			} catch (error) {
				warn(`window state not saved: ${errorCode(error)}`)
			}
		}

		// Electron tears down next; a batched line would never reach the disk. The quit handlers after this one
		// (electron-updater's install on quit) log too: every line from here on is written at once.
		info("quit: shutting down")
		fileLog.syncFromNow()
	})
	app.on("browser-window-focus", () => {
		// The page is where chats are muted and contacts blocked: the host reads them again before its next notification.
		nativeSupervisor.notificationsStale()
		nativeSupervisor.ensure("focus")

		// Only once the host runs without the lost proxy: before that, asking anew would put off confirming DIRECT.
		if (hostProxy?.lostProxy() === true && hostEnv === hostProxy.env()) {
			recheckProxy()
		}
	})
	app.on("activate", showWindow)
	// Every web contents, including any created later: no <webview>, no new windows and no navigation off the app
	// origin. A window's own handlers come on top (its window-open handler replaces this default: the app window's lets
	// Presenter View's window through); the legacy-origin window loads its page through loadURL, which no navigation guard
	// sees.
	app.on("web-contents-created", (_event, contents) => {
		contents.on("will-attach-webview", event => {
			event.preventDefault()
		})
		contents.setWindowOpenHandler(() => ({ action: "deny" }))
		contents.on("will-navigate", (event, url) => {
			if (classifyNavigation(url, APP_ORIGIN) !== "inApp") {
				event.preventDefault()
			}
		})
	})
	// The app outlives its window everywhere: macOS in the dock, Windows and Linux in the tray (minimize to tray, idle
	// destroy). Quitting is always explicit.
	app.on("window-all-closed", () => undefined)

	ipcMain.on(CHANNELS.setWindowLayer, (event, payload: unknown) => {
		if (!isTrusted(event.senderFrame) || PLATFORM !== "darwin") {
			return
		}

		const open = booleanSchema(payload)

		if (open instanceof type.errors) {
			return
		}

		const window = BrowserWindow.fromWebContents(event.sender)

		if (window !== null) {
			applyWindowLayerOpen(window, open)
		}
	})

	ipcMain.on(CHANNELS.setTitleBarStyle, (event, payload: unknown) => {
		if (!isTrusted(event.senderFrame) || PLATFORM === "darwin") {
			return
		}

		const style = titleBarStyleSchema(payload)

		if (style instanceof type.errors) {
			return
		}

		const window = BrowserWindow.fromWebContents(event.sender)

		if (window !== null) {
			applyTitleBarStyle(window, style)
		}

		// Windows 11 draws the border in this colour (a no-op on Windows 10, which gets the page's border).
		if (PLATFORM === "win32") {
			window?.setAccentColor(style.border)
		}
	})

	// Every invoke handler answers the app's own top-level document only.
	function handle(channel: string, listener: (...args: unknown[]) => Promise<unknown>): void {
		ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
			if (!isTrusted(event.senderFrame)) {
				throw new Error("untrusted sender")
			}

			return listener(...args)
		})
	}

	handle(CHANNELS.sessionGet, () => revocation.get())
	handle(CHANNELS.sessionSet, async blob => {
		if (!isSessionBlob(blob)) {
			throw new Error("invalid session")
		}

		const userId = sessionUserId(blob)

		if (userId !== null) {
			await signOutFlow.signedIn(userId)
		}

		await sessionVault.set(blob)
		revocation.acknowledge()
		nativeSupervisor.sessionChanged(blob)
		void openInAppService.resume(userId)
		void fileProvider.sessionChanged(blob)
		void migration.sessionConfirmed(blob)
	})
	handle(CHANNELS.sessionClear, async () => {
		const user = await nativeSupervisor.user()

		// Listed before the session goes, so a sign-out cut short from here on still has its page's wipes finished.
		await signOutFlow.begin()
		nativeSupervisor.signingOut(true)

		try {
			await sessionVault.clear()
		} finally {
			// The page marked its own sign-out as pending first, so it finishes the wipes. After the clear, so a revocation
			// meanwhile is acknowledged too.
			revocation.acknowledge()
			await signOut(user?.userId ?? null)
		}
	})
	ipcMain.on(CHANNELS.sessionVerified, event => {
		if (!isTrusted(event.senderFrame)) {
			return
		}

		nativeSupervisor.ensure("session verified")

		// The vault logs its own failures; nothing is confirmed without a readable session.
		void sessionVault
			.get()
			.then(read => migration.sessionConfirmed(read.status === "present" ? read.blob : null))
			.catch(() => undefined)
	})

	handle(CHANNELS.prefsGet, async () => (await prefsLoading).get())
	handle(CHANNELS.prefsSet, async payload => {
		const patch = prefsPatchSchema(payload)

		if (patch instanceof type.errors) {
			throw new Error("invalid prefs")
		}

		const store = await prefsLoading

		if (patch.launchAtLogin !== undefined && patch.launchAtLogin !== store.get().launchAtLogin) {
			await applyLaunchAtLogin(patch.launchAtLogin)
		}

		const previous = store.get().lockAfterSeconds
		const next = await store.set(patch)

		scheduleIdleDestroy()

		if (next.lockAfterSeconds !== previous) {
			lockInactivity.rearm()
		}

		// The host applies only what changed. A preset change moves an Auto files-at-once cap too. `speed` and
		// `filesAtOnce` each arrive whole (both cards), replacing the stored object.
		if (patch.speed !== undefined || patch.filesAtOnce !== undefined) {
			nativeSupervisor.setSpeed(nativeSpeedOf(next))
			applyTransfersFilesAtOnce()
		}

		applyNotifications()

		return next
	})

	ipcMain.on(CHANNELS.showWindow, event => {
		if (isTrusted(event.senderFrame)) {
			showWindow()
		}
	})

	ipcMain.on(CHANNELS.networkOnline, event => {
		if (isTrusted(event.senderFrame)) {
			networkState.set(true)
			nativeSupervisor.reconnectSocket()
			openInAppService.networkBack()
			recheckProxy()
		}
	})

	ipcMain.on(CHANNELS.networkOffline, event => {
		if (isTrusted(event.senderFrame)) {
			networkState.set(false)
		}
	})

	ipcMain.on(CHANNELS.setBadge, (event, payload: unknown) => {
		const count = countSchema(payload)

		if (!isTrusted(event.senderFrame) || count instanceof type.errors) {
			return
		}

		badge.set(count)
	})

	ipcMain.on(CHANNELS.setUnloadHolds, (event, payload: unknown) => {
		const count = countSchema(payload)

		if (!isTrusted(event.senderFrame) || count instanceof type.errors) {
			return
		}

		unloadHolds = count
		scheduleIdleDestroy()
	})

	ipcMain.on(CHANNELS.setForegroundRenderingHolds, (event, payload: unknown) => {
		const count = countSchema(payload)

		if (isTrusted(event.senderFrame) && !(count instanceof type.errors) && mainWindow?.webContents === event.sender) {
			foregroundRendering.setHolds(event.sender, count)
		}
	})

	ipcMain.on(CHANNELS.setAudioPlaying, (event, payload: unknown) => {
		const playing = booleanSchema(payload)

		if (!isTrusted(event.senderFrame) || playing instanceof type.errors) {
			return
		}

		audioPlaying = playing
		scheduleIdleDestroy()
	})

	ipcMain.on(CHANNELS.setMediaTransport, (event, payload: unknown) => {
		const state = mediaTransportSchema(payload)

		if (isTrusted(event.senderFrame) && !(state instanceof type.errors) && mainWindow?.webContents === event.sender) {
			setMediaTransport(state)
		}
	})

	ipcMain.on(CHANNELS.setSmoothTransitions, (event, payload: unknown) => {
		const active = booleanSchema(payload)

		if (isTrusted(event.senderFrame) && !(active instanceof type.errors) && mainWindow?.webContents === event.sender) {
			setSmoothTransitions(active)
		}
	})

	ipcMain.on(CHANNELS.setAssistantHidden, (event, payload: unknown) => {
		const hidden = booleanSchema(payload)

		if (isTrusted(event.senderFrame) && !(hidden instanceof type.errors) && mainWindow?.webContents === event.sender) {
			setAssistantHidden(hidden)
		}
	})

	ipcMain.on(CHANNELS.quit, event => {
		if (isTrusted(event.senderFrame)) {
			app.quit()
		}
	})

	ipcMain.on(CHANNELS.windowZoom, (event, payload: unknown) => {
		const step = zoomStepSchema(payload)

		if (isTrusted(event.senderFrame) && !(step instanceof type.errors)) {
			zoomWindow(event.sender, step)
		}
	})

	ipcMain.on(CHANNELS.windowToggleFullScreen, event => {
		const window = BrowserWindow.fromWebContents(event.sender)

		if (isTrusted(event.senderFrame) && window !== null) {
			window.setFullScreen(!window.isFullScreen())
		}
	})

	ipcMain.on(CHANNELS.windowClose, event => {
		const window = BrowserWindow.fromWebContents(event.sender)

		if (isTrusted(event.senderFrame) && window !== null) {
			window.close()
		}
	})

	ipcMain.on(CHANNELS.setShellStrings, (event, payload: unknown) => {
		if (!isTrusted(event.senderFrame) || !applyShellStrings(payload, shellStringsFile, warn)) {
			return
		}

		applyMenu()
		applyTray()
		applyTrayMenu()
		badge.apply()
		applyNotifications()
	})

	ipcMain.on(CHANNELS.setMenuShortcuts, (event, payload: unknown) => {
		const combos = menuShortcutsSchema(payload)

		if (!isTrusted(event.senderFrame) || combos instanceof type.errors || PLATFORM !== "darwin") {
			return
		}

		const next = Object.fromEntries(Object.entries(combos).filter(([id]) => isMenuAction(id))) as MenuShortcuts

		if (JSON.stringify(next) !== JSON.stringify(menuShortcuts)) {
			menuShortcuts = next
			applyMenu()
		}
	})

	ipcMain.on(CHANNELS.menuReady, event => {
		if (!isTrusted(event.senderFrame) || mainWindow?.webContents !== event.sender) {
			return
		}

		menuReady = true

		const flush = flushMenuActions(pendingMenuActions)

		pendingMenuActions = flush.pending

		for (const action of flush.send) {
			event.sender.send(CHANNELS.menuAction, action)
		}
	})

	ipcMain.on(CHANNELS.installUpdate, event => {
		const window = BrowserWindow.fromWebContents(event.sender)

		if (!isTrusted(event.senderFrame) || window === null) {
			return
		}

		restartToUpdate(window)
	})

	handle(CHANNELS.checkForUpdates, async () => {
		await updater?.checkNow()
	})

	handle(CHANNELS.lockStatus, async () => {
		const lock = await appLockLoading

		await lock.reload()

		return lock.status()
	})
	handle(CHANNELS.lockUnlock, async pin => {
		const valid = desktopPinSchema(pin)

		if (valid instanceof type.errors) {
			throw new Error("invalid pin")
		}

		const lock = await appLockLoading
		const result = await lock.unlock(valid)

		if (result.ok) {
			info("app lock: unlocked")
		}

		lockChanged()

		return result
	})
	handle(CHANNELS.lockSet, async (...args) => {
		const valid = pinChangeSchema(args)

		if (valid instanceof type.errors) {
			throw new Error("invalid pin")
		}

		// A first PIN switches Filen in Finder off.
		const result = await setPin(await appLockLoading, valid[0], valid[1], () => fileProvider.confirmOff("setPin"))

		if (result.ok) {
			// Windows: the teardown waits for the helper's unregister, which may fetch changed files first (up to its
			// timeout), so the lock is answered without it; a state read queues behind it and answers what it left.
			if (PLATFORM === "win32") {
				void fileProvider.pinChanged()
			} else {
				await fileProvider.pinChanged()
			}
		}

		lockChanged()

		return result
	})
	handle(CHANNELS.lockClear, async pin => {
		const valid = desktopPinSchema(pin)

		if (valid instanceof type.errors) {
			throw new Error("invalid pin")
		}

		const result = await (await appLockLoading).clear(valid)

		lockChanged()

		return result
	})
	// A forgotten PIN signs out: the session it guarded goes first, so a failure leaves the app locked.
	handle(CHANNELS.lockReset, async () => {
		const lock = await appLockLoading
		const user = await nativeSupervisor.user()

		// As a sign-out does: the profile is listed before the session leaves the vault.
		await signOutFlow.begin()
		nativeSupervisor.signingOut(true)

		try {
			await sessionVault.clear()
		} catch (error) {
			// The session stays: no sign-out follows to release the host.
			nativeSupervisor.signingOut(false)

			throw error
		}

		await signOut(user?.userId ?? null)
		await lock.reset()
		info("app lock: reset by signing out")
		lockChanged()
	})
	ipcMain.on(CHANNELS.lockNow, event => {
		if (isTrusted(event.senderFrame)) {
			lockNow()
		}
	})

	registerSyncIpc(ipcMain, syncService, isTrustedUrl)
	registerMountsIpc(ipcMain, mountsService, isTrustedUrl)
	registerTransfersIpc(ipcMain, transfersService, isTrustedUrl)
	registerOfflineIpc(ipcMain, offlineService, isTrustedUrl)
	registerOpenInAppIpc(ipcMain, openInAppService, isTrustedUrl, { confirmExecutable: confirmOpenExecutable })
	registerDragOutIpc(ipcMain, dragOut, isTrustedUrl)
	registerAssistantIpc(ipcMain, assistantService, isTrustedUrl)
	registerFileProviderIpc(ipcMain, fileProvider, isTrustedUrl)
	registerSessionRecoveryIpc(ipcMain, discardUnreadableSession, isTrustedUrl)
	// The session exists only after ready, which every page call comes after.
	registerBrowserCacheIpc(
		ipcMain,
		sessionBrowserCache(() => session.defaultSession),
		isTrustedUrl
	)
	registerThirdPartyNoticesIpc(ipcMain, fileThirdPartyNotices(import.meta.dirname), isTrustedUrl)

	handle(CHANNELS.logsExport, async payload => {
		const webLog = webLogSchema(payload)

		if (webLog instanceof type.errors) {
			throw new Error("invalid log")
		}

		return exportLogs(webLog)
	})

	// First and on its own, so neither startup nor a renderer can hold it back.
	app.whenReady()
		.then(() => {
			// A build without updates has no feed: its updater never starts.
			if (app.isPackaged && BUILD.updates) {
				if (
					!canSelfUpdate({
						platform: PLATFORM,
						appImage: runningAppImage(process.env, process.execPath),
						resourcesPath: process.resourcesPath,
						exists: existsSync,
						read: file => readFileSync(file, "utf8")
					})
				) {
					info("updater: not started, this build cannot install updates")

					return
				}

				const testFeed = testUpdateFeed(process.env["FILEN_DESKTOP_TEST_UPDATE_FEED"])

				// What the tray and the page last heard: a change of the waiting update may remind.
				let lastReady: string | null = null

				updater = startUpdater({
					log: { info, warn },
					testFeed,
					load: async () => {
						const engine: UpdaterEngine = (await import("electron-updater")).autoUpdater

						// An update that installs on quit renames the AppImage without a relaunch.
						engine.on("appimage-filename-updated", repairLaunchAtLogin)

						return engine
					},
					native:
						PLATFORM === "darwin"
							? events => {
									squirrel.on("update-downloaded", events.downloaded)
									squirrel.on("error", events.error)

									rearmOnSquirrelAnswers(squirrel, rearmSigtermAfterSquirrel)
								}
							: null,
					now: Date.now,
					onChange: () => {
						pushUpdateState()
						applyTray()

						const ready = updater?.ready() ?? null

						if (ready !== lastReady) {
							lastReady = ready
							// Later than Squirrel's answer: its staging transaction has ended by now.
							sigterm.rearm()
							maybeRemind()
						}
					},
					onReady: version => {
						info(`updater: ${version} is ready to install`)

						if (testFeed !== null && testInstallMode(process.env["FILEN_DESKTOP_TEST_UPDATE_INSTALL"]) === "ready") {
							installUpdateNow()
						}
					},
					onInstallFailed: updateInstallFailed
				})
			}
		})
		.catch((error: unknown) => {
			warn(`updater did not start: ${errorMessage(error)}`)
		})

	app.whenReady()
		.then(async () => {
			prefs = await prefsLoading
			// A helper started before the prefs were read was told the default cap.
			applyTransfersFilesAtOnce()
			await shellStringsLoading
			appLock = await appLockLoading
			applyMenu()
			createTray()
			// Off the startup path.
			setImmediate(() => {
				repairLaunchAtLogin(linuxProgram())
			})

			const { defaultSession } = session

			const askForMicrophone = process.platform === "darwin" ? () => systemPreferences.askForMediaAccess("microphone") : undefined

			defaultSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
				answerPermissionRequest(permission, details, APP_ORIGIN, askForMicrophone, callback)
			})
			defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) =>
				isPermissionAllowed(permission, requestingOrigin, APP_ORIGIN, [details.mediaType])
			)

			// A sleep stops the inactivity timer; the screen lock is a moment to lock too, under Never as well.
			powerMonitor.on("resume", lockInactivity.check)
			// The network comes back after a sleep: the sync engine's socket reconnects now instead of waiting out its
			// backoff, and again after 10 s, so a wake before the network is up is not lost. The page's `online` events
			// reach it through CHANNELS.networkOnline; with no window, main polls instead (networkNudge.ts).
			powerMonitor.on("resume", networkNudge.resumed)
			powerMonitor.on("unlock-screen", lockInactivity.check)
			powerMonitor.on("lock-screen", lockNow)
			sessionEnd.watchPowerMonitor(powerMonitor)

			const swBypassLog = createSwBypassLog(warn)
			const offlineRoute: OfflineRouteDeps = {
				localPath: uuid => offlineService.localPath(uuid),
				missing: uuid => {
					offlineService.missing(uuid)
				},
				...nodeOfflineFs()
			}

			// Without its headers the web app cannot run (no cross-origin isolation, no CSP), so a missing file is fatal.
			if (webDevServer === undefined) {
				registerAppProtocol(
					SCHEME,
					webDist,
					parseHeaders(readFileSync(path.join(webDist, "_headers"), "utf8")),
					offlineRoute,
					swBypassLog
				)
			} else {
				registerDevProxy(SCHEME, webDevServer, offlineRoute, swBypassLog)
			}

			// The profile's files went before ready; Chromium's own removal catches what that list does not name.
			if (profileWipe.result === "deleted") {
				await Promise.all([
					defaultSession.clearData(),
					defaultSession.clearStorageData(),
					defaultSession.clearCodeCaches({})
				]).catch((error: unknown) => {
					warn(`sign-out: browser data not cleared: ${errorCode(error)}`)
				})
			}

			hostProxy = resolveHostProxy({
				env: process.env,
				resolve: url => defaultSession.resolveProxy(url),
				log: { info, warn },
				waitMs: PROXY_RESOLVE_WAIT_MS
			})

			// Before the first window, so the page boots with the imported session, PIN and prefs.
			if ((await migration.start()).pinImported) {
				lockNow()
			}

			// The migration may have stored a lock-after choice, past the prefs handler.
			lockInactivity.rearm()

			// What an unclean exit left of downloads in flight. The host waits for it (`cleared`), the window does not: a
			// large tree or a slow share takes long.
			void transfersJournal.sweep().finally(stagingSwept.resolve)
			// What an earlier run's drags left (older than an hour, so another instance's live ones stay).
			void dragTemp.sweep(3_600_000)

			// Never rejects: a failed read opens the window at the default placement.
			windowStates = await windowStateLoading

			started = true
			startup.resolve()
			// Edits saved while the app was closed go up now; copies of earlier runs are watched again or swept.
			void nativeSupervisor.user().then(user => openInAppService.resume(user?.userId ?? null))
			// Before the first start, so a host started for notifications alone raises them from the beginning.
			applyNotifications()
			nativeSupervisor.ensure("launch")
			// Windows: the roots an earlier run left go before the launch registers anything.
			if (PLATFORM === "win32") {
				void sweepCloudFiles()
					.catch((error: unknown) => {
						warn(`cloud-files: sweep failed: ${errorCode(error)}`)
					})
					.then(() => fileProvider.launch())
			} else {
				void fileProvider.launch()
			}

			const openedAtLogin = PLATFORM === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin

			// Logged either way: what a launch decided is read from main.log, not guessed from the window's absence.
			if (
				showRequested ||
				!(startsHidden(process.argv, prefs.get().startMinimized, openedAtLogin) || explorerStartsHidden(launchCommand))
			) {
				info("window: shown at start")
				showWindow()
			} else {
				info("window: started hidden")
			}
		})
		.catch((error: unknown) => {
			sigterm.aroundSync(() => {
				dialog.showErrorBox("Filen", `${shellText("shellStartFailed")}\n\n${errorMessage(error)}`)
			})
			app.exit(1)
		})
}
