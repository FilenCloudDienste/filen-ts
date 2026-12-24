import { describe, it, expect, beforeEach, vi } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

// ─── Hoisted mock state ───────────────────────────────────────────────────────
// vi.mock factories are hoisted to the top of the file by Vitest, so any variable
// they reference must be created via vi.hoisted (which also runs before vi.mock).
const { mockTaskManager, mockBackgroundTask, mockRemoveListener, mockSetup, mockCameraUpload, capturedTaskCallback } = vi.hoisted(() => {
	const mockRemoveListener = vi.fn()
	const capturedTaskCallback: { fn: ((data: unknown) => Promise<unknown>) | null } = { fn: null }

	const mockTaskManager = {
		defineTask: vi.fn((_name: string, fn: (data: unknown) => Promise<unknown>) => {
			capturedTaskCallback.fn = fn
		}),
		isTaskRegisteredAsync: vi.fn().mockResolvedValue(false),
		getTaskOptionsAsync: vi.fn().mockResolvedValue(null)
	}

	const mockBackgroundTask = {
		BackgroundTaskStatus: { Restricted: 1, Available: 2 },
		BackgroundTaskResult: { Success: 1, Failed: 2 },
		getStatusAsync: vi.fn().mockResolvedValue(2),
		registerTaskAsync: vi.fn().mockResolvedValue(undefined),
		unregisterTaskAsync: vi.fn().mockResolvedValue(undefined),
		addExpirationListener: vi.fn().mockReturnValue({ remove: mockRemoveListener })
	}

	const mockSetup = { setup: vi.fn().mockResolvedValue({ isAuthed: false }) }

	const mockCameraUpload = {
		cancel: vi.fn(),
		cancelBackground: vi.fn(),
		sync: vi.fn().mockResolvedValue(undefined),
		getConfig: vi.fn(async () => ({}))
	}

	return { mockTaskManager, mockBackgroundTask, mockRemoveListener, mockSetup, mockCameraUpload, capturedTaskCallback }
})

// ─── Module mocks ─────────────────────────────────────────────────────────────

vi.mock("expo-task-manager", () => mockTaskManager)

vi.mock("expo-background-task", () => mockBackgroundTask)

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

vi.mock("@/lib/setup", () => ({ default: mockSetup }))

vi.mock("@/features/cameraUpload/cameraUpload", () => ({ default: mockCameraUpload }))

// backgroundTask.ts gained the budgeted offline phase: mock its three new
// imports so this suite's import graph stays cut at the same boundary as before. The
// offline branch's behavior is pinned in backgroundTaskHardening.test.ts — these mocks
// only keep the module loadable; the default (setting absent → null) keeps every
// existing assertion's flow identical (offline phase skipped).
vi.mock("@/features/offline/offlineSync", () => ({
	default: {
		sync: vi.fn(async () => undefined),
		cancel: vi.fn(),
		cancelBackground: vi.fn()
	}
}))

// Same boundary-cut rationale for the offline-NOTES phase: notesOffline reaches SQLite and the SDK,
// and a resolved no-op sync keeps every existing assertion's flow identical.
vi.mock("@/features/notes/notesOffline", () => ({
	default: {
		sync: vi.fn(async () => undefined),
		cancel: vi.fn(),
		cancelBackground: vi.fn()
	}
}))

vi.mock("@/lib/secureStore", () => ({
	default: {
		get: vi.fn(async () => null)
	}
}))

vi.mock("@/features/offline/offlineHelpers", () => ({
	OFFLINE_BACKGROUND_SYNC_SECURE_STORE_KEY: "offlineBackgroundSync"
}))

// The persist-before-suspend flush defer means the module imports the query persister. Same
// boundary-cut rationale as above: a resolved no-op flush keeps every existing assertion's flow
// identical, and the flush behavior itself is pinned in backgroundTaskHardening.test.ts.
vi.mock("@/queries/client", () => ({
	queryClientPersisterKv: {
		flushNow: vi.fn(async () => undefined)
	}
}))

