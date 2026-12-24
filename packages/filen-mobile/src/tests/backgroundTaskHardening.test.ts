/**
 * HARDENING suite for src/features/cameraUpload/backgroundTask.ts.
 *
 * What this file pins that backgroundTask.test.ts does not: the FAILURE path of the
 * task callback. The OS schedulers (BGTaskScheduler / WorkManager) feed the returned
 * BackgroundTaskResult into their retry/budget heuristics — a task body that swallows a
 * setup failure and reports Success teaches the OS that a broken run was fine. The
 * existing suite pins Success for the authed and unauthed HAPPY paths only.
 */
import { describe, it, expect, beforeEach, vi } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const {
	mockTaskManager,
	mockBackgroundTask,
	mockRemoveListener,
	mockSetup,
	mockCameraUpload,
	mockOfflineSync,
	mockNotesOffline,
	mockSecureStoreGet,
	mockKvFlushNow,
	mockRunLogAppend,
	capturedTaskCallback
} = vi.hoisted(() => {
	const mockRemoveListener = vi.fn()
	const capturedTaskCallback: { fn: ((data: unknown) => Promise<unknown>) | null } = { fn: null }

	const mockTaskManager = {
		defineTask: vi.fn((_name: string, fn: (data: unknown) => Promise<unknown>) => {
			capturedTaskCallback.fn = fn
		}),
		isTaskRegisteredAsync: vi.fn(async () => false),
		getTaskOptionsAsync: vi.fn(async () => null)
	}

	const mockBackgroundTask = {
		BackgroundTaskStatus: { Restricted: 1, Available: 2 },
		BackgroundTaskResult: { Success: 1, Failed: 2 },
		getStatusAsync: vi.fn(async () => 2),
		registerTaskAsync: vi.fn(async () => undefined),
		unregisterTaskAsync: vi.fn(async () => undefined),
		addExpirationListener: vi.fn((_listener: () => void) => ({ remove: mockRemoveListener }))
	}

	const mockSetup = { setup: vi.fn(async () => ({ isAuthed: false })) }

	const mockCameraUpload = {
		cancel: vi.fn(),
		cancelBackground: vi.fn(),
		sync: vi.fn(
			async (): Promise<{ success: boolean; error?: unknown; uploaded?: number; incomplete?: boolean; skipped?: string; stoppedOffPower?: boolean }> => ({
				success: true
			})
		),
		getConfig: vi.fn(async () => ({}))
	}

	const mockOfflineSync = { cancel: vi.fn(), cancelBackground: vi.fn(), sync: vi.fn(async () => undefined) }

	const mockNotesOffline = { cancel: vi.fn(), cancelBackground: vi.fn(), sync: vi.fn(async () => undefined) }

	const mockSecureStoreGet = vi.fn(async () => null as unknown)

	const mockKvFlushNow = vi.fn(async () => undefined)

	const mockRunLogAppend = vi.fn(async () => undefined)

	return {
		mockTaskManager,
		mockBackgroundTask,
		mockRemoveListener,
		mockSetup,
		mockCameraUpload,
		mockOfflineSync,
		mockNotesOffline,
		mockSecureStoreGet,
		mockKvFlushNow,
		mockRunLogAppend,
		capturedTaskCallback
	}
})

vi.mock("expo-task-manager", () => mockTaskManager)

vi.mock("expo-background-task", () => mockBackgroundTask)

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

vi.mock("@/lib/setup", () => ({ default: mockSetup }))

vi.mock("@/features/cameraUpload/cameraUpload", () => ({ default: mockCameraUpload }))

vi.mock("@/features/offline/offlineSync", () => ({ default: mockOfflineSync }))

vi.mock("@/features/notes/notesOffline", () => ({ default: mockNotesOffline }))

vi.mock("@/lib/secureStore", () => ({
	default: {
		get: mockSecureStoreGet
	}
}))

vi.mock("@/features/offline/offlineHelpers", () => ({
	OFFLINE_BACKGROUND_SYNC_SECURE_STORE_KEY: "offlineBackgroundSync"
}))

vi.mock("@/queries/client", () => ({
	queryClientPersisterKv: {
		flushNow: mockKvFlushNow
	}
}))

vi.mock("@/features/drive/socketCreateBatcher", () => ({ default: { flushNow: vi.fn() } }))

vi.mock("@/features/cameraUpload/backgroundRunLog", () => ({
	default: {
		append: mockRunLogAppend
	}
}))

import "@/features/cameraUpload/backgroundTask"
import { BACKGROUND_RUN_BUDGET_MS, CANCEL_GRACE_MS } from "@/features/cameraUpload/backgroundTask"
import { Platform } from "react-native"
import {
	consumeMediaTrigger,
	disableMediaTrigger,
	recordMediaRunOutcome,
	requestBacklogFollowUp,
	requestMediaFollowUp
} from "@/modules/filen-media-trigger"

async function runTask(): Promise<unknown> {
	if (!capturedTaskCallback.fn) {
		throw new Error("TaskManager.defineTask callback was never captured")
	}

	return capturedTaskCallback.fn({})
}

