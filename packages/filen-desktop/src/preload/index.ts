import { contextBridge, ipcRenderer, webUtils } from "electron"
import type {
	DesktopAssistantEvent,
	DesktopBridge,
	DesktopDragState,
	DesktopExplorerCommand,
	DesktopLockAttempt,
	DesktopLockStatus,
	DesktopLogsExport,
	DesktopMenuAction,
	DesktopMountsOverview,
	DesktopMountsStats,
	DesktopNotificationTarget,
	DesktopOfflineEvent,
	DesktopOpenEvent,
	DesktopPlatform,
	DesktopSyncActivity,
	DesktopSyncOverview,
	DesktopThirdPartyNotices,
	DesktopTransferEvent,
	DesktopTransferResult,
	DesktopTransfers,
	DesktopUploadStart,
	WindowState
} from "@filen/shared/desktop"
import {
	type AssistantCall,
	assistantChannel,
	CHANNELS,
	type DragCall,
	dragChannel,
	FILE_PROVIDER_ARG,
	type FileProviderCall,
	fileProviderChannel,
	type MountsCall,
	mountsChannel,
	type MountsSubscription,
	type OfflineCall,
	offlineChannel,
	type OpenInAppCall,
	openInAppChannel,
	type SessionRead,
	type SyncCall,
	syncChannel,
	type TransfersCall,
	transfersChannel,
	VERSION_ARG_PREFIX
} from "../shared/channels.ts"
import { createDragStates } from "./dragStates.ts"
import { createExplorerCommandRelay } from "./explorerCommands.ts"
import { createListenerSet } from "./listenerSet.ts"
import { createOpenInAppListeners } from "./openInApp.ts"
import { skippedFileIndexes } from "./skippedIndexes.ts"
import { directoryRootOf, uploadInCalls, uploadPaths } from "./uploadPaths.ts"

// The sandboxed preload's process object carries the platform and argv but no Node typings.
declare const process: { readonly platform: DesktopPlatform; readonly argv: readonly string[] }

const version = process.argv.find(arg => arg.startsWith(VERSION_ARG_PREFIX))?.slice(VERSION_ARG_PREFIX.length) ?? ""

// Main sends the state once the page loads, possibly before the page subscribes, so the latest one is kept.
let windowState: WindowState | null = null
const windowStateListeners = new Set<(state: WindowState) => void>()

ipcRenderer.on(CHANNELS.windowState, (_event, state: WindowState) => {
	windowState = state

	for (const listener of windowStateListeners) {
		listener(state)
	}
})

const menuActionListeners = new Set<(action: DesktopMenuAction) => void>()

ipcRenderer.on(CHANNELS.menuAction, (_event, action: DesktopMenuAction) => {
	for (const listener of menuActionListeners) {
		listener(action)
	}
})

// A clicked notification can arrive before the page listens (it may have just been created for it); the last one is
// delivered on subscribing.
let pendingNotification: DesktopNotificationTarget | null = null
const notificationListeners = new Set<(target: DesktopNotificationTarget) => void>()

ipcRenderer.on(CHANNELS.notificationOpen, (_event, target: DesktopNotificationTarget) => {
	if (notificationListeners.size === 0) {
		pendingNotification = target

		return
	}

	for (const listener of notificationListeners) {
		listener(target)
	}
})

// Main sends a ready update when the page loads, possibly before the page subscribes, so it is kept like the state.
let updateReady: string | null = null
const updateReadyListeners = new Set<(version: string) => void>()

ipcRenderer.on(CHANNELS.updateReady, (_event, version: string) => {
	updateReady = version

	for (const listener of updateReadyListeners) {
		listener(version)
	}
})

const lockListeners = new Set<(status: DesktopLockStatus) => void>()

ipcRenderer.on(CHANNELS.lockChanged, (_event, status: DesktopLockStatus) => {
	for (const listener of lockListeners) {
		listener(status)
	}
})

// A revocation can arrive before the page subscribes, so it is kept.
let revoked = false
const revokedListeners = new Set<() => void>()