vi.mock("@/features/drive/socketCreateBatcher", () => ({ default: { flushNow: vi.fn() } }))

vi.mock("@/features/cameraUpload/backgroundRunLog", () => ({
	default: {
		append: vi.fn(async () => undefined)
	}
}))

// ─── Static import of module under test ──────────────────────────────────────
// Must be a static import so the module-level defineTask call is intercepted by
// mockTaskManager.defineTask, which captures the callback into capturedTaskCallback.
import {
	registerBackgroundSync,
	unregisterBackgroundSync,
	BACKGROUND_RUN_BUDGET_MS,
	CAMERA_PHASE_RESERVE_MS
} from "@/features/cameraUpload/backgroundTask"
import { AppState, Platform } from "react-native"
import backgroundRunLog from "@/features/cameraUpload/backgroundRunLog"
import socketCreateBatcher from "@/features/drive/socketCreateBatcher"
import { queryClientPersisterKv } from "@/queries/client"
import { enableMediaTrigger, disableMediaTrigger } from "@/modules/filen-media-trigger"

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Simulate the OS invoking the background task by calling the captured defineTask callback. */
async function runTask(): Promise<unknown> {
	if (!capturedTaskCallback.fn) {
		throw new Error("TaskManager.defineTask callback was never captured — did the module load?")
	}
	return capturedTaskCallback.fn({})
}

// ─────────────────────────────────────────────────────────────────────────────
// Suite
// ─────────────────────────────────────────────────────────────────────────────

beforeEach(() => {
	vi.clearAllMocks()
	// Restore default return values cleared by clearAllMocks
	mockBackgroundTask.getStatusAsync.mockResolvedValue(mockBackgroundTask.BackgroundTaskStatus.Available)
	mockBackgroundTask.registerTaskAsync.mockResolvedValue(undefined)
	mockBackgroundTask.unregisterTaskAsync.mockResolvedValue(undefined)
	mockBackgroundTask.addExpirationListener.mockReturnValue({ remove: mockRemoveListener })
	mockTaskManager.isTaskRegisteredAsync.mockResolvedValue(false)
	mockTaskManager.getTaskOptionsAsync.mockResolvedValue(null)
	mockSetup.setup.mockResolvedValue({ isAuthed: false })
	mockCameraUpload.sync.mockResolvedValue({ success: true })
	;(Platform as { OS: string }).OS = "ios"
	AppState.currentState = "active"
})

// ─── registerBackgroundSync ───────────────────────────────────────────────────