beforeEach(() => {
	vi.clearAllMocks()
	mockBackgroundTask.addExpirationListener.mockReturnValue({ remove: mockRemoveListener })
	mockSetup.setup.mockResolvedValue({ isAuthed: false })
	mockCameraUpload.sync.mockResolvedValue({ success: true })
	mockOfflineSync.sync.mockResolvedValue(undefined)
	mockNotesOffline.sync.mockResolvedValue(undefined)
	mockSecureStoreGet.mockResolvedValue(null)
	mockKvFlushNow.mockResolvedValue(undefined)
	mockRunLogAppend.mockResolvedValue(undefined)
	;(Platform as { OS: string }).OS = "ios"
})

describe("hardening — task callback failure path", () => {
	it("returns BackgroundTaskResult.Failed when setup rejects (never report a broken run as Success)", async () => {
		mockSetup.setup.mockRejectedValue(new Error("sqlite open failed"))

		const result = await runTask()

		expect(result).toBe(mockBackgroundTask.BackgroundTaskResult.Failed)
	})

	it("returns BackgroundTaskResult.Failed when sync rejects", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockCameraUpload.sync.mockRejectedValue(new Error("sync exploded"))

		const result = await runTask()

		expect(result).toBe(mockBackgroundTask.BackgroundTaskResult.Failed)
	})

	it("removes the iOS expiration listener even when the task body fails", async () => {
		;(Platform as { OS: string }).OS = "ios"
		mockSetup.setup.mockRejectedValue(new Error("boom"))

		await runTask()

		expect(mockRemoveListener).toHaveBeenCalledTimes(1)
	})

	it("still returns Success for the healthy authed run", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })

		const result = await runTask()

		expect(result).toBe(mockBackgroundTask.BackgroundTaskResult.Success)
	})
})