ipcRenderer.on(CHANNELS.sessionRevoked, () => {
	revoked = true

	for (const listener of revokedListeners) {
		listener()
	}
})

// Main streams the overview and activity only while the page listens to either; the latest overview is kept for
// late subscribers and dropped with the stream, since it goes stale without it.
let syncOverview: DesktopSyncOverview | null = null
let syncSubscribed = false
const syncOverviewListeners = new Set<(overview: DesktopSyncOverview) => void>()
const syncActivityListeners = new Set<(entries: DesktopSyncActivity[]) => void>()

function syncSubscription(): void {
	const subscribed = syncOverviewListeners.size + syncActivityListeners.size > 0

	if (subscribed !== syncSubscribed) {
		syncSubscribed = subscribed

		if (!subscribed) {
			syncOverview = null
		}

		ipcRenderer.send(CHANNELS.syncSubscribe, subscribed)
	}
}

ipcRenderer.on(CHANNELS.syncOverview, (_event, overview: DesktopSyncOverview) => {
	syncOverview = overview

	for (const listener of syncOverviewListeners) {
		listener(overview)
	}
})

ipcRenderer.on(CHANNELS.syncActivity, (_event, entries: DesktopSyncActivity[]) => {
	for (const listener of syncActivityListeners) {
		listener(entries)
	}
})

// A clicked notification can arrive before the page listens; it is delivered on subscribing.
let pendingOpenPairs: string[] = []
const openPairListeners = new Set<(pairId: string) => void>()

ipcRenderer.on(CHANNELS.syncOpenPair, (_event, pairId: string) => {
	if (openPairListeners.size === 0) {
		pendingOpenPairs = [...pendingOpenPairs.filter(pending => pending !== pairId), pairId]

		return
	}

	for (const listener of openPairListeners) {
		listener(pairId)
	}
})

// Windows only: File Explorer's commands, held until the page listens.
const explorerCommands = process.platform === "win32" ? createExplorerCommandRelay() : null

if (explorerCommands !== null) {
	ipcRenderer.on(CHANNELS.explorerCommand, (_event, command: DesktopExplorerCommand) => {
		explorerCommands.push(command)
	})
}

// Main answers each call with the type the bridge declares for it.
function syncInvoke(call: SyncCall, ...args: unknown[]): Promise<never> {
	return ipcRenderer.invoke(syncChannel(call), ...args) as Promise<never>
}

// Main pushes the mounts overview while the page listens to it, and the stats while it listens to those; the latest
// overview is kept for late subscribers and dropped with the stream.
let mountsOverview: DesktopMountsOverview | null = null
let mountsSubscribed: MountsSubscription = { overview: false, stats: false }
const mountsOverviewListeners = new Set<(overview: DesktopMountsOverview) => void>()
const mountsStatsListeners = new Set<(stats: DesktopMountsStats) => void>()

function mountsSubscription(): void {
	const next = { overview: mountsOverviewListeners.size > 0, stats: mountsStatsListeners.size > 0 }

	if (next.overview !== mountsSubscribed.overview || next.stats !== mountsSubscribed.stats) {
		mountsSubscribed = next

		if (!next.overview) {
			mountsOverview = null
		}

		ipcRenderer.send(CHANNELS.mountsSubscribe, next)
	}
}

ipcRenderer.on(CHANNELS.mountsOverview, (_event, overview: DesktopMountsOverview) => {
	mountsOverview = overview

	for (const listener of mountsOverviewListeners) {
		listener(overview)
	}
})

ipcRenderer.on(CHANNELS.mountsStats, (_event, stats: DesktopMountsStats) => {
	for (const listener of mountsStatsListeners) {
		listener(stats)
	}
})

function mountsInvoke(call: MountsCall, ...args: unknown[]): Promise<never> {
	return ipcRenderer.invoke(mountsChannel(call), ...args) as Promise<never>
}

function fileProviderInvoke(call: FileProviderCall): Promise<never> {
	return ipcRenderer.invoke(fileProviderChannel(call)) as Promise<never>
}

// Main streams transfer events only while the page listens; it answers each subscribe with a snapshot, so a listener
// that joins later gets one too (the others see it again, a snapshot replaces what they hold).
const transfersListeners = new Set<(event: DesktopTransferEvent) => void>()

