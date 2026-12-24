import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const {
	callLog,
	mockFromStringified,
	mockLogin,
	mockRegister,
	mockStartPasswordReset,
	mockResendRegistrationConfirmation,
	mockFromConfig,
	mockHealth,
	mockSetProbe,
	mockSetSocketReconnect,
	mockClassifyProbeError
} = vi.hoisted(() => {
	process.env["EXPO_PUBLIC_SECURE_STORE_UNSECURE_FALLBACK_ENCRYPTION_KEY"] = "test-fallback-key-1234567890abcdef"

	const mockFromStringified = vi.fn()
	const mockLogin = vi.fn()
	const mockRegister = vi.fn()
	const mockStartPasswordReset = vi.fn()
	const mockResendRegistrationConfirmation = vi.fn()
	const mockHealth = vi.fn()
	const mockSetProbe = vi.fn()
	const mockSetSocketReconnect = vi.fn()
	const mockClassifyProbeError = vi.fn()
	const mockFromConfig = vi.fn(() => ({
		fromStringified: mockFromStringified,
		login: mockLogin,
		register: mockRegister,
		startPasswordReset: mockStartPasswordReset,
		resendRegistrationConfirmation: mockResendRegistrationConfirmation,
		health: mockHealth
	}))

	return {
		callLog: [] as string[],
		mockFromStringified,
		mockLogin,
		mockRegister,
		mockStartPasswordReset,
		mockResendRegistrationConfirmation,
		mockFromConfig,
		mockHealth,
		mockSetProbe,
		mockSetSocketReconnect,
		mockClassifyProbeError
	}
})

vi.mock("@filen/sdk-rs", () => ({
	UnauthJsClient: {
		fromConfig: mockFromConfig
	},
	FilenSdkError: class FilenSdkError extends Error {},
	ErrorKind: { Unauthenticated: 7, Io: 1 },
	LogLevel: { Info: "Info", Debug: "Debug", Warn: "Warn", Error: "Error", Trace: "Trace" }
}))

vi.mock("@/lib/reachability", () => ({
	default: {
		setProbe: mockSetProbe,
		setSocketReconnect: mockSetSocketReconnect
	}
}))

vi.mock("@/lib/sdkErrors", () => ({
	classifyReachabilityProbeError: mockClassifyProbeError,
	unwrapSdkError: (e: unknown) => {
		const kind = (e as { sdkKind?: number } | null)?.sdkKind

		return kind === undefined ? null : { kind: () => kind }
	}
}))

vi.mock("@/lib/secureStore", () => ({
	default: {
		clear: vi.fn(async () => {
			callLog.push("secureStore.clear")
		}),
		remove: vi.fn(async (key: string) => {
			callLog.push(`secureStore.remove:${key}`)
		}),
		get: vi.fn(async () => null),
		set: vi.fn(async () => undefined)
	},
	useSecureStore: vi.fn()
}))

vi.mock("@/features/transfers/transfers", () => ({
	default: {
		endSession: vi.fn(() => {
			callLog.push("transfers.endSession")
		}),
		cancelAll: vi.fn(() => {
			callLog.push("transfers.cancelAll")
		}),
		awaitCopiesSettled: vi.fn(async (timeoutMs: number) => {
			callLog.push(`transfers.awaitCopiesSettled:${timeoutMs}`)
		})
	}
}))

vi.mock("@/features/cameraUpload/cameraUpload", () => ({
	default: {
		cancel: vi.fn(() => {
			callLog.push("cameraUpload.cancel")
		})
	}
}))

vi.mock("@/features/cameraUpload/cameraUploadState", () => ({
	default: {
		clearForLogout: vi.fn(() => {
			callLog.push("cameraUploadState.clearForLogout")
		})
	}
}))

vi.mock("@/features/chats/components/sync", () => ({
	sync: {
		cancel: vi.fn(() => {
			callLog.push("chatsSync.cancel")
		}),
		clearForLogout: vi.fn(() => {
			callLog.push("chatsSync.clearForLogout")
		})
	},
	SyncHost: vi.fn()
}))

// auth clears and closes the query persister before the kv wipe; queries/client reaches SQLite.
vi.mock("@/queries/client", () => ({
	queryClientPersisterKv: {
		clearForLogout: vi.fn(() => {
			callLog.push("queryClientPersisterKv.clearForLogout")
		})
	}
}))

vi.mock("@/lib/fileKindVerdicts", () => ({
	default: {
		clearForLogout: vi.fn(() => {
			callLog.push("fileKindVerdicts.clearForLogout")
		})
	}
}))

// notesOffline reaches SQLite; stubbed wholesale so this suite stays free of native modules.
vi.mock("@/features/notes/notesOffline", () => ({
	default: {
		sync: vi.fn(async () => undefined),
		cancel: vi.fn(() => {
			callLog.push("notesOffline.cancel")
		}),
		mark: vi.fn(async () => undefined),
		unmark: vi.fn(async () => undefined),
		refreshAfterRemoteEdit: vi.fn(async () => undefined),
		forget: vi.fn(async () => undefined),
		clearForLogout: vi.fn(() => {
			callLog.push("notesOffline.clearForLogout")
		})
	}
}))
vi.mock("@/features/notes/components/sync", () => ({
	sync: {
		cancel: vi.fn(() => {
			callLog.push("notesSync.cancel")
		}),
		clearForLogout: vi.fn(() => {
			callLog.push("notesSync.clearForLogout")
		})
	},
	SyncHost: vi.fn()
}))

vi.mock("@/features/offline/offline", () => ({
	default: {
		cancel: vi.fn(() => {
			callLog.push("offline.cancel")
		}),
		clearAll: vi.fn(async () => {
			callLog.push("offline.clearAll")
		})
	}
}))

vi.mock("@/features/offline/offlineSync", () => ({
	default: {
		cancel: vi.fn(() => {
			callLog.push("offlineSync.cancel")
		})
	}
}))

vi.mock("@/features/cameraUpload/backgroundTask", () => ({
	unregisterBackgroundSync: vi.fn(async () => {
		callLog.push("unregisterBackgroundSync")
	})
}))

vi.mock("@/features/settings/fileProvider", () => ({
	default: {
		disable: vi.fn(async () => {
			callLog.push("fileProvider.disable")
		}),
		enabled: vi.fn(async () => false),
		enable: vi.fn(async () => ({ freshlyRegistered: false }))
	}
}))

vi.mock("@/features/settings/transferSidecar", () => ({
	default: {
		write: vi.fn(),
		clear: vi.fn(async () => {
			callLog.push("transferSidecar.clear")
		})
	}
}))

vi.mock("@/features/homeScreen/homeScreenShortcuts", () => ({
	default: {
		hideLabelsForLogout: vi.fn(async () => {
			callLog.push("homeScreenShortcuts.hideLabelsForLogout")
		})
	}
}))

vi.mock("@/lib/sqlite", () => ({
	default: {
		clearAsync: vi.fn(async () => {
			callLog.push("sqlite.clearAsync")
		})
	}
}))

// sort.ts pulls the i18n/time chain (bare __DEV__ at eval) — stub the logout hook only.
vi.mock("@/lib/sort", () => ({
	clearSortCaches: vi.fn(() => {
		callLog.push("clearSortCaches")
	})
}))

vi.mock("@/lib/cache", () => ({
	default: {
		clear: vi.fn(() => {
			callLog.push("cache.clear")
		})
	}
}))

vi.mock("@/lib/fileCache", () => ({
	default: {
		clear: vi.fn(async () => {
			callLog.push("fileCache.clear")
		})
	}
}))

// Stubbed like fileCache: the real module reaches tmp.ts → expo-crypto, unloadable in the node env.
vi.mock("@/lib/rawPreviewCache", () => ({
	default: {
		clear: vi.fn(async () => {
			callLog.push("rawPreviewCache.clear")
		})
	}
}))

// Stubbed (like fileCache) so auth.ts's import chain doesn't load the real audioCache —
// it pulls expo-image + expo-file-system, which are unloadable in the node test env.
vi.mock("@/features/audio/audioCache", () => ({
	default: {
		clear: vi.fn(async () => {
			callLog.push("audioCache.clear")
		})
	}
}))

vi.mock("@/lib/thumbnails", () => ({
	default: {
		clear: vi.fn(async () => {
			callLog.push("thumbnails.clear")
		})
	}
}))

vi.mock("@/lib/captures", () => ({
	clearCaptures: vi.fn(async () => {
		callLog.push("clearCaptures")
	})
}))

vi.mock("@/lib/sandboxCache", () => ({
	default: {
		clear: vi.fn(async () => {
			callLog.push("sandboxCache.clear")
		})
	}
}))