describe("hardening — budgeted offline phase wiring", () => {
	it("runs the offline pass AFTER camera upload when the setting is enabled and authed", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(true)

		await runTask()

		expect(mockOfflineSync.sync).toHaveBeenCalledTimes(1)
		expect(mockOfflineSync.sync).toHaveBeenCalledWith({ background: true })

		const cameraOrder = mockCameraUpload.sync.mock.invocationCallOrder[0] as number
		const offlineOrder = mockOfflineSync.sync.mock.invocationCallOrder[0] as number

		expect(cameraOrder).toBeLessThan(offlineOrder)
	})

	it("does NOT run the offline pass when the setting is off/absent", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(null)

		await runTask()

		expect(mockOfflineSync.sync).not.toHaveBeenCalled()
	})

	it("does NOT run the offline pass when not authed, even with the setting enabled", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: false })
		mockSecureStoreGet.mockResolvedValue(true)

		await runTask()

		expect(mockOfflineSync.sync).not.toHaveBeenCalled()
	})

	it("skips the offline pass when the camera phase consumed the run budget (min-remaining gate)", async () => {
		vi.useFakeTimers()

		try {
			mockSetup.setup.mockResolvedValue({ isAuthed: true })
			mockSecureStoreGet.mockResolvedValue(true)
			mockCameraUpload.sync.mockImplementation(async () => {
				// Camera phase eats almost the whole budget (fake clock — Date.now advances).
				vi.advanceTimersByTime(BACKGROUND_RUN_BUDGET_MS - 5_000)

				return { success: true }
			})

			await runTask()

			expect(mockOfflineSync.sync).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	// ── Offline-notes phase ───────────────────────────────────────────────────
	// Marking a note IS the opt-in, so this phase is deliberately NOT behind the offline-FILES
	// setting. For a user who never opens the app while online, the background run is the only
	// trigger that ever refreshes their marked bodies.

	it("runs the offline-notes pass after camera upload even when the offline-FILES setting is off", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(null)

		await runTask()

		expect(mockOfflineSync.sync).not.toHaveBeenCalled()
		expect(mockNotesOffline.sync).toHaveBeenCalledTimes(1)
		expect(mockNotesOffline.sync).toHaveBeenCalledWith({ background: true })
	})

	it("runs the offline-notes pass AFTER the camera phase", async () => {
		// Sequencing is load-bearing, not incidental. The notes pass takes no deadline and its plan
		// re-fetches every marked note whose cached body is MISSING (not only those edited since the
		// last pass), which after a cache eviction is the whole marked set — ahead of the camera phase
		// it could consume the entire window and starve photo backup, the primary job. Behind it, the
		// worst case is that its own refresh waits for the next fire.
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(null)

		await runTask()

		const cameraOrder = mockCameraUpload.sync.mock.invocationCallOrder[0] as number
		const notesOrder = mockNotesOffline.sync.mock.invocationCallOrder[0] as number

		expect(cameraOrder).toBeLessThan(notesOrder)
	})

	it("runs the offline-notes pass AFTER the offline-files pass when both are active", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(true)

		await runTask()

		const offlineOrder = mockOfflineSync.sync.mock.invocationCallOrder[0] as number
		const notesOrder = mockNotesOffline.sync.mock.invocationCallOrder[0] as number

		expect(offlineOrder).toBeLessThan(notesOrder)
	})

	it("does NOT run the offline-notes pass when not authed", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: false })

		await runTask()

		expect(mockNotesOffline.sync).not.toHaveBeenCalled()
	})

	it("skips the offline-notes pass when the earlier phases consumed the run budget", async () => {
		vi.useFakeTimers()

		try {
			mockSetup.setup.mockResolvedValue({ isAuthed: true })
			mockCameraUpload.sync.mockImplementation(async () => {
				vi.advanceTimersByTime(BACKGROUND_RUN_BUDGET_MS - 1_000)

				return { success: true }
			})

			await runTask()

			expect(mockNotesOffline.sync).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	// The notes phase is cheaper than the files phase, so its floor is lower — a budget tail that is
	// too short for offline FILES can still refresh note bodies.
	it("still runs the offline-notes pass in a budget tail too short for the offline-files pass", async () => {
		vi.useFakeTimers()

		try {
			mockSetup.setup.mockResolvedValue({ isAuthed: true })
			mockSecureStoreGet.mockResolvedValue(true)
			mockCameraUpload.sync.mockImplementation(async () => {
				vi.advanceTimersByTime(BACKGROUND_RUN_BUDGET_MS - 10_000)

				return { success: true }
			})

			await runTask()

			expect(mockOfflineSync.sync).not.toHaveBeenCalled()
			expect(mockNotesOffline.sync).toHaveBeenCalledTimes(1)
		} finally {
			vi.useRealTimers()
		}
	})

	it("flushes the query persister after the offline-notes phase", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })

		await runTask()

		const notesOrder = mockNotesOffline.sync.mock.invocationCallOrder[0] as number
		const flushOrder = mockKvFlushNow.mock.invocationCallOrder[0] as number

		expect(notesOrder).toBeLessThan(flushOrder)
	})

	// The breadcrumb is the only field-diagnosable trace a headless run leaves — release builds no-op
	// console.* and both OS schedulers discard the returned result. A phase that can never be observed
	// in it cannot be diagnosed at all.
	it("records phase 'notesOffline' when the run is cancelled during that phase", async () => {
		;(Platform as { OS: string }).OS = "ios"
		mockSetup.setup.mockResolvedValue({ isAuthed: true })

		let expirationCallback: (() => void) | null = null

		mockBackgroundTask.addExpirationListener.mockImplementation((cb: () => void) => {
			expirationCallback = cb

			return { remove: mockRemoveListener }
		})

		mockNotesOffline.sync.mockImplementation(async () => {
			expirationCallback?.()
		})

		await runTask()

		expect(mockRunLogAppend).toHaveBeenCalledWith(expect.objectContaining({ phase: "notesOffline", cancelled: true }))
	})

	it("records phase 'done' when the notes phase completes normally", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })

		await runTask()

		expect(mockRunLogAppend).toHaveBeenCalledWith(expect.objectContaining({ phase: "done", result: "success" }))
	})

	// notesOffline.sync() is awaited un-wrapped, so the whole run leans on its never-rejects contract.
	it("a rejecting notes pass would fail the run — pinning the contract the task depends on", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockNotesOffline.sync.mockRejectedValue(new Error("boom"))

		const result = await runTask()

		expect(result).toBe(mockBackgroundTask.BackgroundTaskResult.Failed)
	})

	it("the run-budget deadline cancels only the current phase's engine (camera: background pass only)", async () => {
		vi.useFakeTimers()

		try {
			mockSetup.setup.mockResolvedValue({ isAuthed: true })

			let releaseSync!: () => void

			mockCameraUpload.sync.mockImplementation(
				() =>
					new Promise<{ success: boolean }>(resolve => {
						releaseSync = () => resolve({ success: true })
					})
			)

			const taskPromise = runTask()

			// Let the task reach the hanging camera sync, then blow the budget.
			await vi.advanceTimersByTimeAsync(BACKGROUND_RUN_BUDGET_MS + 1_000)

			// The camera engine may be serving a foreground pass by now: only a background pass is aborted,
			// and the offline engines, which this run has not reached, are left alone.
			expect(mockCameraUpload.cancelBackground).toHaveBeenCalledTimes(1)
			expect(mockCameraUpload.cancel).not.toHaveBeenCalled()
			expect(mockOfflineSync.cancelBackground).not.toHaveBeenCalled()
			expect(mockNotesOffline.cancelBackground).not.toHaveBeenCalled()

			releaseSync()

			await taskPromise
		} finally {
			vi.useRealTimers()
		}
	})

	it("an iOS expiration after the run ended cancels nothing (the user may have foreground passes running)", async () => {
		;(Platform as { OS: string }).OS = "ios"
		mockSetup.setup.mockResolvedValue({ isAuthed: false })

		let expirationCallback: (() => void) | null = null

		mockBackgroundTask.addExpirationListener.mockImplementation((cb: () => void) => {
			expirationCallback = cb

			return { remove: mockRemoveListener }
		})

		await runTask()

		expect(expirationCallback).not.toBeNull()

		// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
		expirationCallback!()

		expect(mockCameraUpload.cancel).not.toHaveBeenCalled()
		expect(mockCameraUpload.cancelBackground).not.toHaveBeenCalled()
		expect(mockOfflineSync.cancelBackground).not.toHaveBeenCalled()
		expect(mockNotesOffline.cancelBackground).not.toHaveBeenCalled()
	})

	it("an iOS expiration during the offline-notes phase cancels only the notes engine", async () => {
		;(Platform as { OS: string }).OS = "ios"
		mockSetup.setup.mockResolvedValue({ isAuthed: true })

		let expirationCallback: (() => void) | null = null

		mockBackgroundTask.addExpirationListener.mockImplementation((cb: () => void) => {
			expirationCallback = cb

			return { remove: mockRemoveListener }
		})

		mockNotesOffline.sync.mockImplementation(async () => {
			expirationCallback?.()
		})

		await runTask()

		expect(mockNotesOffline.cancelBackground).toHaveBeenCalledTimes(1)
		expect(mockCameraUpload.cancelBackground).not.toHaveBeenCalled()
		expect(mockOfflineSync.cancelBackground).not.toHaveBeenCalled()
	})

	it("an expiration during the offline-FILES phase prevents the notes phase from STARTING", async () => {
		// The symmetric seam one phase later, and the last unpinned one. Structurally identical to the
		// camera seam above, but worth its own test because notes is the phase with no successor to
		// notice it was skipped — a regression here is invisible in the breadcrumb except as a phase
		// that never advances past "offline".
		;(Platform as { OS: string }).OS = "ios"
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(true)

		let expirationCallback: (() => void) | null = null

		mockBackgroundTask.addExpirationListener.mockImplementation((cb: () => void) => {
			expirationCallback = cb

			return { remove: mockRemoveListener }
		})

		mockOfflineSync.sync.mockImplementation(async () => {
			expirationCallback?.()
		})

		await runTask()

		expect(mockOfflineSync.sync).toHaveBeenCalledTimes(1)
		expect(mockNotesOffline.sync).not.toHaveBeenCalled()
		expect(mockRunLogAppend).toHaveBeenCalledWith(expect.objectContaining({ phase: "offline", cancelled: true }))
	})

	it("an expiration during the camera phase prevents the LATER phases from STARTING (cancel() swaps in a fresh AbortController)", async () => {
		// Both engines' cancel() abort the CURRENT controller and immediately swap in a
		// fresh one for the next run — so a cancel landing between phases aborts nothing.
		// Without a run-local cancelled flag, an iOS expiration at t=30s would leave
		// remaining = 90s > the 15s gate and the offline pass would start un-aborted
		// AFTER the OS said stop.
		;(Platform as { OS: string }).OS = "ios"
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(true)

		let expirationCallback: (() => void) | null = null

		mockBackgroundTask.addExpirationListener.mockImplementation((cb: () => void) => {
			expirationCallback = cb

			return { remove: mockRemoveListener }
		})

		mockCameraUpload.sync.mockImplementation(async () => {
			expirationCallback?.()

			return { success: true }
		})

		await runTask()

		expect(mockCameraUpload.cancelBackground).toHaveBeenCalledTimes(1)
		expect(mockOfflineSync.cancelBackground).not.toHaveBeenCalled()
		expect(mockOfflineSync.sync).not.toHaveBeenCalled()
		// Both remaining phases, not just the next one — the run-local flag gates every one of them.
		expect(mockNotesOffline.sync).not.toHaveBeenCalled()
	})

	it("an expiration during setup prevents the camera phase from STARTING", async () => {
		;(Platform as { OS: string }).OS = "ios"
		mockSecureStoreGet.mockResolvedValue(true)

		let expirationCallback: (() => void) | null = null

		mockBackgroundTask.addExpirationListener.mockImplementation((cb: () => void) => {
			expirationCallback = cb

			return { remove: mockRemoveListener }
		})

		mockSetup.setup.mockImplementation(async () => {
			expirationCallback?.()

			return { isAuthed: true }
		})

		await runTask()

		expect(mockCameraUpload.sync).not.toHaveBeenCalled()
		expect(mockOfflineSync.sync).not.toHaveBeenCalled()
	})
})