ipcRenderer.on(CHANNELS.transfersEvents, (_event, events: DesktopTransferEvent[]) => {
	for (const event of events) {
		for (const listener of transfersListeners) {
			listener(event)
		}
	}
})

function transfersInvoke(call: TransfersCall, ...args: unknown[]): Promise<never> {
	return ipcRenderer.invoke(transfersChannel(call), ...args) as Promise<never>
}

// Main streams offline events while the page listens and answers each subscribe with a snapshot of the signed-in
// user's store; a listener that joins later asks again, so it gets one too, and sees no change before it.
const offlineListeners = createListenerSet<DesktopOfflineEvent>(
	on => {
		ipcRenderer.send(CHANNELS.offlineSubscribe, on)
	},
	{
		request: () => {
			ipcRenderer.send(CHANNELS.offlineSubscribe, true)
		},
		is: event => event.t === "snapshot"
	}
)

ipcRenderer.on(CHANNELS.offlineEvents, (_event, event: DesktopOfflineEvent) => {
	offlineListeners.emit(event)
})

function offlineInvoke(call: OfflineCall, ...args: unknown[]): Promise<never> {
	return ipcRenderer.invoke(offlineChannel(call), ...args) as Promise<never>
}

const openInAppListeners = createOpenInAppListeners(on => {
	ipcRenderer.send(CHANNELS.openInAppSubscribe, on)
})

ipcRenderer.on(CHANNELS.openInAppEvents, (_event, event: DesktopOpenEvent) => {
	openInAppListeners.emit(event)
})

function openInAppInvoke(call: OpenInAppCall, ...args: unknown[]): Promise<never> {
	return ipcRenderer.invoke(openInAppChannel(call), ...args) as Promise<never>
}

// Main sends drag states while the page listens, each to the page that prepared the id; it replays the live ones on
// subscribe, and a listener that joins later gets them from here.
const dragStates = createDragStates()
const dragListeners = new Set<(state: DesktopDragState) => void>()

ipcRenderer.on(CHANNELS.dragState, (_event, state: DesktopDragState) => {
	dragStates.push(state)

	for (const listener of dragListeners) {
		listener(state)
	}
})

function dragInvoke(call: DragCall, ...args: unknown[]): Promise<never> {
	return ipcRenderer.invoke(dragChannel(call), ...args) as Promise<never>
}

function assistantInvoke(call: AssistantCall, ...args: unknown[]): Promise<never> {
	return ipcRenderer.invoke(assistantChannel(call), ...args) as Promise<never>
}

// Main sends the engine's events to the page whose engine it is, whether or not it listens yet.
const assistantListeners = new Set<(event: DesktopAssistantEvent) => void>()

ipcRenderer.on(CHANNELS.assistantEvent, (_event, event: DesktopAssistantEvent) => {
	for (const listener of assistantListeners) {
		listener(event)
	}
})

// A view into a larger buffer would send the whole buffer: only the PNG's own bytes cross.
function ownBytes(bytes: Uint8Array): Uint8Array {
	return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice()
}

function pathOf(file: File): string {
	return webUtils.getPathForFile(file)
}

// Files reach main as their paths. Main answers `skipped` as indexes into the paths, mapped back to the Files here;
// `asDirectory` sends one path, the picked directory, which stands for every File.
const upload: DesktopTransfers["upload"] = async (files, parent, options) => {
	const root = options?.asDirectory === true ? directoryRootOf(files, pathOf) : undefined

	if (root === null) {
		return { ok: false, error: { code: "invalidItem" } }
	}

	const { paths, indexes, skipped } = root === undefined ? uploadPaths(files, pathOf) : { paths: [root], indexes: [], skipped: [] }

	if (paths.length === 0) {
		return { ok: true, value: { status: "started", ids: [], skipped } }
	}

	const result = await uploadInCalls(
		paths,
		chunk => ipcRenderer.invoke(transfersChannel("upload"), chunk, parent) as Promise<DesktopTransferResult<DesktopUploadStart>>,
		ids => {
			transfersInvoke("cancel", ids).catch(() => undefined)
		}
	)

	if (!result.ok || result.value.status !== "started") {
		return result
	}

	return {
		ok: true,
		value: {
			...result.value,
			skipped: skippedFileIndexes(files.length, indexes, skipped, result.value.skipped, options?.asDirectory === true)
		}
	}
}

