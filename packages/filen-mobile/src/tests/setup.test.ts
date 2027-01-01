import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

// setup.ts now imports expo-image (for the iOS disk-cache cap) — unloadable in the node
// env, which needs the native expo runtime. Mock it.
vi.mock("expo-image", async () => await import("@/tests/mocks/expoImage"))

const {
	mockAuth,
	mockCache,
	mockSecureStore,
	mockSqlite,
	mockRestoreQueries,
	mockStartReconnectListener,
	mockSweepTmpDir,
	mockSweepOrphanedPicks,
	mockSweepStrayDownloadFiles,
	mockForegroundService,
	mockOffline,
	mockAlerts,
	mockFileCache,
	mockAudioCache,
	mockInitI18n,
	mockInitTheme,
	mockSemaphoreRelease,
	mockThumbnails,
	mockWarmSeedDriveCaches
} = vi.hoisted(() => {
	const mockAuth = {
		isAuthed: vi.fn(),
		setSdkClients: vi.fn(),
		loadTransferConfig: vi.fn(),
		syncTransferSidecar: vi.fn()
	}

	const mockCache = {
		rootUuid: null as string | null
	}

	const mockSemaphoreRelease = vi.fn()

	return {
		mockAuth,
		mockCache,
		mockSecureStore: { init: vi.fn() },
		mockSqlite: { init: vi.fn(), kvAsync: { get: vi.fn(), removeByPrefixRange: vi.fn() } },
		mockRestoreQueries: vi.fn(),
		mockStartReconnectListener: vi.fn(),
		mockSweepTmpDir: vi.fn(),
		mockSweepOrphanedPicks: vi.fn(),
		mockSweepStrayDownloadFiles: vi.fn(),
		mockForegroundService: { init: vi.fn() },
		mockOffline: { updateIndex: vi.fn(), sync: vi.fn() },
		mockAlerts: { error: vi.fn(), normal: vi.fn() },
		mockFileCache: { gc: vi.fn() },
		mockAudioCache: { gc: vi.fn() },
		mockInitI18n: vi.fn(),
		mockInitTheme: vi.fn(),
		mockSemaphoreRelease,
		mockThumbnails: { restore: vi.fn() },
		mockWarmSeedDriveCaches: vi.fn()
	}
})