describe("registerBackgroundSync", () => {
	it("registers the task when status equals BackgroundTaskStatus.Available", async () => {
		mockBackgroundTask.getStatusAsync.mockResolvedValue(mockBackgroundTask.BackgroundTaskStatus.Available)

		await registerBackgroundSync({ mediaTrigger: null })

		expect(mockBackgroundTask.registerTaskAsync).toHaveBeenCalledWith("filen-camera-upload-sync", { minimumInterval: 180 })
	})

	it("skips registration when status is Restricted", async () => {
		mockBackgroundTask.getStatusAsync.mockResolvedValue(mockBackgroundTask.BackgroundTaskStatus.Restricted)

		await registerBackgroundSync({ mediaTrigger: null })

		expect(mockBackgroundTask.registerTaskAsync).not.toHaveBeenCalled()
	})

	it("does not throw when getStatusAsync rejects, and does not register the task", async () => {
		mockBackgroundTask.getStatusAsync.mockRejectedValue(new Error("unavailable"))

		await expect(registerBackgroundSync({ mediaTrigger: null })).resolves.toBeUndefined()
		expect(mockBackgroundTask.registerTaskAsync).not.toHaveBeenCalled()
	})

	it("does not throw when registerTaskAsync rejects, and registerTaskAsync was actually called", async () => {
		mockBackgroundTask.getStatusAsync.mockResolvedValue(mockBackgroundTask.BackgroundTaskStatus.Available)
		mockBackgroundTask.registerTaskAsync.mockRejectedValue(new Error("register failed"))

		await expect(registerBackgroundSync({ mediaTrigger: null })).resolves.toBeUndefined()
		// Ensures the code reached registerTaskAsync before the rejection — without this
		// assertion the test would pass even if status-check early-returned silently.
		expect(mockBackgroundTask.registerTaskAsync).toHaveBeenCalledWith("filen-camera-upload-sync", { minimumInterval: 180 })
	})

	it("calls registerTaskAsync on every invocation (no idempotency guard)", async () => {
		mockBackgroundTask.getStatusAsync.mockResolvedValue(mockBackgroundTask.BackgroundTaskStatus.Available)

		await registerBackgroundSync({ mediaTrigger: null })
		await registerBackgroundSync({ mediaTrigger: null })

		// registerBackgroundSync leaves the already-registered check to registerTaskAsync, which returns
		// early for a registered task (and ignores the options passed), so both calls reach it.
		expect(mockBackgroundTask.registerTaskAsync).toHaveBeenCalledTimes(2)
	})

	it("re-registers a task stored with another interval, because registerTaskAsync ignores new options", async () => {
		mockTaskManager.isTaskRegisteredAsync.mockResolvedValue(true)
		mockTaskManager.getTaskOptionsAsync.mockResolvedValue({ minimumInterval: 15 })

		await registerBackgroundSync({ mediaTrigger: null })

		expect(mockBackgroundTask.unregisterTaskAsync).toHaveBeenCalledExactlyOnceWith("filen-camera-upload-sync")
		expect(mockBackgroundTask.registerTaskAsync).toHaveBeenCalledExactlyOnceWith("filen-camera-upload-sync", { minimumInterval: 180 })
		expect(mockBackgroundTask.unregisterTaskAsync).toHaveBeenCalledBefore(mockBackgroundTask.registerTaskAsync)
	})

	it("keeps a task stored with the current interval, so its pending run is not pushed back", async () => {
		mockTaskManager.isTaskRegisteredAsync.mockResolvedValue(true)
		mockTaskManager.getTaskOptionsAsync.mockResolvedValue({ minimumInterval: 180 })

		await registerBackgroundSync({ mediaTrigger: null })

		expect(mockBackgroundTask.unregisterTaskAsync).not.toHaveBeenCalled()
	})

	it("re-registers an outdated task while a system prompt keeps the app inactive", async () => {
		AppState.currentState = "inactive"
		mockTaskManager.isTaskRegisteredAsync.mockResolvedValue(true)
		mockTaskManager.getTaskOptionsAsync.mockResolvedValue({ minimumInterval: 15 })

		await registerBackgroundSync({ mediaTrigger: null })

		expect(mockBackgroundTask.unregisterTaskAsync).toHaveBeenCalledTimes(1)
	})

	it("does not unregister a task that is not registered yet", async () => {
		await registerBackgroundSync({ mediaTrigger: null })

		expect(mockBackgroundTask.unregisterTaskAsync).not.toHaveBeenCalled()
	})
})