const bridge: DesktopBridge = {
	platform: process.platform,
	assistant: {
		available: () => assistantInvoke("available"),
		inspect: model => assistantInvoke("inspect", model),
		otherModels: id => assistantInvoke("otherModels", id),
		deleteModels: keep => assistantInvoke("deleteModels", keep),
		download: (model, baseUrl) => assistantInvoke("download", model, baseUrl),
		cancelDownload: () => {
			assistantInvoke("cancelDownload").catch(() => undefined)
		},
		importChunk: (model, file, offset, bytes, last) => assistantInvoke("importChunk", model, file, offset, ownBytes(bytes), last),
		load: (model, options) => assistantInvoke("load", model, options),
		generate: (id, request, updates) => assistantInvoke("generate", id, request, updates),
		cancel: id => {
			assistantInvoke("cancel", id).catch(() => undefined)
		},
		unload: () => assistantInvoke("unload"),
		release: () => {
			assistantInvoke("release").catch(() => undefined)
		},
		onEvent: callback => {
			assistantListeners.add(callback)

			return () => {
				assistantListeners.delete(callback)
			}
		}
	},
	session: {
		get: () => ipcRenderer.invoke(CHANNELS.sessionGet) as Promise<SessionRead>,
		set: async blob => {
			await ipcRenderer.invoke(CHANNELS.sessionSet, blob)
		},
		clear: async () => {
			await ipcRenderer.invoke(CHANNELS.sessionClear)
		},
		discardUnreadable: () => ipcRenderer.invoke(CHANNELS.sessionDiscardUnreadable) as Promise<SessionRead>,
		markVerified: () => {
			ipcRenderer.send(CHANNELS.sessionVerified)
		},
		onRevoked: callback => {
			revokedListeners.add(callback)

			if (revoked) {
				callback()
			}

			return () => {
				revokedListeners.delete(callback)
			}
		}
	},
	prefs: {
		get: () => ipcRenderer.invoke(CHANNELS.prefsGet),
		set: patch => ipcRenderer.invoke(CHANNELS.prefsSet, patch)
	},
	app: {
		version,
		setBadge: count => {
			ipcRenderer.send(CHANNELS.setBadge, count)
		},
		setUnloadHolds: count => {
			ipcRenderer.send(CHANNELS.setUnloadHolds, count)
		},
		setForegroundRenderingHolds: count => {
			ipcRenderer.send(CHANNELS.setForegroundRenderingHolds, count)
		},
		setAudioPlaying: playing => {
			ipcRenderer.send(CHANNELS.setAudioPlaying, playing)
		},
		setMediaTransport: state => {
			ipcRenderer.send(CHANNELS.setMediaTransport, state)
		},
		setSmoothTransitions: active => {
			ipcRenderer.send(CHANNELS.setSmoothTransitions, active)
		},
		setAssistantHidden: hidden => {
			ipcRenderer.send(CHANNELS.setAssistantHidden, hidden)
		},
		setMenuShortcuts: combos => {
			ipcRenderer.send(CHANNELS.setMenuShortcuts, combos)
		},
		setShellStrings: payload => {
			ipcRenderer.send(CHANNELS.setShellStrings, payload)
		},
		onMenuAction: callback => {
			menuActionListeners.add(callback)

			if (menuActionListeners.size === 1) {
				ipcRenderer.send(CHANNELS.menuReady)
			}

			return () => {
				menuActionListeners.delete(callback)
			}
		},
		onUpdateReady: callback => {
			updateReadyListeners.add(callback)

			if (updateReady !== null) {
				callback(updateReady)
			}

			return () => {
				updateReadyListeners.delete(callback)
			}
		},
		onOpenNotification: callback => {
			notificationListeners.add(callback)

			const pending = pendingNotification

			pendingNotification = null

			if (pending !== null) {
				callback(pending)
			}

			return () => {
				notificationListeners.delete(callback)
			}
		},
		installUpdate: () => {
			ipcRenderer.send(CHANNELS.installUpdate)
		},
		quit: () => {
			ipcRenderer.send(CHANNELS.quit)
		},
		browserCacheSize: () => ipcRenderer.invoke(CHANNELS.browserCacheSize) as Promise<number>,
		clearBrowserCache: () => ipcRenderer.invoke(CHANNELS.clearBrowserCache) as Promise<void>,
		// Main sends the file's text; only the notices cross to the page, not what they were generated from.
		thirdPartyNotices: async () => {
			const { texts, notices } = JSON.parse(
				(await ipcRenderer.invoke(CHANNELS.thirdPartyNotices)) as string
			) as DesktopThirdPartyNotices

			return { texts, notices }
		}
	},
	lock: {
		status: () => ipcRenderer.invoke(CHANNELS.lockStatus) as Promise<DesktopLockStatus>,
		onChanged: callback => {
			lockListeners.add(callback)

			return () => {
				lockListeners.delete(callback)
			}
		},
		unlock: pin => ipcRenderer.invoke(CHANNELS.lockUnlock, pin) as Promise<DesktopLockAttempt>,
		set: (pin, currentPin) => ipcRenderer.invoke(CHANNELS.lockSet, pin, currentPin) as Promise<DesktopLockAttempt>,
		clear: currentPin => ipcRenderer.invoke(CHANNELS.lockClear, currentPin) as Promise<DesktopLockAttempt>,
		lock: () => {
			ipcRenderer.send(CHANNELS.lockNow)
		},
		reset: async () => {
			await ipcRenderer.invoke(CHANNELS.lockReset)
		}
	},
	logs: {
		export: webLog => ipcRenderer.invoke(CHANNELS.logsExport, webLog) as Promise<DesktopLogsExport>
	},
	sync: {
		overview: () => syncInvoke("overview"),
		onOverview: callback => {
			syncOverviewListeners.add(callback)

			if (syncOverview !== null) {
				callback(syncOverview)
			}

			syncSubscription()

			return () => {
				syncOverviewListeners.delete(callback)
				syncSubscription()
			}
		},
		activity: (pairId, limit) => syncInvoke("activity", pairId, limit),
		onActivity: callback => {
			syncActivityListeners.add(callback)
			syncSubscription()

			return () => {
				syncActivityListeners.delete(callback)
				syncSubscription()
			}
		},
		chooseLocalDirectory: () => syncInvoke("chooseLocalDirectory"),
		addPair: pair => syncInvoke("addPair", pair),
		startPair: pairId => syncInvoke("startPair", pairId),
		removePair: pairId => syncInvoke("removePair", pairId),
		replaceRemoteRoot: (pairId, remoteRoot) => syncInvoke("replaceRemoteRoot", pairId, remoteRoot),
		pausePair: pairId => syncInvoke("pausePair", pairId),
		resumePair: pairId => syncInvoke("resumePair", pairId),
		setMode: (pairId, mode, backlog) => syncInvoke("setMode", pairId, mode, backlog),
		renamePair: (pairId, name) => syncInvoke("renamePair", pairId, name),
		syncNow: pairId => syncInvoke("syncNow", pairId),
		plan: pairId => syncInvoke("plan", pairId),
		planPage: (planId, list, offset, limit) => syncInvoke("planPage", planId, list, offset, limit),
		releasePlan: planId => syncInvoke("releasePlan", planId),
		conflicts: (pairId, offset, limit) => syncInvoke("conflicts", pairId, offset, limit),
		resolveConflict: (pairId, relPath, resolution) => syncInvoke("resolveConflict", pairId, relPath, resolution),
		resolveConflicts: (pairId, resolution, count) => syncInvoke("resolveConflicts", pairId, resolution, count),
		heldDeletions: pairId => syncInvoke("heldDeletions", pairId),
		approveDeletions: (pairId, passToken) => syncInvoke("approveDeletions", pairId, passToken),
		restoreDeletions: (pairId, passToken) => syncInvoke("restoreDeletions", pairId, passToken),
		retryPath: (pairId, relPath) => syncInvoke("retryPath", pairId, relPath),
		retryAll: pairId => syncInvoke("retryAll", pairId),
		unsyncablePaths: (pairId, offset, limit) => syncInvoke("unsyncablePaths", pairId, offset, limit),
		skippedSymlinks: (pairId, offset, limit) => syncInvoke("skippedSymlinks", pairId, offset, limit),
		ignoredPaths: (pairId, offset, limit) => syncInvoke("ignoredPaths", pairId, offset, limit),
		userIgnore: () => syncInvoke("userIgnore"),
		setUserIgnore: text => syncInvoke("setUserIgnore", text),
		reveal: (pairId, target) => syncInvoke("reveal", pairId, target),
		dismissNotice: (pairId, notice) => syncInvoke("dismissNotice", pairId, notice),
		holdAction: (pairId, action) => syncInvoke("holdAction", pairId, action),
		dismissInfo: (pairId, notice) => syncInvoke("dismissInfo", pairId, notice),
		dismissImportNote: () => syncInvoke("dismissImportNote"),
		retryHost: () => {
			syncInvoke("retryHost").catch(() => undefined)
		},
		onOpenPair: callback => {
			openPairListeners.add(callback)

			const pending = pendingOpenPairs

			pendingOpenPairs = []

			for (const pairId of pending) {
				callback(pairId)
			}

			return () => {
				openPairListeners.delete(callback)
			}
		}
	},
	mounts: {
		overview: () => mountsInvoke("overview"),
		onOverview: callback => {
			mountsOverviewListeners.add(callback)

			if (mountsOverview !== null) {
				callback(mountsOverview)
			}

			mountsSubscription()

			return () => {
				mountsOverviewListeners.delete(callback)
				mountsSubscription()
			}
		},
		stats: () => mountsInvoke("stats"),
		onStats: callback => {
			mountsStatsListeners.add(callback)
			mountsSubscription()

			return () => {
				mountsStatsListeners.delete(callback)
				mountsSubscription()
			}
		},
		chooseMountPoint: () => mountsInvoke("chooseMountPoint"),
		driveLetters: () => mountsInvoke("driveLetters"),
		setDrive: patch => mountsInvoke("setDrive", patch),
		listenAddresses: () => mountsInvoke("listenAddresses"),
		setServe: (protocol, patch) => mountsInvoke("setServe", protocol, patch),
		credentials: protocol => mountsInvoke("credentials", protocol),
		copyCredential: (protocol, part) => mountsInvoke("copyCredential", protocol, part),
		setCredentials: (protocol, credentials) => mountsInvoke("setCredentials", protocol, credentials),
		regenerateCredentials: protocol => mountsInvoke("regenerateCredentials", protocol),
		setTuning: tuning => mountsInvoke("setTuning", tuning),
		clearCache: () => mountsInvoke("clearCache"),
		installFuse: () => mountsInvoke("installFuse"),
		revealDrive: () => mountsInvoke("revealDrive"),
		confirmSignOut: () => mountsInvoke("confirmSignOut"),
		dismissNotice: notice => mountsInvoke("dismissNotice", notice),
		retryHost: () => {
			mountsInvoke("retryHost").catch(() => undefined)
		}
	},
	fileProvider: {
		supported: process.argv.includes(FILE_PROVIDER_ARG),
		state: () => fileProviderInvoke("state"),
		enable: () => fileProviderInvoke("enable"),
		disable: () => fileProviderInvoke("disable"),
		reveal: () => fileProviderInvoke("reveal"),
		openSettings: () => fileProviderInvoke("openSettings"),
		...(explorerCommands !== null ? { onExplorerCommand: explorerCommands.subscribe } : {}),
		...(process.platform === "win32" ? { abandon: () => fileProviderInvoke("abandon") } : {})
	},
	transfers: {
		download: (items, options) =>
			options === undefined ? transfersInvoke("download", items) : transfersInvoke("download", items, options),
		upload,
		pickUpload: (kind, parent) => transfersInvoke("pickUpload", kind, parent),
		retry: ids => transfersInvoke("retry", ids),
		// Fire and forget: the page learns the outcome from the events.
		cancel: ids => {
			transfersInvoke("cancel", ids).catch(() => undefined)
		},
		setPaused: (ids, paused) => {
			transfersInvoke("setPaused", ids, paused).catch(() => undefined)
		},
		onEvents: callback => {
			transfersListeners.add(callback)
			ipcRenderer.send(CHANNELS.transfersSubscribe, true)

			return () => {
				if (transfersListeners.delete(callback) && transfersListeners.size === 0) {
					ipcRenderer.send(CHANNELS.transfersSubscribe, false)
				}
			}
		},
		reveal: id => transfersInvoke("reveal", id),
		open: id => transfersInvoke("open", id),
		chooseDownloadDirectory: () => transfersInvoke("chooseDownloadDirectory")
	},
	offline: {
		mark: items => offlineInvoke("mark", items),
		unmark: uuids => offlineInvoke("unmark", uuids),
		items: () => offlineInvoke("items"),
		listDirectory: uuid => offlineInvoke("listDirectory", uuid),
		search: (query, limit, within) => offlineInvoke("search", query, limit, within),
		syncNow: () => offlineInvoke("syncNow"),
		retry: uuids => offlineInvoke("retry", uuids),
		removeAll: () => offlineInvoke("removeAll"),
		onEvents: callback => offlineListeners.add(callback)
	},
	openInApp: {
		// Only the item's own fields: main refuses any other.
		open: item =>
			openInAppInvoke("open", {
				uuid: item.uuid,
				stableUuid: item.stableUuid,
				name: item.name,
				size: item.size,
				file: item.file === null ? null : { variant: item.file.variant, value: item.file.value },
				writable: item.writable
			}),
		attention: () => openInAppInvoke("attention"),
		uploadTo: (id, parent) => openInAppInvoke("uploadTo", id, parent),
		retry: id => openInAppInvoke("retry", id),
		show: id => openInAppInvoke("show", id),
		discard: id => openInAppInvoke("discard", id),
		onEvents: callback => openInAppListeners.add(callback)
	},
	drag: {
		prepare: request => dragInvoke("prepare", { items: request.items }),
		begin: request =>
			dragInvoke("begin", {
				id: request.id,
				image: {
					png: ownBytes(request.image.png),
					width: request.image.width,
					height: request.image.height,
					scale: request.image.scale
				}
			}),
		// Fire and forget: an unbegun id's end arrives as its state.
		release: id => {
			dragInvoke("release", id).catch(() => undefined)
		},
		onState: callback => {
			dragListeners.add(callback)

			if (dragListeners.size === 1) {
				ipcRenderer.send(CHANNELS.dragSubscribe, true)
			} else {
				for (const state of dragStates.latest()) {
					callback(state)
				}
			}

			return () => {
				// Unsubscribed, main sends nothing more: what is held would go stale.
				if (dragListeners.delete(callback) && dragListeners.size === 0) {
					dragStates.clear()
					ipcRenderer.send(CHANNELS.dragSubscribe, false)
				}
			}
		}
	},
	window: {
		zoom: step => {
			ipcRenderer.send(CHANNELS.windowZoom, step)
		},
		toggleFullScreen: () => {
			ipcRenderer.send(CHANNELS.windowToggleFullScreen)
		},
		close: () => {
			ipcRenderer.send(CHANNELS.windowClose)
		}
	},
	setTitleBarColors: colors => {
		ipcRenderer.send(CHANNELS.setTitleBarColors, colors)
	},
	onWindowState: callback => {
		windowStateListeners.add(callback)

		if (windowState !== null) {
			callback(windowState)
		}

		return () => {
			windowStateListeners.delete(callback)
		}
	},
	showWindow: () => {
		ipcRenderer.send(CHANNELS.showWindow)
	},
	networkOnline: () => {
		ipcRenderer.send(CHANNELS.networkOnline)
	}
}

contextBridge.exposeInMainWorld("desktop", bridge)