describe("hardening — persist-before-suspend flushes", () => {
	// Query-cache writes (e.g. driveItemsQueryUpdate) still debounce through QueryPersisterKv, which normally
	// flushes on the AppState "background" transition — never fired in a headless task run (the app
	// is ALREADY backgrounded). The OS may suspend the process the moment the task callback returns,
	// so the task must flush the query persister and AWAIT the write landing. (The camera-upload
	// ledger writes through synchronously now, so it needs no flush.)
	it("flushes the query persister after the sync phases (healthy authed run)", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(true)

		await runTask()

		expect(mockKvFlushNow).toHaveBeenCalledTimes(1)

		const cameraOrder = mockCameraUpload.sync.mock.invocationCallOrder[0] as number
		const offlineOrder = mockOfflineSync.sync.mock.invocationCallOrder[0] as number
		const kvFlushOrder = mockKvFlushNow.mock.invocationCallOrder[0] as number

		expect(kvFlushOrder).toBeGreaterThan(cameraOrder)
		expect(kvFlushOrder).toBeGreaterThan(offlineOrder)
	})

	it("flushes the query persister on the unauthed early return too (defers cover every exit path)", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: false })

		await runTask()

		expect(mockKvFlushNow).toHaveBeenCalledTimes(1)
	})

	it("writes exactly one run-log breadcrumb per run, after the phases (healthy authed run)", async () => {
		// Release builds no-op console.* and BOTH OS schedulers
		// discard the returned result (expo-background-task always reports success to the
		// OS) — the persisted breadcrumb is the only field-diagnosable trace of a run.
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(true)

		await runTask()

		expect(mockRunLogAppend).toHaveBeenCalledTimes(1)
		expect(mockRunLogAppend).toHaveBeenCalledWith(
			expect.objectContaining({
				v: 1,
				phase: "done",
				cancelled: false,
				result: "success"
			})
		)

		const offlineOrder = mockOfflineSync.sync.mock.invocationCallOrder[0] as number
		const appendOrder = mockRunLogAppend.mock.invocationCallOrder[0] as number

		expect(appendOrder).toBeGreaterThan(offlineOrder)
	})

	it("breadcrumb for an unauthed run records phase 'setup' with result 'success'", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: false })

		await runTask()

		expect(mockRunLogAppend).toHaveBeenCalledTimes(1)
		expect(mockRunLogAppend).toHaveBeenCalledWith(
			expect.objectContaining({
				phase: "setup",
				cancelled: false,
				result: "success"
			})
		)
	})

	it("breadcrumb for a setup failure records result 'failed' with the error message", async () => {
		mockSetup.setup.mockRejectedValue(new Error("sqlite open failed"))

		const result = await runTask()

		expect(result).toBe(mockBackgroundTask.BackgroundTaskResult.Failed)
		expect(mockRunLogAppend).toHaveBeenCalledTimes(1)
		expect(mockRunLogAppend).toHaveBeenCalledWith(
			expect.objectContaining({
				phase: "setup",
				result: "failed",
				errorMessage: "sqlite open failed"
			})
		)
	})

	it("a swallowed camera-phase failure records result 'failed' and returns Failed (not Success)", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		// cameraUpload.sync never rejects — it surfaces the swallowed failure via its result.
		mockCameraUpload.sync.mockResolvedValue({ success: false, error: new Error("listing exploded") })

		const result = await runTask()

		// Pre-fix this returned Success and recorded "success" — blinding field diagnosis of the camera half.
		// (The run still progresses past the camera phase — a camera failure flags the outcome but doesn't
		// halt the offline check — so phase reaches "done"; the failure rides the result/errorMessage.)
		expect(result).toBe(mockBackgroundTask.BackgroundTaskResult.Failed)
		expect(mockRunLogAppend).toHaveBeenCalledWith(
			expect.objectContaining({
				result: "failed",
				errorMessage: "listing exploded"
			})
		)
	})

	it("breadcrumb for an expiration during the camera phase records phase 'camera' + cancelled", async () => {
		;(Platform as { OS: string }).OS = "ios"
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(true)

		let expirationCallback: (() => void) | null = null

		mockBackgroundTask.addExpirationListener.mockImplementation((cb: () => void) => {
			expirationCallback = cb

			return { remove: mockRemoveListener }
		})

		mockCameraUpload.sync.mockImplementation(async () => {
			expirationCallback?.()

			return { success: true }
		})

		await runTask()

		expect(mockRunLogAppend).toHaveBeenCalledWith(
			expect.objectContaining({
				phase: "camera",
				cancelled: true,
				result: "success"
			})
		)
	})

	it("a throwing engine cancel cannot escape the expiration callback or break the run", async () => {
		;(Platform as { OS: string }).OS = "ios"
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(true)
		mockCameraUpload.cancelBackground.mockImplementationOnce(() => {
			throw new Error("cancel boom")
		})

		let expirationCallback: (() => void) | null = null

		mockBackgroundTask.addExpirationListener.mockImplementation((cb: () => void) => {
			expirationCallback = cb

			return { remove: mockRemoveListener }
		})

		// Fire the expiration mid-camera-phase → cancelRun → cancelBackgroundWork, where the cancel throws.
		mockCameraUpload.sync.mockImplementation(async () => {
			expect(() => expirationCallback?.()).not.toThrow()

			return { success: true }
		})

		await expect(runTask()).resolves.toBe(mockBackgroundTask.BackgroundTaskResult.Success)

		expect(mockCameraUpload.cancelBackground).toHaveBeenCalled()
		// The run-local flag still stops the later phases.
		expect(mockOfflineSync.sync).not.toHaveBeenCalled()
		expect(mockRunLogAppend).toHaveBeenCalledWith(expect.objectContaining({ phase: "camera", cancelled: true }))
	})

	it("a breadcrumb write failure never flips a healthy run's result", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockRunLogAppend.mockRejectedValue(new Error("kv write failed"))

		const result = await runTask()

		expect(result).toBe(mockBackgroundTask.BackgroundTaskResult.Success)
	})

	it("does not report completion until the flush promises settle (the OS may suspend immediately after)", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })

		let releaseFlush!: () => void

		mockKvFlushNow.mockImplementation(
			() =>
				new Promise<undefined>(resolve => {
					releaseFlush = () => resolve(undefined)
				})
		)

		let settled = false

		const taskPromise = runTask().then(result => {
			settled = true

			return result
		})

		// Drain the task body's await chain (real timers; two macrotask hops flush all
		// intermediate microtasks) — the task must still be parked on the flush.
		await new Promise<void>(resolve => {
			setTimeout(resolve, 0)
		})
		await new Promise<void>(resolve => {
			setTimeout(resolve, 0)
		})

		expect(settled).toBe(false)

		releaseFlush()

		const result = await taskPromise

		expect(settled).toBe(true)
		expect(result).toBe(mockBackgroundTask.BackgroundTaskResult.Success)
	})
})