// Stubbed like rawPreviewCache: the real module reaches expo-crypto.
vi.mock("@/lib/tmp", () => ({
	sweepTmpDir: vi.fn(() => {
		callLog.push("sweepTmpDir")
	})
}))

vi.mock("@/lib/logger", () => ({
	default: {
		purge: vi.fn(() => {
			callLog.push("logger.purge")
		}),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn()
	}
}))

vi.mock("@/features/audio/audio", () => ({
	default: {
		stop: vi.fn(async () => {
			callLog.push("audio.stop")
		})
	}
}))

vi.mock("@/features/drive/driveSearch", () => ({
	default: {
		init: vi.fn(async () => {}),
		closeActive: vi.fn(async () => {
			callLog.push("driveSearch.closeActive")
		}),
		teardownOnLogout: vi.fn(async () => {
			callLog.push("driveSearch.teardownOnLogout")
		})
	}
}))

vi.mock("@/features/drive/socketCreateBatcher", () => ({
	default: {
		discard: vi.fn(() => {
			callLog.push("socketCreateBatcher.discard")
		})
	}
}))

vi.mock("expo", () => ({
	reloadAppAsync: vi.fn(async () => {
		callLog.push("reloadAppAsync")
	})
}))

import auth from "@/lib/auth"
import secureStore from "@/lib/secureStore"
import useDriveClipboardStore from "@/features/drive/store/useDriveClipboard.store"

type AuthInternals = {
	logoutPromise: Promise<void> | null
	authedClient: unknown
	unauthedClient: unknown
	clientsReady: Promise<void>
	clientsReadyResolve: (() => void) | null
	lastStringifiedClient: unknown
}

// auth registers its probe at module init; vi.clearAllMocks in beforeEach would erase the call.
const registeredProbe = mockSetProbe.mock.calls[0]?.[0] as ((signal: AbortSignal) => Promise<string>) | undefined
const registeredSocketReconnect = mockSetSocketReconnect.mock.calls[0]?.[0] as (() => void) | undefined

function authInternals(): AuthInternals {
	return auth as unknown as AuthInternals
}

function resetAuthClients(): void {
	const internals = authInternals()

	internals.authedClient = null
	internals.unauthedClient = null
	internals.logoutPromise = null
	internals.lastStringifiedClient = null
	// Reset the clientsReady promise so getSdkClients can wait on a fresh one
	let resolve: (() => void) | null = null
	internals.clientsReady = new Promise<void>(r => {
		resolve = r
	})
	internals.clientsReadyResolve = resolve
}

beforeEach(() => {
	callLog.length = 0
	authInternals().logoutPromise = null
	vi.useFakeTimers()
	vi.clearAllMocks()
})

afterEach(() => {
	vi.useRealTimers()
})