// Inline LIFO-correct run() mock that matches real @filen/shared behavior:
// cleanups run in reverse registration order (LIFO) inside a finally block,
// each individually try/caught. This is more faithful than the shared
// filenShared mock which iterates forward and only on success/catch.
vi.mock("@filen/shared", () => {
	class Semaphore {
		async acquire(): Promise<void> {}
		release(): void {
			mockSemaphoreRelease()
		}
		async withPermit<T>(fn: () => Promise<T> | T): Promise<T> {
			await this.acquire()

			try {
				return await fn()
			} finally {
				this.release()
			}
		}
	}

	// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
	async function run(fn: (defer: (cleanup: () => void) => void) => Promise<any>): Promise<any> {
		const cleanups: (() => void)[] = []
		const defer = (cleanup: () => void) => {
			cleanups.push(cleanup)
		}
		try {
			const data = await fn(defer)
			return { success: true, data, error: null }
		} catch (error) {
			return { success: false, data: null, error }
		} finally {
			for (let i = cleanups.length - 1; i >= 0; i--) {
				try {
					cleanups[i]?.()
				} catch {}
			}
		}
	}

	return { Semaphore, run, default: run, createExecutableTimeout: vi.fn() }
})
vi.mock("@/lib/secureStore", () => ({ default: mockSecureStore }))
vi.mock("@/lib/auth", () => ({ default: mockAuth }))
vi.mock("@/lib/cache", () => ({ default: mockCache }))
vi.mock("@/lib/thumbnails", () => ({ default: mockThumbnails }))
vi.mock("@/features/drive/driveWarmSeed", () => ({ warmSeedDriveCaches: mockWarmSeedDriveCaches }))
vi.mock("@/queries/client", () => ({ restoreQueries: mockRestoreQueries }))
vi.mock("@/lib/sqlite", () => ({ default: mockSqlite }))
vi.mock("@/features/offline/offline", () => ({ default: mockOffline }))
vi.mock("@/lib/alerts", () => ({ default: mockAlerts }))
vi.mock("@/features/transfers/foregroundService", () => ({ default: mockForegroundService }))
// fileProvider pulls in native modules (expo-secure-store, the Android Keystore module) via authFileKey;
// setup() only fire-and-forgets ensureEncrypted() + reconcileDomainRegistration(), so thin stubs are enough.
vi.mock("@/features/settings/fileProvider", () => ({
	default: {
		ensureEncrypted: vi.fn(async () => ({ freshlyRegistered: false })),
		reconcileDomainRegistration: vi.fn(async () => ({ freshlyRegistered: false }))
	}
}))
vi.mock("@/features/drive/driveSearch", () => ({
	default: { init: vi.fn(async () => {}), closeActive: vi.fn(async () => {}), teardownOnLogout: vi.fn(async () => {}) }
}))
vi.mock("@/features/drive/driveUpload", () => ({ offerLeftoverCaptures: vi.fn(async () => {}) }))
vi.mock("@/lib/legacyAppDataSweep", () => ({ sweepLegacyAppData: vi.fn(async () => {}) }))
vi.mock("@/lib/tmp", () => ({ sweepTmpDir: mockSweepTmpDir, sweepOrphanedPicks: mockSweepOrphanedPicks }))
vi.mock("@/lib/fsUtils", () => ({ sweepStrayDownloadFiles: mockSweepStrayDownloadFiles }))
vi.mock("@/lib/reconnect", () => ({ startReconnectListener: mockStartReconnectListener }))
vi.mock("@/lib/fileCache", () => ({ default: mockFileCache }))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/features/audio/audioCache", () => ({ default: mockAudioCache }))
// `t` too, not just initI18n: setup's Files.app hint calls it, and without it
// the call threw into the chain's trailing catch — silently skipping the toast
// in every test that thought it was covering this path.
vi.mock("@/lib/i18n", () => ({ initI18n: mockInitI18n, t: (key: string) => key }))
vi.mock("@/lib/theme", () => ({ initTheme: mockInitTheme }))

import setup from "@/lib/setup"
import { getKnownDotFilenUuid, isKnownDotFilenDir } from "@/lib/dotFilenKnown"
import { offerLeftoverCaptures } from "@/features/drive/driveUpload"
import { sweepLegacyAppData } from "@/lib/legacyAppDataSweep"
import logger from "@/lib/logger"
import fileProvider from "@/features/settings/fileProvider"

const STRINGIFIED_CLIENT = { rootUuid: "root-uuid-1" } as any

// Flush all pending microtasks so fire-and-forget promise chains settle.
// A single Promise.resolve() tick is enough because the chains are depth-1
// (.catch() on a resolved promise).
async function flushMicrotasks(): Promise<void> {
	await Promise.resolve()
	await Promise.resolve()
}

beforeEach(() => {
	vi.clearAllMocks()
	mockCache.rootUuid = null
	mockAuth.isAuthed.mockResolvedValue({ isAuthed: false })
	mockAuth.setSdkClients.mockResolvedValue(undefined)
	mockSecureStore.init.mockResolvedValue(undefined)
	mockSqlite.init.mockResolvedValue(undefined)
	mockSqlite.kvAsync.get.mockResolvedValue(null)
	mockSqlite.kvAsync.removeByPrefixRange.mockResolvedValue(undefined)
	mockRestoreQueries.mockResolvedValue(undefined)
	mockForegroundService.init.mockResolvedValue(undefined)
	mockOffline.updateIndex.mockResolvedValue(undefined)
	mockOffline.sync.mockResolvedValue(undefined)
	mockFileCache.gc.mockResolvedValue(undefined)
	mockAudioCache.gc.mockResolvedValue(undefined)
	mockInitI18n.mockResolvedValue(undefined)
	mockInitTheme.mockResolvedValue(undefined)
	mockWarmSeedDriveCaches.mockResolvedValue(undefined)
})