describe("registerBackgroundSync — media trigger", () => {
	const SETTINGS = { avoidCellular: true, pauseOnPowerSave: false, requireCharging: false, albumIds: ["-1739773001"], configKey: "key" }

	it("arms the media trigger after registering when asked to", async () => {
		await registerBackgroundSync({ mediaTrigger: SETTINGS })

		expect(enableMediaTrigger).toHaveBeenCalledTimes(1)
		expect(enableMediaTrigger).toHaveBeenCalledWith(SETTINGS)
		expect(disableMediaTrigger).not.toHaveBeenCalled()
	})

	it("disarms the media trigger when only the offline producers need the task", async () => {
		await registerBackgroundSync({ mediaTrigger: null })

		expect(disableMediaTrigger).toHaveBeenCalledTimes(1)
		expect(enableMediaTrigger).not.toHaveBeenCalled()
	})

	// A trigger armed by an earlier launch persists natively; it must be disarmed, not just left alone.
	it("disarms the media trigger when background tasks are unavailable", async () => {
		mockBackgroundTask.getStatusAsync.mockResolvedValue(mockBackgroundTask.BackgroundTaskStatus.Restricted)

		await registerBackgroundSync({ mediaTrigger: SETTINGS })

		expect(enableMediaTrigger).not.toHaveBeenCalled()
		expect(disableMediaTrigger).toHaveBeenCalledTimes(1)
	})

	it("disarms the media trigger when registration throws", async () => {
		mockBackgroundTask.registerTaskAsync.mockRejectedValue(new Error("register failed"))

		await registerBackgroundSync({ mediaTrigger: SETTINGS })

		expect(enableMediaTrigger).not.toHaveBeenCalled()
		expect(disableMediaTrigger).toHaveBeenCalledTimes(1)
	})

	it("keeps the media trigger armed while re-registering a task stored with another interval", async () => {
		mockTaskManager.isTaskRegisteredAsync.mockResolvedValue(true)
		mockTaskManager.getTaskOptionsAsync.mockResolvedValue({ minimumInterval: 15 })

		await registerBackgroundSync({ mediaTrigger: SETTINGS })

		expect(mockBackgroundTask.unregisterTaskAsync).toHaveBeenCalledTimes(1)
		expect(enableMediaTrigger).toHaveBeenCalledExactlyOnceWith(SETTINGS)
		expect(disableMediaTrigger).not.toHaveBeenCalled()
	})

	it("leaves an outdated task alone in the background, where the OS may be running it", async () => {
		AppState.currentState = "background"
		mockTaskManager.isTaskRegisteredAsync.mockResolvedValue(true)
		mockTaskManager.getTaskOptionsAsync.mockResolvedValue({ minimumInterval: 15 })

		await registerBackgroundSync({ mediaTrigger: SETTINGS })

		expect(mockBackgroundTask.unregisterTaskAsync).not.toHaveBeenCalled()
		expect(mockBackgroundTask.registerTaskAsync).toHaveBeenCalledTimes(1)
		expect(enableMediaTrigger).toHaveBeenCalledExactlyOnceWith(SETTINGS)
	})

	it.each([
		["reading the stored options", () => mockTaskManager.getTaskOptionsAsync.mockRejectedValue(new Error("query failed"))],
		[
			"dropping the stored task",
			() => {
				mockTaskManager.getTaskOptionsAsync.mockResolvedValue({ minimumInterval: 15 })
				mockBackgroundTask.unregisterTaskAsync.mockRejectedValue(new Error("unregister failed"))
			}
		]
	])("still registers and arms the media trigger when %s fails", async (_step, fail) => {
		mockTaskManager.isTaskRegisteredAsync.mockResolvedValue(true)
		fail()

		await registerBackgroundSync({ mediaTrigger: SETTINGS })

		expect(mockBackgroundTask.registerTaskAsync).toHaveBeenCalledTimes(1)
		expect(enableMediaTrigger).toHaveBeenCalledExactlyOnceWith(SETTINGS)
		expect(disableMediaTrigger).not.toHaveBeenCalled()
	})

	it("does not throw when the native trigger throws", async () => {
		vi.mocked(enableMediaTrigger).mockImplementationOnce(() => {
			throw new Error("work manager unavailable")
		})

		await expect(registerBackgroundSync({ mediaTrigger: SETTINGS })).resolves.toBeUndefined()
	})
})

// ─── unregisterBackgroundSync ─────────────────────────────────────────────────