describe("auth.logout", () => {
	it("ends the session from the first moment of a logout, before any teardown settles", async () => {
		authInternals().lastStringifiedClient = { userId: 1 }

		expect(auth.isSessionActive()).toBe(true)

		const promise = auth.logout()

		expect(auth.isSessionActive()).toBe(false)

		await vi.runAllTimersAsync()
		await promise

		expect(auth.isSessionActive()).toBe(false)
	})

	it("runs the teardown in the documented phase order", async () => {
		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		// Phase 1: parallel — just verify all three are present, no inter-ordering guaranteed
		expect(callLog).toContain("unregisterBackgroundSync")
		expect(callLog).toContain("audio.stop")
		expect(callLog).toContain("fileProvider.disable")

		// Phase 2: serial cancel block — must all follow phase 1 items
		const phase1End = Math.max(
			callLog.indexOf("unregisterBackgroundSync"),
			callLog.indexOf("audio.stop"),
			callLog.indexOf("fileProvider.disable")
		)
		const transfersIdx = callLog.indexOf("transfers.cancelAll")
		const chatsIdx = callLog.indexOf("chatsSync.cancel")
		const notesIdx = callLog.indexOf("notesSync.cancel")
		const offlineSyncIdx = callLog.indexOf("offlineSync.cancel")

		expect(transfersIdx).toBeGreaterThan(phase1End)
		expect(chatsIdx).toBeGreaterThan(transfersIdx)
		expect(notesIdx).toBeGreaterThan(chatsIdx)

		// The offline sync orchestrator's in-flight pass is aborted last in the cancel block.
		expect(offlineSyncIdx).toBeGreaterThan(notesIdx)

		// Phase 3: storage clear — must follow all cancels
		const secureClearIdx = callLog.indexOf("secureStore.clear")

		expect(secureClearIdx).toBeGreaterThan(offlineSyncIdx)

		// Phase 4: reload — must follow storage clear (fire-and-forget, but mock is sync)
		const reloadIdx = callLog.indexOf("reloadAppAsync")

		expect(reloadIdx).toBeGreaterThan(secureClearIdx)
	})

	it("takes the account's names off pinned home screen shortcuts before clearing storage", async () => {
		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		const hidden = callLog.indexOf("homeScreenShortcuts.hideLabelsForLogout")

		expect(hidden).toBeGreaterThanOrEqual(0)
		expect(hidden).toBeLessThan(callLog.indexOf("secureStore.clear"))
	})

	it("empties the drive clipboard", async () => {
		useDriveClipboardStore.getState().set({ mode: "cut", items: [{ type: "file", data: { uuid: "f1" } } as never] })

		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		expect(useDriveClipboardStore.getState().entry).toBeNull()
	})

	it("removes auth secret before reloading the app", async () => {
		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		const secureClear = callLog.indexOf("secureStore.clear")
		const reload = callLog.indexOf("reloadAppAsync")

		expect(secureClear).toBeGreaterThanOrEqual(0)
		expect(reload).toBeGreaterThan(secureClear)
	})

	it("concurrent calls share the same in-flight teardown (Promise guard)", async () => {
		const a = auth.logout()
		const b = auth.logout()
		const c = auth.logout()

		await vi.runAllTimersAsync()
		await Promise.all([a, b, c])

		const clearCalls = callLog.filter(c => c === "secureStore.clear")

		expect(clearCalls.length).toBe(1)

		const cancelCalls = callLog.filter(c => c === "transfers.cancelAll")

		expect(cancelCalls.length).toBe(1)

		const chatsCancelCalls = callLog.filter(c => c === "chatsSync.cancel")

		expect(chatsCancelCalls.length).toBe(1)

		const notesCancelCalls = callLog.filter(c => c === "notesSync.cancel")

		expect(notesCancelCalls.length).toBe(1)

		const offlineSyncCancelCalls = callLog.filter(c => c === "offlineSync.cancel")

		expect(offlineSyncCancelCalls.length).toBe(1)
	})

	it("after a logout settles, a subsequent logout is allowed to run fresh", async () => {
		const first = auth.logout()

		await vi.runAllTimersAsync()
		await first

		callLog.length = 0

		const second = auth.logout()

		await vi.runAllTimersAsync()
		await second

		expect(callLog).toContain("secureStore.clear")
		expect(callLog).toContain("chatsSync.cancel")
		expect(callLog).toContain("notesSync.cancel")
		expect(callLog).toContain("offlineSync.cancel")
	})

	it("cancels offline stores in the cancel block, before waiting for copies and before the clients go", async () => {
		const internals = authInternals()

		internals.authedClient = {
			uniffiDestroy: vi.fn(() => {
				callLog.push("authedClient.uniffiDestroy")
			})
		}

		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		const cancelIdx = callLog.indexOf("offline.cancel")

		expect(cancelIdx).toBeGreaterThan(callLog.indexOf("transfers.cancelAll"))
		expect(callLog.indexOf("transfers.awaitCopiesSettled:6000")).toBeGreaterThan(cancelIdx)
		expect(callLog.indexOf("authedClient.uniffiDestroy")).toBeGreaterThan(cancelIdx)
		expect(callLog.indexOf("offline.clearAll")).toBeGreaterThan(cancelIdx)
	})

	// The offline store and the disk caches ask for the clients inside the clear barrier their wipe waits for.
	it("still wipes and reloads when a store asks for the SDK clients after they are gone", async () => {
		const offline = (await import("@/features/offline/offline")).default
		const internals = authInternals()

		internals.authedClient = { uniffiDestroy: vi.fn() }
		internals.unauthedClient = { uniffiDestroy: vi.fn() }

		let queuedStore: Promise<unknown> | null = null

		vi.mocked(offline.clearAll).mockImplementationOnce(async () => {
			queuedStore = auth.getSdkClients().catch((e: unknown) => e)

			await queuedStore

			callLog.push("offline.clearAll")
		})

		const promise = auth.logout()

		await vi.runAllTimersAsync()

		expect(callLog).toContain("reloadAppAsync")

		await promise

		expect(await queuedStore).toMatchObject({ name: "AbortError" })
	})

	it("rejects a getSdkClients() that was already waiting when the logout began", async () => {
		resetAuthClients()

		const waiter = auth.getSdkClients().catch((e: unknown) => e)
		const settled = vi.fn()

		void waiter.then(settled)

		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: "AbortError" }))
	})

	it("hands out the live clients while a logout still settles its copies", async () => {
		const transfers = (await import("@/features/transfers/transfers")).default
		const internals = authInternals()
		const authedClient = { uniffiDestroy: vi.fn() }
		let duringSettle: unknown = null

		internals.authedClient = authedClient
		internals.unauthedClient = { uniffiDestroy: vi.fn() }

		vi.mocked(transfers.awaitCopiesSettled).mockImplementationOnce(async () => {
			duringSettle = (await auth.getSdkClients()).authedSdkClient
		})

		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		expect(duringSettle).toBe(authedClient)
	})

	it("sweeps the temporary directory after every wipe has settled and before the reload", async () => {
		const offline = (await import("@/features/offline/offline")).default

		// clearAll ends with an index write staged in the temporary directory.
		vi.mocked(offline.clearAll).mockImplementationOnce(async () => {
			await new Promise(resolve => setTimeout(resolve, 50))

			callLog.push("offline.clearAll")
		})

		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		const sweepIdx = callLog.indexOf("sweepTmpDir")

		expect(sweepIdx).toBeGreaterThan(callLog.indexOf("offline.clearAll"))
		expect(sweepIdx).toBeGreaterThan(callLog.indexOf("sandboxCache.clear"))
		expect(callLog.indexOf("reloadAppAsync")).toBeGreaterThan(sweepIdx)
	})

	it("reloads even when the temporary directory sweep throws", async () => {
		const { sweepTmpDir } = await import("@/lib/tmp")
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)

		vi.mocked(sweepTmpDir).mockImplementationOnce(() => {
			throw new Error("disk full")
		})

		const promise = auth.logout()

		await vi.runAllTimersAsync()

		await expect(promise).resolves.toBeUndefined()
		expect(sweepTmpDir).toHaveBeenCalledTimes(1)
		expect(consoleError).toHaveBeenCalled()
		expect(callLog).toContain("reloadAppAsync")

		consoleError.mockRestore()
	})

	it("continues even when audio.stop throws", async () => {
		const audio = await import("@/features/audio/audio")

		vi.mocked(audio.default.stop).mockRejectedValueOnce(new Error("audio session busy"))

		const promise = auth.logout()

		await vi.runAllTimersAsync()

		await expect(promise).resolves.toBeUndefined()
		expect(callLog).toContain("unregisterBackgroundSync")
		expect(callLog).toContain("fileProvider.disable")
		expect(callLog).toContain("transfers.cancelAll")
		expect(callLog).toContain("chatsSync.cancel")
		expect(callLog).toContain("notesSync.cancel")
		expect(callLog).toContain("offlineSync.cancel")
		expect(callLog).toContain("secureStore.clear")
		expect(callLog).toContain("sqlite.clearAsync")
		expect(callLog).toContain("reloadAppAsync")
	})

	it("continues even when unregisterBackgroundSync throws", async () => {
		const bg = await import("@/features/cameraUpload/backgroundTask")

		vi.mocked(bg.unregisterBackgroundSync).mockRejectedValueOnce(new Error("task manager unavailable"))

		const promise = auth.logout()

		await vi.runAllTimersAsync()

		await expect(promise).resolves.toBeUndefined()
		expect(callLog).toContain("audio.stop")
		expect(callLog).toContain("fileProvider.disable")
		expect(callLog).toContain("transfers.cancelAll")
		expect(callLog).toContain("chatsSync.cancel")
		expect(callLog).toContain("notesSync.cancel")
		expect(callLog).toContain("offlineSync.cancel")
		expect(callLog).toContain("secureStore.clear")
		expect(callLog).toContain("sqlite.clearAsync")
		expect(callLog).toContain("reloadAppAsync")
	})

	it("continues even when fileProvider.disable throws", async () => {
		const fp = await import("@/features/settings/fileProvider")

		vi.mocked(fp.default.disable).mockRejectedValueOnce(new Error("provider unavailable"))

		const promise = auth.logout()

		await vi.runAllTimersAsync()

		await expect(promise).resolves.toBeUndefined()
		expect(callLog).toContain("unregisterBackgroundSync")
		expect(callLog).toContain("audio.stop")
		expect(callLog).toContain("transfers.cancelAll")
		expect(callLog).toContain("chatsSync.cancel")
		expect(callLog).toContain("notesSync.cancel")
		expect(callLog).toContain("offlineSync.cancel")
		expect(callLog).toContain("secureStore.clear")
		expect(callLog).toContain("sqlite.clearAsync")
		expect(callLog).toContain("reloadAppAsync")
	})

	// The in-memory cache must be wiped BEFORE the SQLite wipe, and every decrypted-at-rest
	// store must be wiped, so no decrypted metadata survives logout.
	it("clears the in-memory cache before wiping SQLite and wipes all decrypted-at-rest stores", async () => {
		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		const cacheClearIdx = callLog.indexOf("cache.clear")
		const sqliteClearIdx = callLog.indexOf("sqlite.clearAsync")

		expect(cacheClearIdx).toBeGreaterThanOrEqual(0)
		expect(sqliteClearIdx).toBeGreaterThan(cacheClearIdx)

		// The account-scoped camera-upload ledger is latched in Phase 5, alongside the in-memory cache
		// wipe, so a worker-tail write can't re-insert into the next account's shield.
		const cameraLedgerClearIdx = callLog.indexOf("cameraUploadState.clearForLogout")

		expect(cameraLedgerClearIdx).toBeGreaterThan(cacheClearIdx)

		// Same contract for the offline-notes ledger. Ordering is the whole point of its latch: it must
		// be closed BEFORE the kv wipe, or a pass still unwinding re-inserts rows the wipe just removed.
		const notesLedgerClearIdx = callLog.indexOf("notesOffline.clearForLogout")
		const kvWipeIdx = callLog.indexOf("sqlite.clearAsync")

		expect(notesLedgerClearIdx).toBeGreaterThan(-1)
		expect(notesLedgerClearIdx).toBeGreaterThan(cacheClearIdx)

		if (kvWipeIdx > -1) {
			expect(notesLedgerClearIdx).toBeLessThan(kvWipeIdx)
		}

		// The outboxes hold unsent plaintext: closed before the kv wipe, or a pass started after the cancel
		// writes them back.
		for (const outbox of ["chatsSync.clearForLogout", "notesSync.clearForLogout"]) {
			expect(callLog).toContain(outbox)
			expect(callLog.indexOf(outbox)).toBeLessThan(sqliteClearIdx)
		}

		// The file-kind verdicts are account-scoped too: memory forgotten and writes refused before the kv wipe.
		const verdictsClearIdx = callLog.indexOf("fileKindVerdicts.clearForLogout")

		expect(verdictsClearIdx).toBeGreaterThan(cacheClearIdx)

		if (kvWipeIdx > -1) {
			expect(verdictsClearIdx).toBeLessThan(kvWipeIdx)
		}

		// The persister's writes bypass sqlite's wipe generation, so it must be emptied and closed BEFORE
		// the kv wipe or a later write re-inserts decrypted rows after the DELETE, where the next boot
		// restores them.
		const persisterClearIdx = callLog.indexOf("queryClientPersisterKv.clearForLogout")

		expect(persisterClearIdx).toBeGreaterThan(-1)

		if (kvWipeIdx > -1) {
			expect(persisterClearIdx).toBeLessThan(kvWipeIdx)
		}

		// Cancelled in the same phase as the other engines, so its in-flight SDK calls observe a
		// settled abort before the client handles are destroyed.
		const notesOfflineCancelIdx = callLog.indexOf("notesOffline.cancel")

		expect(notesOfflineCancelIdx).toBeGreaterThan(-1)
		expect(notesOfflineCancelIdx).toBeLessThan(notesLedgerClearIdx)

		// All decrypted-at-rest stores are wiped — including the diagnostic logs (file/dir names).
		expect(callLog).toContain("offline.clearAll")
		expect(callLog).toContain("fileCache.clear")
		expect(callLog).toContain("rawPreviewCache.clear")
		expect(callLog).toContain("audioCache.clear")
		expect(callLog).toContain("thumbnails.clear")
		expect(callLog).toContain("sandboxCache.clear")
		expect(callLog).toContain("clearCaptures")

		// logger.purge() runs after the in-memory cache clear and before the SQLite/disk wipe — so it's
		// part of the decrypted-state wipe and can't run after a (Phase 7) reload where it'd never fire.
		const purgeIdx = callLog.indexOf("logger.purge")

		expect(purgeIdx).toBeGreaterThan(cacheClearIdx)
		expect(purgeIdx).toBeLessThan(sqliteClearIdx)
	})

	// The SDK client handles must be destroyed and nulled, and clientsReady re-armed, so no
	// post-wipe getSdkClients() hands out a client whose persisted credentials were just erased.
	it("destroys + nulls the SDK clients and re-arms clientsReady", async () => {
		const internals = authInternals()
		const authedDestroy = vi.fn()
		const unauthedDestroy = vi.fn()

		internals.authedClient = { uniffiDestroy: authedDestroy }
		internals.unauthedClient = { uniffiDestroy: unauthedDestroy }

		const beforeClientsReady = internals.clientsReady

		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		expect(authedDestroy).toHaveBeenCalledTimes(1)
		expect(unauthedDestroy).toHaveBeenCalledTimes(1)
		expect(internals.authedClient).toBeNull()
		expect(internals.unauthedClient).toBeNull()

		// clientsReady was replaced with a fresh promise (re-armed).
		expect(internals.clientsReady).not.toBe(beforeClientsReady)
	})

	// Destroy must happen AFTER the cancellations settle (avoid use-after-destroy) and BEFORE
	// the cache/disk wipe (destroying the authed client tears down the socket that could mutate it).
	it("destroys the SDK clients after cancellations and before the cache wipe", async () => {
		const internals = authInternals()

		internals.authedClient = {
			uniffiDestroy: vi.fn(() => {
				callLog.push("authedClient.uniffiDestroy")
			})
		}
		internals.unauthedClient = {
			uniffiDestroy: vi.fn(() => {
				callLog.push("unauthedClient.uniffiDestroy")
			})
		}

		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		const offlineSyncCancelIdx = callLog.indexOf("offlineSync.cancel")
		const destroyIdx = callLog.indexOf("authedClient.uniffiDestroy")
		const cacheClearIdx = callLog.indexOf("cache.clear")

		expect(destroyIdx).toBeGreaterThan(offlineSyncCancelIdx)
		expect(cacheClearIdx).toBeGreaterThan(destroyIdx)
	})

	// Socket creates queued for a batched write before the socket went away must not land after the wipe.
	it("drops queued socket creates once the socket is gone and before the cache wipe", async () => {
		const internals = authInternals()

		internals.authedClient = {
			uniffiDestroy: vi.fn(() => {
				callLog.push("authedClient.uniffiDestroy")
			})
		}

		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		const destroyIdx = callLog.indexOf("authedClient.uniffiDestroy")
		const discardIdx = callLog.indexOf("socketCreateBatcher.discard")

		expect(discardIdx).toBeGreaterThan(destroyIdx)
		expect(callLog.indexOf("cache.clear")).toBeGreaterThan(discardIdx)
	})

	// A copy still settling must not write after the session ends, and must hand back its report (and
	// release its handles) before the client it runs on is destroyed.
	it("ends the session before cancelling, then waits up to 6 s for copies before destroying the client", async () => {
		const internals = authInternals()

		internals.authedClient = {
			uniffiDestroy: vi.fn(() => {
				callLog.push("authedClient.uniffiDestroy")
			})
		}

		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		const endIdx = callLog.indexOf("transfers.endSession")
		const cancelIdx = callLog.indexOf("transfers.cancelAll")
		const waitIdx = callLog.indexOf("transfers.awaitCopiesSettled:6000")
		const offlineSyncCancelIdx = callLog.indexOf("offlineSync.cancel")
		const destroyIdx = callLog.indexOf("authedClient.uniffiDestroy")

		expect(endIdx).toBeGreaterThan(-1)
		expect(cancelIdx).toBeGreaterThan(endIdx)
		expect(waitIdx).toBeGreaterThan(offlineSyncCancelIdx)
		expect(destroyIdx).toBeGreaterThan(waitIdx)
	})

	// A reload rejection must be retried, not swallowed, since the in-memory state is now safe.
	it("retries reloadAppAsync when it rejects", async () => {
		const expo = await import("expo")

		vi.mocked(expo.reloadAppAsync).mockRejectedValueOnce(new Error("reload deferred"))

		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		const reloadCalls = callLog.filter(c => c === "reloadAppAsync")

		// First attempt rejects (no callLog push), the retry succeeds (pushes once).
		expect(vi.mocked(expo.reloadAppAsync).mock.calls.length).toBeGreaterThanOrEqual(2)
		expect(reloadCalls.length).toBeGreaterThanOrEqual(1)
	})
})