describe("setup.setup", () => {
	it("hands the files-at-once cap to the providers once, after the transfer config loads, when signed in", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })
		mockAuth.loadTransferConfig.mockImplementationOnce(async () => {
			expect(mockAuth.syncTransferSidecar).not.toHaveBeenCalled()
		})

		await setup.setup()

		expect(mockAuth.syncTransferSidecar).toHaveBeenCalledTimes(1)
		expect(mockAuth.loadTransferConfig.mock.invocationCallOrder[0]).toBeLessThan(
			mockAuth.syncTransferSidecar.mock.invocationCallOrder[0] ?? 0
		)
	})

	it("leaves the providers' sidecar alone when signed out", async () => {
		await setup.setup()

		expect(mockAuth.syncTransferSidecar).not.toHaveBeenCalled()
	})

	// The Files.app hint is the whole point of the reconcile chain, and until
	// now nothing asserted it fired — both stubs were pinned to false, so the
	// toast path was never taken by any test.
	it("shows the Files.app hint when the startup reconcile registers the domain", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })
		vi.mocked(fileProvider.reconcileDomainRegistration).mockResolvedValueOnce({ freshlyRegistered: true })

		await setup.setup()
		// The reconcile chain is fire-and-forget: let its promise links settle.
		for (let i = 0; i < 10; i++) {
			await new Promise(resolve => setTimeout(resolve, 0))
		}

		expect(mockAlerts.normal).toHaveBeenCalled()
	})

	// The migration cohort registers inside ensureEncrypted(), so the reconcile
	// that follows reports false — the hint must still fire for them.
	it("shows the Files.app hint when the encryption migration registers the domain", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })
		vi.mocked(fileProvider.ensureEncrypted).mockResolvedValueOnce({ freshlyRegistered: true })

		await setup.setup()
		// The reconcile chain is fire-and-forget: let its promise links settle.
		for (let i = 0; i < 10; i++) {
			await new Promise(resolve => setTimeout(resolve, 0))
		}

		expect(mockAlerts.normal).toHaveBeenCalled()
	})

	it("shows no hint when nothing was newly registered", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })

		await setup.setup()
		// The reconcile chain is fire-and-forget: let its promise links settle.
		for (let i = 0; i < 10; i++) {
			await new Promise(resolve => setTimeout(resolve, 0))
		}

		expect(mockAlerts.normal).not.toHaveBeenCalled()
	})

	it("returns { isAuthed: false } when not authenticated", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: false })

		const result = await setup.setup()

		expect(result).toEqual({ isAuthed: false })
		expect(mockAuth.setSdkClients).not.toHaveBeenCalled()
	})

	it("returns { isAuthed: true } and initialises SDK clients when authenticated", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })

		const result = await setup.setup()

		expect(result).toEqual({ isAuthed: true })
		expect(mockAuth.setSdkClients).toHaveBeenCalledWith(STRINGIFIED_CLIENT)
	})

	it("sets cache.rootUuid from the stringified client when authenticated", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })

		await setup.setup()

		expect(mockCache.rootUuid).toBe("root-uuid-1")
	})

	it("always calls startReconnectListener regardless of auth state", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: false })

		await setup.setup()

		expect(mockStartReconnectListener).toHaveBeenCalledOnce()
	})

	// The crash-orphan sweeps were removed from boot entirely — the stray-file walk
	// scales with the offline store (~1.9s measured). They live behind the Settings →
	// Advanced "Clean up temporary files" action now.
	it("never calls sweepTmpDir or sweepStrayDownloadFiles during setup", async () => {
		await setup.setup()
		await setup.setup({ background: true })

		expect(mockSweepTmpDir).not.toHaveBeenCalled()
		expect(mockSweepStrayDownloadFiles).not.toHaveBeenCalled()
	})

	// The once-per-process guard lives in sweepOrphanedPicks itself (tmp.test.ts); setup only
	// has to reach it on every path, background included.
	it("calls sweepOrphanedPicks on every setup, background included", async () => {
		await setup.setup()
		await setup.setup({ background: true })

		expect(mockSweepOrphanedPicks).toHaveBeenCalledTimes(2)
	})

	it("offers leftover captures only to a signed-in user with the app in use", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: { rootUuid: "root" } })

		await setup.setup({ background: true })

		expect(offerLeftoverCaptures).not.toHaveBeenCalled()

		await setup.setup()

		expect(offerLeftoverCaptures).toHaveBeenCalledOnce()

		mockAuth.isAuthed.mockResolvedValue({ isAuthed: false })
		await setup.setup()

		expect(offerLeftoverCaptures).toHaveBeenCalledOnce()
	})

	// Signed out, the 3.x data is the last way to recover something for a user who lost the password.
	it("sweeps the 3.x data only for a signed-in user with the app in use", async () => {
		await setup.setup()

		expect(sweepLegacyAppData).not.toHaveBeenCalled()

		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })
		await setup.setup({ background: true })

		expect(sweepLegacyAppData).not.toHaveBeenCalled()

		await setup.setup()

		expect(sweepLegacyAppData).toHaveBeenCalledOnce()
	})

	it("initialises secureStore, sqlite, queries, i18n, and theme unconditionally", async () => {
		await setup.setup()

		expect(mockSecureStore.init).toHaveBeenCalledOnce()
		expect(mockSqlite.init).toHaveBeenCalledOnce()
		expect(mockRestoreQueries).toHaveBeenCalledOnce()
		expect(mockInitI18n).toHaveBeenCalledOnce()
		expect(mockInitTheme).toHaveBeenCalledOnce()
	})

	// The legacy cache:v1:* rows from the removed persistent-map layer are swept once at boot —
	// unconditionally (the rows are dead regardless of auth), via a range delete over the kv key.
	it("sweeps the legacy cache:v1: rows on every setup regardless of auth", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: false })

		await setup.setup()

		expect(mockSqlite.kvAsync.removeByPrefixRange).toHaveBeenCalledWith("cache:v1:")

		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })

		await setup.setup()

		expect(mockSqlite.kvAsync.removeByPrefixRange).toHaveBeenCalledTimes(2)
	})

	it("knows the .filen directories of earlier sessions before it resolves, when signed in", async () => {
		await setup.setup()

		expect(getKnownDotFilenUuid()).toBeNull()

		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })
		mockSqlite.kvAsync.get.mockResolvedValue({ dotFilen: "dot-filen-uuid", subdirectories: ["playlists-uuid"] })

		await setup.setup()

		expect(isKnownDotFilenDir("playlists-uuid")).toBe(true)
	})

	// thumbnails.restore() rebuilds the disk-derived availability Set. It reads only filenames (uuids),
	// so it is unconditional — every setup, regardless of auth or background mode.
	it("calls thumbnails.restore on every setup regardless of auth or background mode", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: false })

		await setup.setup()

		expect(mockThumbnails.restore).toHaveBeenCalledTimes(1)

		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })

		await setup.setup()
		await setup.setup({ background: true })

		expect(mockThumbnails.restore).toHaveBeenCalledTimes(3)
	})

	// The warm-seed rebuilds the session-scoped uuid indexes from the restored listing queries.
	// Authed-only, but NOT background-gated: a headless run's uploads then keep their cache
	// coverage too (e.g. the photos ancestry-gate append) — the cost is negligible.
	it("warm-seeds the drive caches when authenticated", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })

		await setup.setup()

		expect(mockWarmSeedDriveCaches).toHaveBeenCalledOnce()
	})

	it("does not warm-seed the drive caches when unauthenticated", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: false })

		await setup.setup()

		expect(mockWarmSeedDriveCaches).not.toHaveBeenCalled()
	})

	it("warm-seeds the drive caches in background mode too when authenticated", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })

		await setup.setup({ background: true })

		expect(mockWarmSeedDriveCaches).toHaveBeenCalledOnce()
	})

	it("throws when the inner run callback rejects", async () => {
		const boom = new Error("sqlite exploded")
		mockSqlite.init.mockRejectedValue(boom)

		await expect(setup.setup()).rejects.toThrow("sqlite exploded")
	})

	// The setup mutex is always returned, even when the inner callback throws.
	it("releases the setup mutex even when the inner callback rejects", async () => {
		const boom = new Error("init failed")
		mockSecureStore.init.mockRejectedValue(boom)

		await expect(setup.setup()).rejects.toThrow("init failed")

		expect(mockSemaphoreRelease).toHaveBeenCalledOnce()
	})

	it("releases the setup mutex on a successful run", async () => {
		await setup.setup()

		expect(mockSemaphoreRelease).toHaveBeenCalledOnce()
	})

	it("calls foregroundService.init when isAuthed and not background", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })

		await setup.setup()
		await flushMicrotasks()

		expect(mockForegroundService.init).toHaveBeenCalledOnce()
	})

	it("does not call foregroundService.init when isAuthed is false (foreground)", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: false })

		await setup.setup()
		await flushMicrotasks()

		expect(mockForegroundService.init).not.toHaveBeenCalled()
	})

	it("skips foregroundService.init in background mode even when authenticated", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })

		await setup.setup({ background: true })
		await flushMicrotasks()

		expect(mockForegroundService.init).not.toHaveBeenCalled()
	})

	// Boot-time gc was removed: fileCache/audioCache schedule their own gc after
	// writes and on app-background instead of competing with startup.
	it("never calls fileCache.gc or audioCache.gc during setup", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: true, stringifiedClient: STRINGIFIED_CLIENT })

		await setup.setup()
		await flushMicrotasks()

		expect(mockFileCache.gc).not.toHaveBeenCalled()
		expect(mockAudioCache.gc).not.toHaveBeenCalled()
	})
})