describe("unregisterBackgroundSync", () => {
	it("unregisters the task when it is registered", async () => {
		mockTaskManager.isTaskRegisteredAsync.mockResolvedValue(true)

		await unregisterBackgroundSync()

		expect(mockBackgroundTask.unregisterTaskAsync).toHaveBeenCalledWith("filen-camera-upload-sync")
	})

	it("skips unregistration when the task is not registered", async () => {
		mockTaskManager.isTaskRegisteredAsync.mockResolvedValue(false)

		await unregisterBackgroundSync()

		expect(mockBackgroundTask.unregisterTaskAsync).not.toHaveBeenCalled()
	})

	it("does not throw when isTaskRegisteredAsync rejects, and does not unregister", async () => {
		mockTaskManager.isTaskRegisteredAsync.mockRejectedValue(new Error("query failed"))

		await expect(unregisterBackgroundSync()).resolves.toBeUndefined()
		expect(mockBackgroundTask.unregisterTaskAsync).not.toHaveBeenCalled()
	})

	it("disarms the media trigger even when the task is not registered", async () => {
		mockTaskManager.isTaskRegisteredAsync.mockResolvedValue(false)

		await unregisterBackgroundSync()

		expect(disableMediaTrigger).toHaveBeenCalledTimes(1)
	})

	it("does not throw when unregisterTaskAsync rejects", async () => {
		mockTaskManager.isTaskRegisteredAsync.mockResolvedValue(true)
		mockBackgroundTask.unregisterTaskAsync.mockRejectedValue(new Error("unregister failed"))

		await expect(unregisterBackgroundSync()).resolves.toBeUndefined()
	})
})

// ─── TaskManager.defineTask callback ─────────────────────────────────────────