describe("auth.isAuthed", () => {
	beforeEach(async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.get).mockReset()
	})

	it("returns {isAuthed: false} when secureStore returns null", async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.get).mockResolvedValueOnce(null)

		const result = await auth.isAuthed()

		expect(result).toEqual({ isAuthed: false })
	})

	it("returns {isAuthed: true, stringifiedClient} when secureStore returns a value", async () => {
		const secureStore = await import("@/lib/secureStore")
		const fakeClient = { apiKey: "abc", email: "user@example.com", masterKeys: [] }

		vi.mocked(secureStore.default.get).mockResolvedValueOnce(fakeClient)

		const result = await auth.isAuthed()

		expect(result).toEqual({ isAuthed: true, stringifiedClient: fakeClient })
	})
})

describe("auth.saveStringifiedClientToSecureStorage", () => {
	it("persists the client with maxIoMemoryUsage and maxParallelRequests overrides", async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValueOnce(undefined)

		const base = { apiKey: "key-1", email: "user@example.com", masterKeys: ["mk1"] } as any

		await auth.saveStringifiedClientToSecureStorage(base)

		expect(vi.mocked(secureStore.default.set)).toHaveBeenCalledWith("stringifiedClient", {
			...base,
			maxIoMemoryUsage: auth.maxIoMemoryUsage,
			maxParallelRequests: auth.maxParallelRequests
		})
	})

	it("overrides maxIoMemoryUsage and maxParallelRequests even when provided in base object", async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValueOnce(undefined)

		const base = { apiKey: "key-2", maxIoMemoryUsage: 1, maxParallelRequests: 1 } as any

		await auth.saveStringifiedClientToSecureStorage(base)

		const firstCall = vi.mocked(secureStore.default.set).mock.calls[0]

		if (!firstCall) {
			throw new Error("expected a call to secureStore.set")
		}

		const [, saved] = firstCall

		expect((saved as any).maxIoMemoryUsage).toBe(auth.maxIoMemoryUsage)
		expect((saved as any).maxParallelRequests).toBe(auth.maxParallelRequests)
	})

	// Regression: an in-place credential change (changePassword) persists a fresh blob HERE without
	// going through setSdkClients. If lastStringifiedClient isn't synced to the persisted payload, a
	// later warm background setup() re-run sees isEqual=false and REBUILDS the client — destroying
	// the live handle that socket.tsx / http.tsx still hold → "Raw pointer value was null".
	it("syncs lastStringifiedClient to the persisted payload so the setSdkClients fast path recognises it", async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValueOnce(undefined)

		const base = { apiKey: "rotated-key", email: "user@example.com", masterKeys: ["mk-new"] } as any

		await auth.saveStringifiedClientToSecureStorage(base)

		expect(authInternals().lastStringifiedClient).toEqual({
			...base,
			maxIoMemoryUsage: auth.maxIoMemoryUsage,
			maxParallelRequests: auth.maxParallelRequests
		})
	})

	it("does not desync the fingerprint when the persist fails (stays whatever it was)", async () => {
		const secureStore = await import("@/lib/secureStore")

		authInternals().lastStringifiedClient = null
		vi.mocked(secureStore.default.set).mockRejectedValueOnce(new Error("disk full"))

		await expect(auth.saveStringifiedClientToSecureStorage({ apiKey: "k" } as any)).rejects.toThrow("disk full")

		// The write threw before the fingerprint assignment, so disk and fingerprint stay consistent
		// (both un-updated) rather than the fingerprint advancing past what's on disk.
		expect(authInternals().lastStringifiedClient).toBeNull()
	})
})