describe("hardening — media-triggered runs and overlap", () => {
	it("a media-triggered run uploads the camera roll and skips the offline phases", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(true)
		vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)

		await expect(runTask()).resolves.toBe(mockBackgroundTask.BackgroundTaskResult.Success)

		expect(mockCameraUpload.sync).toHaveBeenCalledTimes(1)
		// Bypasses the coalescing window: the pass that just completed could not have seen the new photo.
		expect(mockCameraUpload.sync).toHaveBeenCalledWith(expect.objectContaining({ background: true, manual: true }))
		expect(mockOfflineSync.sync).not.toHaveBeenCalled()
		expect(mockNotesOffline.sync).not.toHaveBeenCalled()
		expect(mockRunLogAppend).toHaveBeenCalledWith(expect.objectContaining({ phase: "done", result: "success", trigger: "media" }))
	})

	it("a scheduled run records no trigger", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })

		await runTask()

		expect(mockCameraUpload.sync).toHaveBeenCalledWith(expect.objectContaining({ manual: false }))

		expect(mockRunLogAppend).toHaveBeenCalledWith(expect.objectContaining({ trigger: undefined }))
	})

	it("a run started while another is active returns at once without touching the engines", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })

		let releaseCamera: () => void = () => {}

		mockCameraUpload.sync.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					releaseCamera = () => resolve({ success: true })
				})
		)

		const first = runTask()

		await vi.waitFor(() => expect(mockCameraUpload.sync).toHaveBeenCalledTimes(1))

		vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)

		await expect(runTask()).resolves.toBe(mockBackgroundTask.BackgroundTaskResult.Success)

		// The overlapping run neither started a second sync nor cancelled the first run's engines...
		expect(mockCameraUpload.sync).toHaveBeenCalledTimes(1)
		// ...and asked for a filtered follow-up, since the active run's listing may predate its change.
		expect(requestMediaFollowUp).toHaveBeenCalledTimes(1)
		expect(mockCameraUpload.cancel).not.toHaveBeenCalled()
		expect(consumeMediaTrigger).toHaveBeenCalledTimes(2)

		releaseCamera()

		await expect(first).resolves.toBe(mockBackgroundTask.BackgroundTaskResult.Success)
		expect(mockRunLogAppend).toHaveBeenCalledTimes(1)
	})

	it("a scheduled run arriving during a media run waits for it, then runs every phase", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(true)

		let releaseCamera: () => void = () => {}

		mockCameraUpload.sync.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					releaseCamera = () => resolve({ success: true })
				})
		)

		vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)

		const media = runTask()

		await vi.waitFor(() => expect(mockCameraUpload.sync).toHaveBeenCalledTimes(1))

		const scheduled = runTask()

		// Waiting, not running: no second camera pass, and nothing cancelled the media run.
		await Promise.resolve()
		expect(mockCameraUpload.sync).toHaveBeenCalledTimes(1)
		expect(mockCameraUpload.cancel).not.toHaveBeenCalled()

		releaseCamera()

		await expect(media).resolves.toBe(mockBackgroundTask.BackgroundTaskResult.Success)
		await expect(scheduled).resolves.toBe(mockBackgroundTask.BackgroundTaskResult.Success)

		expect(mockCameraUpload.sync).toHaveBeenCalledTimes(2)
		expect(mockOfflineSync.sync).toHaveBeenCalledTimes(1)
		expect(mockNotesOffline.sync).toHaveBeenCalledTimes(1)

		const mediaLogOrder = mockRunLogAppend.mock.invocationCallOrder[0] as number
		const offlineOrder = mockOfflineSync.sync.mock.invocationCallOrder[0] as number

		expect(mediaLogOrder).toBeLessThan(offlineOrder)
	})

	it("a run that never settles stops blocking later runs once it is stale", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })

		const realNow = Date.now()
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(realNow)

		// The first run hangs on a camera pass that ignores its abort.
		mockCameraUpload.sync.mockImplementationOnce(() => new Promise(() => {}))

		void runTask()

		await vi.waitFor(() => expect(mockCameraUpload.sync).toHaveBeenCalledTimes(1))

		// Well past twice the run budget: the hung run no longer counts as active.
		nowSpy.mockReturnValue(realNow + 3 * BACKGROUND_RUN_BUDGET_MS)
		vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)

		const next = runTask()

		await vi.waitFor(() => expect(mockCameraUpload.sync).toHaveBeenCalledTimes(2))

		nowSpy.mockRestore()

		await expect(next).resolves.toBe(mockBackgroundTask.BackgroundTaskResult.Success)
	})

	it("asks for a follow-up run when the camera phase stopped with uploads left", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockCameraUpload.sync.mockResolvedValueOnce({ success: true, uploaded: 40, incomplete: true })

		await runTask()

		expect(requestBacklogFollowUp).toHaveBeenCalledTimes(1)
	})

	it("asks for a follow-up after an unplug stop that settled nothing", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		// What cameraUpload.sync() reports for an "only while charging" pass stopped before its first upload.
		mockCameraUpload.sync.mockResolvedValueOnce({ success: true, uploaded: 0, incomplete: true })

		await runTask()

		expect(requestBacklogFollowUp).toHaveBeenCalledTimes(1)
	})

	it("asks for a follow-up after an off-power skip, so Android resumes on charge", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockCameraUpload.sync.mockResolvedValueOnce({ success: true, uploaded: 0, skipped: "notCharging" })

		await runTask()

		expect(requestBacklogFollowUp).toHaveBeenCalledTimes(1)
	})

	it("does not count a media run that leaving power stopped toward the back-off", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)
		mockCameraUpload.sync.mockResolvedValueOnce({ success: true, uploaded: 0, incomplete: true, stoppedOffPower: true })

		await runTask()

		expect(recordMediaRunOutcome).not.toHaveBeenCalled()
	})

	it("asks for no follow-up when the camera phase finished its work", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockCameraUpload.sync.mockResolvedValueOnce({ success: true, uploaded: 3, incomplete: false })

		await runTask()

		expect(requestBacklogFollowUp).not.toHaveBeenCalled()
	})

	it("a run that finds the app logged out counts as idle for the back-off, without disabling the trigger", async () => {
		// Auth comes from secure storage, where a failed read also reads as logged out: disabling the trigger
		// on that would leave a logged-in user without it until they open the app.
		mockSetup.setup.mockResolvedValue({ isAuthed: false })
		vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)

		await runTask()

		expect(disableMediaTrigger).not.toHaveBeenCalled()
		expect(recordMediaRunOutcome).toHaveBeenCalledWith({ uploaded: false, mediaTriggered: true })
		expect(mockCameraUpload.sync).not.toHaveBeenCalled()
	})

	it("a media run whose setup throws counts as idle for the back-off", async () => {
		// Otherwise a headless start that fails every time keeps the re-arm at its minimum, booting the app
		// for nothing on every image change.
		vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)
		mockSetup.setup.mockRejectedValueOnce(new Error("setup broke"))

		await runTask()

		expect(recordMediaRunOutcome).toHaveBeenCalledTimes(1)
		expect(recordMediaRunOutcome).toHaveBeenCalledWith({ uploaded: false, mediaTriggered: true })
	})

	it("a media run cancelled before its camera phase counts as idle for the back-off", async () => {
		vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)
		mockSetup.setup.mockImplementationOnce(async () => {
			// The expiration (iOS, set in beforeEach) lands while the app is still starting up.
			mockBackgroundTask.addExpirationListener.mock.calls.at(-1)?.[0]()

			return { isAuthed: true }
		})

		await runTask()

		expect(mockCameraUpload.sync).not.toHaveBeenCalled()
		expect(recordMediaRunOutcome).toHaveBeenCalledTimes(1)
		expect(recordMediaRunOutcome).toHaveBeenCalledWith({ uploaded: false, mediaTriggered: true })
	})

	it("reports a run's outcome once, whichever way it ends", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)
		mockCameraUpload.sync.mockResolvedValueOnce({ success: true, uploaded: 2 })

		await runTask()

		expect(recordMediaRunOutcome).toHaveBeenCalledTimes(1)
		expect(recordMediaRunOutcome).toHaveBeenCalledWith({ uploaded: true, mediaTriggered: true })

		vi.mocked(recordMediaRunOutcome).mockClear()
		mockSetup.setup.mockResolvedValue({ isAuthed: false })
		vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)

		await runTask()

		expect(recordMediaRunOutcome).toHaveBeenCalledTimes(1)
	})

	it("a camera skip that passes on its own does not count toward the back-off", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })

		for (const skipped of ["alreadySyncing", "offline", "cellularBlocked", "lowPower"] as const) {
			vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)
			mockCameraUpload.sync.mockResolvedValueOnce({ success: true, uploaded: 0, skipped })

			await runTask()
		}

		expect(recordMediaRunOutcome).not.toHaveBeenCalled()
	})

	it("an off-power skip (only while charging) does not count toward the back-off", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)
		mockCameraUpload.sync.mockResolvedValueOnce({ success: true, uploaded: 0, skipped: "notCharging" })

		await runTask()

		expect(recordMediaRunOutcome).not.toHaveBeenCalled()
	})

	it("a persistent camera skip counts as an idle media run", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)
		mockCameraUpload.sync.mockResolvedValueOnce({ success: true, uploaded: 0, skipped: "noPermissions" })

		await runTask()

		expect(recordMediaRunOutcome).toHaveBeenCalledWith({ uploaded: false, mediaTriggered: true })
	})

	it("reports the camera phase's outcome for the trigger's back-off", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		vi.mocked(consumeMediaTrigger).mockReturnValueOnce(true)
		mockCameraUpload.sync.mockResolvedValueOnce({ success: true, uploaded: 0 })

		await runTask()

		expect(recordMediaRunOutcome).toHaveBeenCalledWith({ uploaded: false, mediaTriggered: true })

		mockCameraUpload.sync.mockResolvedValueOnce({ success: true, uploaded: 2 })

		await runTask()

		expect(recordMediaRunOutcome).toHaveBeenLastCalledWith({ uploaded: true, mediaTriggered: false })
	})

	it("an offline phase that rejects before any cancel still fails the run", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(true)
		mockOfflineSync.sync.mockRejectedValueOnce(new Error("offline pass broke"))

		await expect(runTask()).resolves.toBe(mockBackgroundTask.BackgroundTaskResult.Failed)
	})

	it("the deadline gives an aborted pass of the run's own a grace period to unwind", async () => {
		vi.useFakeTimers()

		try {
			mockSetup.setup.mockResolvedValue({ isAuthed: true })
			mockSecureStoreGet.mockResolvedValue(true)

			// The run's own background offline pass: aborted at the deadline, it needs a moment to unwind.
			let unwound = false

			mockOfflineSync.sync.mockImplementationOnce(
				() =>
					new Promise<undefined>(resolve => {
						mockOfflineSync.cancelBackground.mockImplementationOnce(() => {
							setTimeout(() => {
								unwound = true
								resolve(undefined)
							}, 1_000)
						})
					})
			)

			let unwoundAtFlush: boolean | null = null

			mockKvFlushNow.mockImplementationOnce(async () => {
				unwoundAtFlush = unwound
			})

			const task = runTask()

			await vi.advanceTimersByTimeAsync(BACKGROUND_RUN_BUDGET_MS + CANCEL_GRACE_MS + 1_000)
			await task

			// The flush ran after the pass had unwound, not while it was still writing.
			expect(unwoundAtFlush).toBe(true)
		} finally {
			vi.useRealTimers()
		}
	})

	it("the deadline stops the run waiting on an offline pass the user started (which it must not abort)", async () => {
		vi.useFakeTimers()

		try {
			mockSetup.setup.mockResolvedValue({ isAuthed: true })
			mockSecureStoreGet.mockResolvedValue(true)
			// The phase joined the user's pass, which outlasts the run budget by far.
			mockOfflineSync.sync.mockImplementationOnce(() => new Promise<undefined>(() => {}))

			let settled = false
			const task = runTask().then(result => {
				settled = true

				return result
			})

			await vi.advanceTimersByTimeAsync(BACKGROUND_RUN_BUDGET_MS + CANCEL_GRACE_MS + 1_000)

			expect(settled).toBe(true)
			// It stopped waiting; the user's pass was left alone (cancelBackground only aborts background passes).
			expect(mockOfflineSync.cancelBackground).toHaveBeenCalledTimes(1)
			expect(mockOfflineSync.cancel).not.toHaveBeenCalled()
			expect(mockNotesOffline.sync).not.toHaveBeenCalled()

			await task
		} finally {
			vi.useRealTimers()
		}
	})

	it("a failing media-trigger read degrades to a scheduled run instead of failing it", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockSecureStoreGet.mockResolvedValue(true)
		vi.mocked(consumeMediaTrigger).mockImplementationOnce(() => {
			throw new Error("react context lost")
		})

		await expect(runTask()).resolves.toBe(mockBackgroundTask.BackgroundTaskResult.Success)

		expect(mockCameraUpload.sync).toHaveBeenCalledWith(expect.objectContaining({ manual: false }))
		expect(mockOfflineSync.sync).toHaveBeenCalledTimes(1)
	})

	it("releases the guard after a failed run so the next run executes", async () => {
		mockSetup.setup.mockRejectedValueOnce(new Error("setup broke"))

		await expect(runTask()).resolves.toBe(mockBackgroundTask.BackgroundTaskResult.Failed)

		mockSetup.setup.mockResolvedValue({ isAuthed: true })

		await runTask()

		expect(mockCameraUpload.sync).toHaveBeenCalledTimes(1)
	})
})