describe("background task callback (defineTask body)", () => {
	it("is registered for the correct task name at module load time", () => {
		// defineTask is called at module-level, before tests run; clearAllMocks() in beforeEach
		// resets call history, so we verify the side-effect (captured callback) instead.
		expect(capturedTaskCallback.fn).not.toBeNull()
		expect(typeof capturedTaskCallback.fn).toBe("function")
	})

	it("returns BackgroundTaskResult.Success after an authenticated run", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })

		const result = await runTask()

		expect(result).toBe(mockBackgroundTask.BackgroundTaskResult.Success)
	})

	it("returns BackgroundTaskResult.Success even when not authed (unconditional return)", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: false })

		const result = await runTask()

		expect(result).toBe(mockBackgroundTask.BackgroundTaskResult.Success)
	})

	it("calls setup.setup with {background:true} regardless of auth state", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: false })

		await runTask()

		expect(mockSetup.setup).toHaveBeenCalledWith({ background: true })
	})

	it("does NOT call cameraUpload.sync when setup reports isAuthed: false", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: false })

		await runTask()

		expect(mockCameraUpload.sync).not.toHaveBeenCalled()
	})

	it("drives the camera phase with a soft deadline and no per-fire file cap when authed", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })

		await runTask()

		expect(mockCameraUpload.sync).toHaveBeenCalledTimes(1)

		const params = mockCameraUpload.sync.mock.calls[0]?.[0] as { background?: boolean; maxUploads?: number; deadlineAt?: number }

		expect(params.background).toBe(true)
		// The window is the budget. A fixed cap here is what limited background backup to a handful of
		// photos a day while the uncapped foreground pass did the real work.
		expect(params.maxUploads).toBeUndefined()

		const deadlineAt = params.deadlineAt

		expect(typeof deadlineAt).toBe("number")

		// Bounded on BOTH sides deliberately. An upper bound alone is satisfied by 0, by a past
		// timestamp, or by a sign-flipped `startedAt - RESERVE` — each of which would make the camera
		// phase stop before uploading anything, i.e. reintroduce the very bug this change fixes.
		expect(deadlineAt as number).toBeGreaterThan(Date.now())
		// Leaves the reserve so in-flight transfers land before the hard abort, which would otherwise
		// persist a background-abort against every one of them.
		expect((deadlineAt as number) - Date.now()).toBeLessThanOrEqual(BACKGROUND_RUN_BUDGET_MS - CAMERA_PHASE_RESERVE_MS)
	})

	it("records what the camera phase actually did in the run breadcrumb", async () => {
		// Both schedulers discard the task's return value, so this row is the only evidence a headless
		// run leaves. Recording "success" without saying whether anything uploaded — or why not — is
		// what made field reports of "background upload never works" unanswerable.
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockCameraUpload.sync.mockResolvedValue({ success: true, uploaded: 0, skipped: "lowPower" })

		await runTask()

		expect(backgroundRunLog.append).toHaveBeenCalledWith(
			expect.objectContaining({
				result: "success",
				cameraUploaded: 0,
				cameraSkipReason: "lowPower"
			})
		)
	})

	it("records the upload count for a run that did work", async () => {
		mockSetup.setup.mockResolvedValue({ isAuthed: true })
		mockCameraUpload.sync.mockResolvedValue({ success: true, uploaded: 17 })

		await runTask()

		expect(backgroundRunLog.append).toHaveBeenCalledWith(expect.objectContaining({ cameraUploaded: 17 }))

		// Asserted by key ABSENCE, not `cameraSkipReason: undefined` — objectContaining ignores keys
		// whose expected value is undefined, so that form asserts nothing at all.
		const entry = vi.mocked(backgroundRunLog.append).mock.calls[0]?.[0] as Record<string, unknown>

		expect(entry["cameraSkipReason"]).toBeUndefined()
	})

	describe("iOS expiration listener (Platform.OS === 'ios')", () => {
		it("registers an expiration listener on iOS", async () => {
			;(Platform as { OS: string }).OS = "ios"
			mockSetup.setup.mockResolvedValue({ isAuthed: false })

			await runTask()

			expect(mockBackgroundTask.addExpirationListener).toHaveBeenCalledTimes(1)
			expect(mockBackgroundTask.addExpirationListener).toHaveBeenCalledWith(expect.any(Function))
		})

		it("cancels the background camera pass when the expiration listener fires mid-camera-phase on iOS", async () => {
			;(Platform as { OS: string }).OS = "ios"
			mockSetup.setup.mockResolvedValue({ isAuthed: true })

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
			// Never the full cancel(): it would also abort a foreground pass and wipe unrelated state.
			expect(mockCameraUpload.cancel).not.toHaveBeenCalled()
		})

		it("removes the expiration listener via defer after the task body completes on iOS", async () => {
			;(Platform as { OS: string }).OS = "ios"
			mockSetup.setup.mockResolvedValue({ isAuthed: false })

			await runTask()

			// The run() utility calls deferred cleanups after the body resolves
			expect(mockRemoveListener).toHaveBeenCalledTimes(1)
		})

		it("does NOT register an expiration listener on Android", async () => {
			;(Platform as { OS: string }).OS = "android"
			mockSetup.setup.mockResolvedValue({ isAuthed: false })

			await runTask()

			expect(mockBackgroundTask.addExpirationListener).not.toHaveBeenCalled()
		})

		it("does NOT call cameraUpload.cancel or remove the listener on Android", async () => {
			;(Platform as { OS: string }).OS = "android"
			mockSetup.setup.mockResolvedValue({ isAuthed: true })

			await runTask()

			expect(mockCameraUpload.cancel).not.toHaveBeenCalled()
			expect(mockCameraUpload.cancelBackground).not.toHaveBeenCalled()
			expect(mockRemoveListener).not.toHaveBeenCalled()
		})
	})
})

describe("persist before suspend", () => {
	it("writes the uploads still queued for Photos and Recents before the query cache is persisted", async () => {
		const order: string[] = []

		vi.mocked(socketCreateBatcher.flushNow).mockImplementationOnce(() => {
			order.push("batch")
			// As the Photos write: behind a read of the camera-upload config.
			void mockCameraUpload.getConfig().then(() => order.push("photos"))
		})
		vi.mocked(queryClientPersisterKv.flushNow).mockImplementationOnce(async () => {
			order.push("persist")
		})

		await runTask()

		expect(order).toEqual(["batch", "photos", "persist"])
	})
})