describe("auth.setSdkClients", () => {
	beforeEach(() => {
		resetAuthClients()
		mockFromStringified.mockReset()
		mockFromConfig.mockClear()
	})

	it("stores authed and unauthed clients and returns them", async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValueOnce(undefined)

		const fakeAuthed = { toStringified: vi.fn() }

		mockFromStringified.mockReturnValue(fakeAuthed)

		const stringifiedClient = { apiKey: "ak", email: "x@y.z" } as any
		const result = await auth.setSdkClients(stringifiedClient)

		expect(result.authedClient).toBe(fakeAuthed)
		expect(result.unauthedClient).toBeDefined()
	})

	// Destroy the prior handles before reassigning so the native Arcs are reclaimed
	// deterministically rather than orphaned for GC finalization.
	it("destroys existing authed + unauthed handles before reassigning", async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValueOnce(undefined)

		const priorAuthedDestroy = vi.fn()
		const priorUnauthedDestroy = vi.fn()
		const internals = authInternals()

		internals.authedClient = { uniffiDestroy: priorAuthedDestroy }
		internals.unauthedClient = { uniffiDestroy: priorUnauthedDestroy }

		mockFromStringified.mockReturnValue({ toStringified: vi.fn() })

		await auth.setSdkClients({ apiKey: "ak-replace" } as any)

		expect(priorAuthedDestroy).toHaveBeenCalledTimes(1)
		expect(priorUnauthedDestroy).toHaveBeenCalledTimes(1)
	})

	// A second setup() in the same process (iOS cold background
	// launch runs the task body's setup AND RootLayout's; warm Android re-runs setup per
	// WorkManager fire) reads the SAME stored blob. Reconstructing would uniffiDestroy
	// handles that in-flight work captured via getSdkClients().
	it("same-input second call keeps the live clients — no destroy, no reconstruction", async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValue(undefined)

		const authedDestroy = vi.fn()

		mockFromStringified.mockReturnValue({ toStringified: vi.fn(), uniffiDestroy: authedDestroy })

		// The blob a real setup() re-reads from secureStore carries the persisted maxIo/maxParallel
		// overrides (saveStringifiedClientToSecureStorage decorates them), so the fast-path fingerprint
		// keys on that decorated shape. Passing the bare shape would trip the override-migration branch.
		const stored = {
			apiKey: "ak-same",
			email: "x@y.z",
			maxIoMemoryUsage: auth.maxIoMemoryUsage,
			maxParallelRequests: auth.maxParallelRequests
		} as any

		const first = await auth.setSdkClients(stored)

		const fromConfigCallsAfterFirst = mockFromConfig.mock.calls.length

		// Structurally-equal clone — exactly what a second setup() passes after re-reading
		// the stored client from secureStore.
		const second = await auth.setSdkClients({ ...stored } as any)

		expect(second.authedClient).toBe(first.authedClient)
		expect(second.unauthedClient).toBe(first.unauthedClient)
		expect(authedDestroy).not.toHaveBeenCalled()
		expect(mockFromConfig.mock.calls.length).toBe(fromConfigCallsAfterFirst)
	})

	it("prepareForReload() destroys both live handles and resets client state (login flow calls it before reloadAppAsync)", async () => {
		// uniffi handles have no GC: a JS reload kills the proxies but leaks the Rust Arcs
		// (reqwest pool, tokio resources). The login flow creates a fresh client pair and
		// then reloads — without this, every login leaks the pair.
		const authedDestroy = vi.fn()
		const unauthedDestroy = vi.fn()
		const internals = authInternals()

		internals.authedClient = { uniffiDestroy: authedDestroy }
		internals.unauthedClient = { uniffiDestroy: unauthedDestroy }
		internals.lastStringifiedClient = { apiKey: "ak" }
		;(auth as unknown as { prepareForReload: () => void }).prepareForReload()

		expect(authedDestroy).toHaveBeenCalledTimes(1)
		expect(unauthedDestroy).toHaveBeenCalledTimes(1)
		expect(internals.authedClient).toBeNull()
		expect(internals.unauthedClient).toBeNull()
		expect(internals.lastStringifiedClient).toBeNull()
	})

	it("recoverAfterFailedReload() rebuilds the clients and resolves the re-armed latch (reloadAppAsync threw)", async () => {
		const secureStore = await import("@/lib/secureStore")

		// Credentials are persisted — login committed them before the reload attempt.
		vi.mocked(secureStore.default.get).mockResolvedValue({ apiKey: "ak-persisted" } as never)

		const internals = authInternals()

		internals.authedClient = { uniffiDestroy: vi.fn() }
		internals.unauthedClient = { uniffiDestroy: vi.fn() }
		;(auth as unknown as { prepareForReload: () => void }).prepareForReload()

		// The re-armed latch parks new waiters: without recovery this hangs forever.
		let resolved = false
		const waiter = auth.getSdkClients().then(() => {
			resolved = true
		})

		// Fake timers are active — flush microtasks only (the latch is promise-based).
		await vi.advanceTimersByTimeAsync(0)

		expect(resolved).toBe(false)

		vi.mocked(secureStore.default.set).mockResolvedValue(undefined)
		mockFromStringified.mockReturnValueOnce({ toStringified: vi.fn(), uniffiDestroy: vi.fn() })

		await auth.recoverAfterFailedReload()
		await waiter

		expect(resolved).toBe(true)
		expect(internals.authedClient).not.toBeNull()
		expect(internals.unauthedClient).not.toBeNull()
	})

	it("changed input still reconstructs and destroys the prior handles", async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValue(undefined)

		const firstAuthedDestroy = vi.fn()
		const firstUnauthedDestroy = vi.fn()

		mockFromConfig.mockReturnValueOnce({
			fromStringified: mockFromStringified,
			login: mockLogin,
			register: mockRegister,
			startPasswordReset: mockStartPasswordReset,
			resendRegistrationConfirmation: mockResendRegistrationConfirmation,
			uniffiDestroy: firstUnauthedDestroy
		} as unknown as ReturnType<typeof mockFromConfig>)
		mockFromStringified.mockReturnValueOnce({ toStringified: vi.fn(), uniffiDestroy: firstAuthedDestroy })

		const first = await auth.setSdkClients({ apiKey: "ak-one" } as any)

		mockFromStringified.mockReturnValueOnce({ toStringified: vi.fn(), uniffiDestroy: vi.fn() })

		const second = await auth.setSdkClients({ apiKey: "ak-two" } as any)

		expect(firstAuthedDestroy).toHaveBeenCalledTimes(1)
		expect(firstUnauthedDestroy).toHaveBeenCalledTimes(1)
		expect(second.authedClient).not.toBe(first.authedClient)
	})

	it("calls saveStringifiedClientToSecureStorage with correct spread", async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValueOnce(undefined)

		const fakeAuthed = { toStringified: vi.fn() }

		mockFromStringified.mockReturnValue(fakeAuthed)

		const base = { apiKey: "ak2", email: "a@b.c" } as any

		await auth.setSdkClients(base)

		expect(vi.mocked(secureStore.default.set)).toHaveBeenCalledWith("stringifiedClient", {
			...base,
			maxIoMemoryUsage: auth.maxIoMemoryUsage,
			maxParallelRequests: auth.maxParallelRequests
		})
	})

	it("passes maxIoMemoryUsage and maxParallelRequests into fromStringified", async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValueOnce(undefined)

		mockFromStringified.mockReturnValue({ toStringified: vi.fn() })

		const base = { apiKey: "ak3" } as any

		await auth.setSdkClients(base)

		expect(mockFromStringified).toHaveBeenCalledWith({
			...base,
			maxIoMemoryUsage: auth.maxIoMemoryUsage,
			maxParallelRequests: auth.maxParallelRequests
		})
	})

	it("resolves getSdkClients() waiters after setSdkClients completes", async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValueOnce(undefined)

		const fakeAuthed = { toStringified: vi.fn() }

		mockFromStringified.mockReturnValue(fakeAuthed)

		const waiter = auth.getSdkClients()

		await auth.setSdkClients({ apiKey: "ak4" } as any)

		const { authedSdkClient } = await waiter

		expect(authedSdkClient).toBe(fakeAuthed)
	})

	it("skips the secureStore write when the stored overrides already match the current constants", async () => {
		const secureStore = await import("@/lib/secureStore")

		mockFromStringified.mockReturnValue({ toStringified: vi.fn() })

		const stored = {
			apiKey: "ak-match",
			maxIoMemoryUsage: auth.maxIoMemoryUsage,
			maxParallelRequests: auth.maxParallelRequests
		} as any

		await auth.setSdkClients(stored)

		expect(vi.mocked(secureStore.default.set)).not.toHaveBeenCalled()
	})

	it("writes (migrates) when the stored overrides are absent", async () => {
		const secureStore = await import("@/lib/secureStore")

		mockFromStringified.mockReturnValue({ toStringified: vi.fn() })

		await auth.setSdkClients({ apiKey: "ak-absent" } as any)

		expect(vi.mocked(secureStore.default.set)).toHaveBeenCalledTimes(1)
	})

	it("writes (migrates) when a stored override differs from the current constant", async () => {
		const secureStore = await import("@/lib/secureStore")

		mockFromStringified.mockReturnValue({ toStringified: vi.fn() })

		const stored = {
			apiKey: "ak-diff",
			maxIoMemoryUsage: auth.maxIoMemoryUsage,
			maxParallelRequests: auth.maxParallelRequests + 1
		} as any

		await auth.setSdkClients(stored)

		expect(vi.mocked(secureStore.default.set)).toHaveBeenCalledTimes(1)
	})
})