// ─── Slow-boot instrumentation ────────────────────────────────────────────────
//
// Production persists warn/error only (debug/info are in-memory breadcrumbs), so a boot phase that
// stalls has to escalate or it is simply absent from the log export a user sends in. These pin the
// escalation, not the thresholds.

describe("setup.setup slow-phase instrumentation", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["performance"] })
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("keeps a fast phase at debug", async () => {
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: false })

		await setup.setup()

		expect(vi.mocked(logger.debug).mock.calls.some(c => String(c[1]).includes("auth.isAuthed completed"))).toBe(true)
		expect(vi.mocked(logger.warn)).not.toHaveBeenCalled()
	})

	it("escalates a slow phase to a persisted warn", async () => {
		mockAuth.isAuthed.mockImplementation(async () => {
			vi.advanceTimersByTime(3000)

			return { isAuthed: false }
		})

		await setup.setup()

		expect(vi.mocked(logger.warn).mock.calls.some(c => String(c[1]).includes("auth.isAuthed was slow"))).toBe(true)
	})

	it("escalates the whole pipeline to a persisted warn", async () => {
		mockAuth.isAuthed.mockImplementation(async () => {
			vi.advanceTimersByTime(20000)

			return { isAuthed: false }
		})

		await setup.setup()

		expect(vi.mocked(logger.warn).mock.calls.some(c => String(c[1]) === "Setup was slow")).toBe(true)
		expect(vi.mocked(logger.info).mock.calls.some(c => String(c[1]) === "Setup completed")).toBe(false)
	})
})