describe("auth.getSdkClients", () => {
	beforeEach(() => {
		resetAuthClients()
	})

	it("returns clients immediately when already initialized", async () => {
		const fakeAuthed = { toStringified: vi.fn() }
		const fakeUnauthed = { fromStringified: vi.fn() }
		const internals = authInternals()

		internals.authedClient = fakeAuthed
		internals.unauthedClient = fakeUnauthed

		const result = await auth.getSdkClients()

		expect(result.authedSdkClient).toBe(fakeAuthed)
		expect(result.unauthedSdkClient).toBe(fakeUnauthed)
	})

	it("throws when clientsReady resolves but clients are still null", async () => {
		const internals = authInternals()

		// Replace with an already-resolved promise so getSdkClients() immediately passes the await
		internals.clientsReady = Promise.resolve()

		await expect(auth.getSdkClients()).rejects.toThrow("SDK clients not initialized after clientsReady resolved")
	})
})

describe("auth.login", () => {
	beforeEach(async () => {
		resetAuthClients()
		mockLogin.mockReset()

		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockReset()
	})

	it("returns the authed client on success", async () => {
		const fakeStringified = { apiKey: "login-key", email: "u@v.w" } as any
		const fakeAuthed = {
			toStringified: vi.fn().mockResolvedValue(fakeStringified)
		}
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValueOnce(undefined)
		mockLogin.mockResolvedValue(fakeAuthed)

		const result = await auth.login({ email: "u@v.w", password: "password123", twoFactorCode: "" })

		expect(result).toBe(fakeAuthed)
	})

	// login() is called repeatedly (wrong password, post-2FA second attempt), so it must destroy
	// the handles it is about to replace.
	it("destroys existing authed + unauthed handles before reassigning", async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValueOnce(undefined)

		const priorAuthedDestroy = vi.fn()
		const priorUnauthedDestroy = vi.fn()
		const internals = authInternals()

		internals.authedClient = { uniffiDestroy: priorAuthedDestroy }
		internals.unauthedClient = { uniffiDestroy: priorUnauthedDestroy }

		const fakeAuthed = { toStringified: vi.fn().mockResolvedValue({ apiKey: "k" }) }

		mockLogin.mockResolvedValue(fakeAuthed)

		await auth.login({ email: "u@v.w", password: "pass", twoFactorCode: "" })

		expect(priorAuthedDestroy).toHaveBeenCalledTimes(1)
		expect(priorUnauthedDestroy).toHaveBeenCalledTimes(1)
	})

	// When login() rejects, the freshly-created unauthed handle is destroyed and nulled so a
	// failed attempt does not orphan a native Arc.
	it("destroys the freshly-created unauthed handle and nulls it when login rejects", async () => {
		const unauthedDestroy = vi.fn()

		mockFromConfig.mockReturnValueOnce({
			fromStringified: mockFromStringified,
			login: vi.fn().mockRejectedValue(new Error("bad password")),
			register: mockRegister,
			startPasswordReset: mockStartPasswordReset,
			resendRegistrationConfirmation: mockResendRegistrationConfirmation,
			uniffiDestroy: unauthedDestroy
		} as any)

		await expect(auth.login({ email: "u@v.w", password: "wrong", twoFactorCode: "" })).rejects.toThrow("bad password")

		const internals = authInternals()

		expect(unauthedDestroy).toHaveBeenCalledTimes(1)
		expect(internals.unauthedClient).toBeNull()
		expect(internals.authedClient).toBeNull()
	})

	it("saves the stringified client with maxIoMemoryUsage and maxParallelRequests", async () => {
		const fakeStringified = { apiKey: "login-key2", email: "u2@v.w" } as any
		const fakeAuthed = {
			toStringified: vi.fn().mockResolvedValue(fakeStringified)
		}
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValueOnce(undefined)
		mockLogin.mockResolvedValue(fakeAuthed)

		await auth.login({ email: "u2@v.w", password: "pass", twoFactorCode: "" })

		expect(vi.mocked(secureStore.default.set)).toHaveBeenCalledWith("stringifiedClient", {
			...fakeStringified,
			maxIoMemoryUsage: auth.maxIoMemoryUsage,
			maxParallelRequests: auth.maxParallelRequests
		})
	})

	it("throws when login returns null (null authedClient guard)", async () => {
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValueOnce(undefined)
		mockLogin.mockResolvedValue(null)

		await expect(auth.login({ email: "u@v.w", password: "pass", twoFactorCode: "" })).rejects.toThrow(
			"Login failed, authed client is null"
		)
	})

	it("resolves getSdkClients() waiters after login succeeds", async () => {
		const fakeStringified = { apiKey: "login-key3" } as any
		const fakeAuthed = {
			toStringified: vi.fn().mockResolvedValue(fakeStringified)
		}
		const secureStore = await import("@/lib/secureStore")

		vi.mocked(secureStore.default.set).mockResolvedValueOnce(undefined)
		mockLogin.mockResolvedValue(fakeAuthed)

		const waiter = auth.getSdkClients()

		await auth.login({ email: "u@v.w", password: "pass", twoFactorCode: "" })

		const { authedSdkClient } = await waiter

		expect(authedSdkClient).toBe(fakeAuthed)
	})
})

describe("auth.register", () => {
	beforeEach(() => {
		resetAuthClients()
		mockRegister.mockReset()
	})

	it("lazy-initializes unauthedClient and delegates to register", async () => {
		mockRegister.mockResolvedValueOnce(undefined)

		const params = { email: "new@user.com", password: "p1", authVersion: 2 } as any

		await auth.register(params)

		expect(mockRegister).toHaveBeenCalledWith(params)
	})

	it("reuses existing unauthedClient when one is already set", async () => {
		mockFromConfig.mockClear()

		const fakeExisting = {
			fromStringified: vi.fn(),
			login: vi.fn(),
			register: vi.fn().mockResolvedValue(undefined),
			startPasswordReset: vi.fn(),
			resendRegistrationConfirmation: vi.fn()
		}

		// Pre-set unauthedClient to simulate already-initialized state
		authInternals().unauthedClient = fakeExisting

		await auth.register({ email: "x@y.z", password: "p2", authVersion: 2 } as any)

		// fromConfig should NOT have been called again
		expect(mockFromConfig).not.toHaveBeenCalled()
		expect(fakeExisting.register).toHaveBeenCalled()
	})
})

describe("auth.startPasswordReset", () => {
	beforeEach(() => {
		resetAuthClients()
		mockStartPasswordReset.mockReset()
	})

	it("lazy-initializes unauthedClient and delegates to startPasswordReset", async () => {
		mockStartPasswordReset.mockResolvedValueOnce(undefined)

		await auth.startPasswordReset("forgot@me.com")

		expect(mockStartPasswordReset).toHaveBeenCalledWith("forgot@me.com")
	})

	it("reuses existing unauthedClient when one is already set", async () => {
		mockFromConfig.mockClear()

		const fakeExisting = {
			fromStringified: vi.fn(),
			login: vi.fn(),
			register: vi.fn(),
			startPasswordReset: vi.fn().mockResolvedValue(undefined),
			resendRegistrationConfirmation: vi.fn()
		}

		authInternals().unauthedClient = fakeExisting

		await auth.startPasswordReset("forgot@me.com")

		expect(mockFromConfig).not.toHaveBeenCalled()
		expect(fakeExisting.startPasswordReset).toHaveBeenCalledWith("forgot@me.com")
	})
})

describe("auth.resendConfirmationEmail", () => {
	beforeEach(() => {
		resetAuthClients()
		mockResendRegistrationConfirmation.mockReset()
	})

	it("lazy-initializes unauthedClient and delegates to resendRegistrationConfirmation", async () => {
		mockResendRegistrationConfirmation.mockResolvedValueOnce(undefined)

		await auth.resendConfirmationEmail("unconfirmed@me.com")

		expect(mockResendRegistrationConfirmation).toHaveBeenCalledWith("unconfirmed@me.com")
	})

	it("reuses existing unauthedClient when one is already set", async () => {
		mockFromConfig.mockClear()

		const fakeExisting = {
			fromStringified: vi.fn(),
			login: vi.fn(),
			register: vi.fn(),
			startPasswordReset: vi.fn(),
			resendRegistrationConfirmation: vi.fn().mockResolvedValue(undefined)
		}

		authInternals().unauthedClient = fakeExisting

		await auth.resendConfirmationEmail("unconfirmed@me.com")

		expect(mockFromConfig).not.toHaveBeenCalled()
		expect(fakeExisting.resendRegistrationConfirmation).toHaveBeenCalledWith("unconfirmed@me.com")
	})
})

describe("auth.probeReachability", () => {
	beforeEach(() => {
		resetAuthClients()
		// Earlier suites leave queued secureStore reads behind; start signed out.
		vi.mocked(secureStore.get).mockReset().mockResolvedValue(null)
	})

	it("registers itself as the reachability probe at module init", () => {
		expect(registeredProbe).toBeTypeOf("function")
	})

	it("sends the SDK's health check through the unauthed client, signal passed through", async () => {
		const client = { health: vi.fn(async () => {}) }
		const signal = new AbortController().signal

		authInternals().unauthedClient = client

		await expect(auth.probeReachability(signal)).resolves.toBe("reachable")
		expect(client.health).toHaveBeenCalledWith({ signal })
		expect(mockFromConfig).not.toHaveBeenCalled()
	})

	it("classifies a failed health check with the SDK error classifier", async () => {
		const error = new Error("health_failed")
		const client = { health: vi.fn(async () => Promise.reject(error)) }

		authInternals().unauthedClient = client
		mockClassifyProbeError.mockReturnValueOnce("unverified")

		await expect(auth.probeReachability(new AbortController().signal)).resolves.toBe("unverified")
		expect(mockClassifyProbeError).toHaveBeenCalledWith(error)
	})

	it("signed out with no client, builds the unauthed client sign-in would build and keeps it", async () => {
		mockHealth.mockResolvedValueOnce(undefined)

		await expect(auth.probeReachability(new AbortController().signal)).resolves.toBe("reachable")
		expect(mockFromConfig).toHaveBeenCalledTimes(1)
		expect(authInternals().unauthedClient).not.toBeNull()
	})

	it("signed in but not set up yet, sends nothing rather than build a client setup would replace", async () => {
		vi.mocked(secureStore.get).mockResolvedValueOnce({ email: "a@b.c" })

		await expect(auth.probeReachability(new AbortController().signal)).resolves.toBe("inconclusive")
		expect(mockFromConfig).not.toHaveBeenCalled()
		expect(mockHealth).not.toHaveBeenCalled()
	})

	it("sends nothing while signing out", async () => {
		const client = { health: vi.fn() }

		authInternals().unauthedClient = client
		authInternals().logoutPromise = new Promise<void>(() => {})

		await expect(auth.probeReachability(new AbortController().signal)).resolves.toBe("inconclusive")
		expect(client.health).not.toHaveBeenCalled()
	})
})

describe("auth.reconnectSocket", () => {
	beforeEach(() => {
		resetAuthClients()
	})

	it("registers itself as the reachability socket reconnect at module init", () => {
		expect(registeredSocketReconnect).toBeTypeOf("function")
	})

	it("asks the signed-in client's socket to reconnect, once per call", () => {
		const client = { reconnectSocket: vi.fn(async () => {}) }

		authInternals().authedClient = client

		registeredSocketReconnect?.()
		registeredSocketReconnect?.()

		expect(client.reconnectSocket).toHaveBeenCalledTimes(2)
	})

	it("does nothing signed out (no authed client)", () => {
		const unauthed = { reconnectSocket: vi.fn(async () => {}) }

		authInternals().unauthedClient = unauthed

		expect(() => auth.reconnectSocket()).not.toThrow()
		expect(unauthed.reconnectSocket).not.toHaveBeenCalled()
	})

	it("does nothing while signing out", () => {
		const client = { reconnectSocket: vi.fn(async () => {}) }

		authInternals().authedClient = client
		authInternals().logoutPromise = new Promise<void>(() => {})

		auth.reconnectSocket()

		expect(client.reconnectSocket).not.toHaveBeenCalled()
	})
})

describe("auth.changePassword", () => {
	function liveClient(opts: { change: () => Promise<void>; apiKeyAfter: () => string }) {
		const client = {
			changePassword: vi.fn(opts.change),
			toStringified: vi.fn(async () => ({ apiKey: opts.apiKeyAfter(), email: "user@example.com" }))
		}

		authInternals().authedClient = client
		authInternals().unauthedClient = {}
		authInternals().lastStringifiedClient = { apiKey: "old-key", email: "user@example.com" }

		return client
	}

	beforeEach(async () => {
		resetAuthClients()

		const fp = await import("@/features/settings/fileProvider")

		vi.mocked(fp.default.enabled).mockReset().mockResolvedValue(false)
		vi.mocked(fp.default.enable).mockReset().mockResolvedValue({ freshlyRegistered: false })
	})

	it("persists the rotated key, so a relaunch builds the client from it", async () => {
		let apiKey = "old-key"

		liveClient({
			change: async () => {
				apiKey = "new-key"
			},
			apiKeyAfter: () => apiKey
		})

		await auth.changePassword({ currentPassword: "a", newPassword: "b" })

		const saved = vi.mocked(secureStore.set).mock.calls.at(-1)

		expect(saved?.[0]).toBe(auth.stringifiedClientStorageKey)
		expect((saved?.[1] as { apiKey: string }).apiKey).toBe("new-key")
		expect((authInternals().lastStringifiedClient as { apiKey: string }).apiKey).toBe("new-key")
	})

	it("persists the rotated key even when the SDK's last request fails after swapping it in", async () => {
		let apiKey = "old-key"

		liveClient({
			change: async () => {
				apiKey = "new-key"

				throw new Error("key pair update failed")
			},
			apiKeyAfter: () => apiKey
		})

		await expect(auth.changePassword({ currentPassword: "a", newPassword: "b" })).rejects.toThrow("key pair update failed")

		expect((vi.mocked(secureStore.set).mock.calls.at(-1)?.[1] as { apiKey: string }).apiKey).toBe("new-key")
	})

	it("writes nothing when the change fails before the key changed", async () => {
		liveClient({
			change: async () => {
				throw new Error("wrong password")
			},
			apiKeyAfter: () => "old-key"
		})

		const writes = vi.mocked(secureStore.set).mock.calls.length

		await expect(auth.changePassword({ currentPassword: "a", newPassword: "b" })).rejects.toThrow("wrong password")

		expect(vi.mocked(secureStore.set).mock.calls.length).toBe(writes)
	})

	it("refreshes the file provider's copy of the key when it is enabled", async () => {
		const fp = await import("@/features/settings/fileProvider")

		vi.mocked(fp.default.enabled).mockResolvedValue(true)

		let apiKey = "old-key"

		liveClient({
			change: async () => {
				apiKey = "new-key"
			},
			apiKeyAfter: () => apiKey
		})

		await auth.changePassword({ currentPassword: "a", newPassword: "b" })

		expect(fp.default.enable).toHaveBeenCalledOnce()
	})

	it("reports its own change while in flight and for a grace period after", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })

		try {
			vi.setSystemTime(Date.now() + 10 * 60_000)

			expect(auth.isOwnPasswordChangeRecent()).toBe(false)

			let finish = () => {}
			let apiKey = "old-key"

			liveClient({
				change: () =>
					new Promise<void>(resolve => {
						finish = () => {
							apiKey = "new-key"
							resolve()
						}
					}),
				apiKeyAfter: () => apiKey
			})

			const change = auth.changePassword({ currentPassword: "a", newPassword: "b" })

			await vi.waitFor(() => expect(auth.isOwnPasswordChangeRecent()).toBe(true))

			finish()
			await change

			expect(auth.isOwnPasswordChangeRecent()).toBe(true)

			vi.setSystemTime(Date.now() + 60_000)

			expect(auth.isOwnPasswordChangeRecent()).toBe(false)
		} finally {
			vi.useRealTimers()
		}
	})
})

describe("auth.probeSession", () => {
	beforeEach(() => {
		resetAuthClients()
	})

	function withProbe(result: () => Promise<bigint>) {
		const getAllChatsUnreadCount = vi.fn(result)

		authInternals().authedClient = { getAllChatsUnreadCount }

		return getAllChatsUnreadCount
	}

	it("is valid when the authenticated read succeeds", async () => {
		const probe = withProbe(async () => 0n)

		expect(await auth.probeSession()).toBe("valid")
		expect(probe).toHaveBeenCalledOnce()
	})

	it("is ended on Unauthenticated", async () => {
		withProbe(async () => {
			throw Object.assign(new Error("API key not valid"), { sdkKind: 7 })
		})

		expect(await auth.probeSession()).toBe("ended")
	})

	it("is unknown on a network error", async () => {
		withProbe(async () => {
			throw Object.assign(new Error("connect failed"), { sdkKind: 1 })
		})

		expect(await auth.probeSession()).toBe("unknown")
	})

	it("sends one request for everyone asking at the same time, and a new one afterwards", async () => {
		const probe = withProbe(async () => 0n)

		expect(await Promise.all([auth.probeSession(), auth.probeSession(), auth.probeSession()])).toEqual(["valid", "valid", "valid"])
		expect(probe).toHaveBeenCalledOnce()

		await auth.probeSession()

		expect(probe).toHaveBeenCalledTimes(2)
	})

	// The server revokes the old key before its answer brings the new one.
	describe("around a password change in this app", () => {
		function changingClient({ fails = false }: { fails?: boolean } = {}) {
			const { promise: answered, resolve: answer } = Promise.withResolvers<void>()
			let apiKey = "old-key"
			let serverKey = "old-key"

			const client = {
				changePassword: vi.fn(async () => {
					serverKey = "new-key"

					await answered

					if (fails) {
						throw new Error("answer lost")
					}

					apiKey = "new-key"
				}),
				toStringified: vi.fn(async () => ({ apiKey, email: "user@example.com" })),
				getAllChatsUnreadCount: vi.fn(async () => {
					if (apiKey !== serverKey) {
						throw Object.assign(new Error("API key not valid"), { sdkKind: 7 })
					}

					return 0n
				})
			}

			authInternals().authedClient = client
			authInternals().unauthedClient = {}
			authInternals().lastStringifiedClient = { apiKey: "old-key", email: "user@example.com" }

			return { client, answer }
		}

		const params = { currentPassword: "a", newPassword: "b" }

		it("waits for the change and asks with the new key", async () => {
			const { client, answer } = changingClient()
			const change = auth.changePassword(params)

			await vi.waitFor(() => expect(client.changePassword).toHaveBeenCalledOnce())

			const outcomes = Promise.all([auth.probeSession(), auth.probeSession()])

			await vi.advanceTimersByTimeAsync(0)

			expect(client.getAllChatsUnreadCount).not.toHaveBeenCalled()

			answer()
			await change

			expect(await outcomes).toEqual(["valid", "valid"])
			expect(client.getAllChatsUnreadCount).toHaveBeenCalledOnce()
		})

		it("is ended when the change failed and left a revoked key behind", async () => {
			const { client, answer } = changingClient({ fails: true })
			const change = auth.changePassword(params).catch(() => undefined)

			await vi.waitFor(() => expect(client.changePassword).toHaveBeenCalledOnce())

			const outcome = auth.probeSession()

			answer()
			await change

			expect(await outcome).toBe("ended")
			expect(client.getAllChatsUnreadCount).toHaveBeenCalledOnce()
		})

		it.each([
			["accepted", (settle: PromiseWithResolvers<bigint>) => settle.resolve(0n)],
			["refused", (settle: PromiseWithResolvers<bigint>) => settle.reject(Object.assign(new Error("API key not valid"), { sdkKind: 7 }))],
			["lost", (settle: PromiseWithResolvers<bigint>) => settle.reject(new Error("timed out"))]
		])("asks again after a change that started while a request was out, which is then %s", async (_case, settleFirst) => {
			const { client, answer } = changingClient()
			const first = Promise.withResolvers<bigint>()

			client.getAllChatsUnreadCount.mockImplementationOnce(() => first.promise)

			const settled = vi.fn()
			const outcome = auth.probeSession().finally(settled)

			await vi.waitFor(() => expect(client.getAllChatsUnreadCount).toHaveBeenCalledOnce())

			const change = auth.changePassword(params)

			await vi.waitFor(() => expect(client.changePassword).toHaveBeenCalledOnce())

			settleFirst(first)
			await vi.advanceTimersByTimeAsync(0)

			expect(settled).not.toHaveBeenCalled()
			expect(client.getAllChatsUnreadCount).toHaveBeenCalledOnce()

			answer()
			await change

			expect(await outcome).toBe("valid")
			expect(client.getAllChatsUnreadCount).toHaveBeenCalledTimes(2)
		})
	})

	it("is unknown with no client or while signing out, and sends nothing", async () => {
		expect(await auth.probeSession()).toBe("unknown")

		const probe = withProbe(async () => 0n)

		authInternals().logoutPromise = new Promise(() => {})

		expect(await auth.probeSession()).toBe("unknown")
		expect(probe).not.toHaveBeenCalled()
	})
})

describe("auth files at once", () => {
	type ConfigInternals = { jsClientBaseConfig: { maxConcurrentFiles: number | undefined; concurrency: number | undefined } }

	const internals = () => auth as unknown as ConfigInternals & AuthInternals

	beforeEach(() => {
		resetAuthClients()
		internals().jsClientBaseConfig = { ...internals().jsClientBaseConfig, maxConcurrentFiles: 3 }
	})

	it("builds clients with the resolved cap in their config", async () => {
		mockFromStringified.mockReturnValue({ toStringified: vi.fn() })
		mockFromConfig.mockClear()

		await auth.setSdkClients({ apiKey: "ak", maxIoMemoryUsage: auth.maxIoMemoryUsage, maxParallelRequests: auth.maxParallelRequests } as any)

		expect(mockFromConfig).toHaveBeenCalledWith(expect.objectContaining({ maxConcurrentFiles: 3 }))
	})

	it("sends a changed cap to the live client and the providers' sidecar", async () => {
		const sidecar = (await import("@/features/settings/transferSidecar")).default
		const setMaxConcurrentFiles = vi.fn(async () => {})

		internals().authedClient = { setMaxConcurrentFiles }

		await auth.applyFilesAtOnce("balanced", 10)

		expect(setMaxConcurrentFiles).toHaveBeenCalledWith(10)
		expect(sidecar.write).toHaveBeenCalledWith(10)
		expect(internals().jsClientBaseConfig.maxConcurrentFiles).toBe(10)

		// Unchanged: nothing is sent, but the sidecar is synced again (it skips an unchanged file and retries a
		// write that failed).
		await auth.applyFilesAtOnce("maximum", 10)

		expect(setMaxConcurrentFiles).toHaveBeenCalledTimes(1)
		expect(sidecar.write).toHaveBeenCalledTimes(2)
		expect(sidecar.write).toHaveBeenLastCalledWith(10)
	})

	it("lets Auto follow a preset change, sending 0 for no cap", async () => {
		const setMaxConcurrentFiles = vi.fn(async () => {})

		internals().authedClient = {
			setMaxConcurrentFiles,
			setConcurrency: vi.fn(async () => {}),
			setFileIoMemoryBudget: vi.fn(async () => {})
		}

		await auth.applyTransferPerformance("maximum", 8, undefined)

		expect(setMaxConcurrentFiles).toHaveBeenCalledWith(0)

		// An override keeps the cap through a preset change.
		await auth.applyTransferPerformance("slowConnection", 8, 5)

		expect(setMaxConcurrentFiles).toHaveBeenLastCalledWith(5)
	})

	it("only updates the config while signed out, and never throws on a failed setter", async () => {
		const sidecar = (await import("@/features/settings/transferSidecar")).default

		await auth.applyFilesAtOnce("slowConnection", undefined)

		expect(internals().jsClientBaseConfig.maxConcurrentFiles).toBe(1)
		expect(sidecar.write).not.toHaveBeenCalled()

		internals().authedClient = { setMaxConcurrentFiles: vi.fn(async () => Promise.reject(new Error("gone"))) }

		await expect(auth.applyFilesAtOnce("balanced", undefined)).resolves.toBeUndefined()
	})

	it("syncTransferSidecar writes the current cap", async () => {
		const sidecar = (await import("@/features/settings/transferSidecar")).default

		auth.syncTransferSidecar()

		expect(sidecar.write).toHaveBeenCalledWith(3)
	})

	it("deletes the sidecar at logout, with the other wipes", async () => {
		const promise = auth.logout()

		await vi.runAllTimersAsync()
		await promise

		expect(callLog).toContain("transferSidecar.clear")
		expect(callLog.indexOf("transferSidecar.clear")).toBeGreaterThan(callLog.indexOf("offlineSync.cancel"))
	})
})
