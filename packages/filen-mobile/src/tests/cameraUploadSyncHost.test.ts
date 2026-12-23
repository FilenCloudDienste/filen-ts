// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

// Coverage for the <CameraUploadSync /> host component (src/features/cameraUpload/sync.tsx),
// specifically the scheduler/timer hygiene:
//   - register/unregister of the single OS task are serialized (last requested state wins).
//   - a register firing for a logged-out app (isAuthed() === false) is refused.
//   - the 5s syncDebounced is cancelled on unmount, symmetric with updateBackgroundTask.
// Mirrors the offlineSyncHost render-test pattern.

// es-toolkit/function's debounce is captured so each created debounced fn's trailing body can be
// invoked deterministically (no fake timers needed) and its .cancel() can be asserted. The module
// creates syncDebounced (5s) FIRST, then updateBackgroundTask (1s) — captured in that order.
const { debouncedHandles, mockBackgroundTask, mockAuth, mockCameraUpload, offlineBg, configOverrides, batteryListeners, mockBattery, mockStore } = vi.hoisted(() => {
	type Handle = {
		delay: number
		body: () => void
		cancel: ReturnType<typeof vi.fn>
		flush: ReturnType<typeof vi.fn>
		schedule: ReturnType<typeof vi.fn>
		invokeCount: number
	}

	const debouncedHandles: Handle[] = []

	const mockBackgroundTask = {
		registerBackgroundSync: vi.fn<(params: { mediaTrigger: unknown }) => Promise<void>>(async () => {}),
		unregisterBackgroundSync: vi.fn<() => Promise<void>>(async () => {})
	}

	const mockAuth = { isAuthed: vi.fn<() => Promise<{ isAuthed: boolean }>>(async () => ({ isAuthed: true })) }

	const mockCameraUpload = { sync: vi.fn<() => Promise<void>>(async () => {}), cancel: vi.fn() }

	const offlineBg = { value: false as boolean }

	// Camera upload config overrides for a test; the default config syncs nothing.
	const configOverrides: { value: Record<string, unknown> } = { value: {} }

	const batteryListeners: ((event: { batteryState: number }) => void)[] = []
	const mockBattery = {
		addBatteryStateListener: vi.fn((listener: (event: { batteryState: number }) => void) => {
			batteryListeners.push(listener)

			return { remove: vi.fn() }
		}),
		getBatteryStateAsync: vi.fn(async () => 1),
		BatteryState: { UNKNOWN: 0, UNPLUGGED: 1, CHARGING: 2, FULL: 3, NOT_CHARGING: 4 }
	}

	// Just the "waiting for power" flag sync.tsx clears.
	const mockStore = {
		waitingForPower: false,
		setWaitingForPower: vi.fn((value: boolean) => {
			mockStore.waitingForPower = value
		})
	}

	return { debouncedHandles, mockBackgroundTask, mockAuth, mockCameraUpload, offlineBg, configOverrides, batteryListeners, mockBattery, mockStore }
})

vi.mock("es-toolkit/function", () => ({
	debounce: (body: () => void, delay: number) => {
		const handle = {
			delay,
			body,
			cancel: vi.fn(),
			flush: vi.fn(),
			schedule: vi.fn(),
			invokeCount: 0
		}

		debouncedHandles.push(handle)

		const debounced = () => {
			handle.invokeCount++
		}

		debounced.cancel = handle.cancel
		debounced.flush = handle.flush
		debounced.schedule = handle.schedule

		return debounced
	}
}))

// The real Semaphore: the shared mock's no-op would defeat the register/unregister serialization assertion.
vi.mock("@filen/shared", async () => ({
	Semaphore: (await vi.importActual<typeof import("@filen/shared")>("@filen/shared")).Semaphore
}))

vi.mock("@/features/cameraUpload/backgroundTask", () => mockBackgroundTask)

vi.mock("@/lib/auth", () => ({ default: mockAuth }))

vi.mock("expo-battery", () => mockBattery)

vi.mock("@/features/cameraUpload/store/useCameraUpload.store", () => ({ default: { getState: () => mockStore } }))

vi.mock("@/features/cameraUpload/cameraUpload", () => ({
	default: mockCameraUpload,
	isOnPower: (state: number) => state !== 1,
	// shouldRegisterBackground is toggled purely via the offline-background secureStore key below, so
	// the config stays a harmless default (shouldSync=false) — keeps this test off the AnyNormalDir graph.
	useCameraUploadConfig: () => ({
		config: {
			enabled: false,
			remoteDir: null,
			albumIds: [] as string[],
			activationTimestamp: 0,
			afterActivation: false,
			includeVideos: false,
			cellular: false,
			background: false,
			lowBattery: false,
			compress: false,
			onlyWhileCharging: false,
			...configOverrides.value
		}
	})
}))

vi.mock("@/lib/secureStore", () => ({
	// Only the offline-background key is read via useSecureStore in sync.tsx (config goes through the
	// mocked useCameraUploadConfig). Drive shouldRegisterBackground straight off this value.
	useSecureStore: () => [offlineBg.value]
}))

vi.mock("@/features/offline/offlineHelpers", () => ({
	OFFLINE_BACKGROUND_SYNC_SECURE_STORE_KEY: "offlineBackgroundSync"
}))

import CameraUploadSync from "@/features/cameraUpload/sync"
import useNotesOfflineStore from "@/features/notes/store/useNotesOffline.store"
import { AppState } from "react-native"
import reachability from "@/lib/reachability"
import { requestMediaFollowUp } from "@/modules/filen-media-trigger"
import { render, cleanup } from "@testing-library/react"
import React from "react"

// The two module-level debounced handles, in creation order. Accessors narrow away the
// possibly-undefined index access (the handles are created at module import time).
function handleAt(index: number) {
	const handle = debouncedHandles[index]

	if (!handle) {
		throw new Error(`debounced handle ${index} was not created`)
	}

	return handle
}

const syncDebouncedHandle = () => handleAt(0)
const updateBackgroundTaskHandle = () => handleAt(1)

// Flush the fire-and-forget microtask chain (applyBackgroundTaskRegistration is async).
async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 6; i++) {
		await Promise.resolve()
	}
}

// Without vitest globals, Testing Library does not unmount between tests: a host left mounted by an
// earlier test re-runs its effects (and their debounce cancels) during the next one.
afterEach(() => {
	cleanup()
})

beforeEach(() => {
	vi.clearAllMocks()
	offlineBg.value = false
	configOverrides.value = {}
	batteryListeners.length = 0
	mockStore.waitingForPower = false
	useNotesOfflineStore.getState().setMarked({})
	mockAuth.isAuthed.mockResolvedValue({ isAuthed: true })
	mockBackgroundTask.registerBackgroundSync.mockResolvedValue(undefined)
	mockBackgroundTask.unregisterBackgroundSync.mockResolvedValue(undefined)

	for (const handle of debouncedHandles) {
		handle.invokeCount = 0
	}

	const appStateMock = AppState as unknown as { currentState: string }

	appStateMock.currentState = "active"
})

describe("CameraUploadSync host — media follow-up on backgrounding", () => {
	it("asks for no follow-up when leaving the app while the media trigger is off", async () => {
		const handlers: ((state: string) => void)[] = []
		const spy = vi.spyOn(AppState, "addEventListener").mockImplementation(((_type: string, handler: (state: string) => void) => {
			handlers.push(handler)

			return { remove: () => {} }
		}) as never)

		try {
			render(React.createElement(CameraUploadSync))

			updateBackgroundTaskHandle().body()
			await flushMicrotasks()

			expect(handlers.length).toBeGreaterThan(0)

			for (const handler of handlers) {
				handler("background")
			}

			expect(requestMediaFollowUp).not.toHaveBeenCalled()
		} finally {
			spy.mockRestore()
		}
	})
})

describe("CameraUploadSync host — scheduler hygiene", () => {
	it("creates exactly two debounced timers: syncDebounced (5s) then updateBackgroundTask (1s)", () => {
		expect(debouncedHandles.length).toBe(2)
		expect(syncDebouncedHandle().delay).toBe(5000)
		expect(updateBackgroundTaskHandle().delay).toBe(1000)
	})

	it("cancels BOTH syncDebounced and updateBackgroundTask on unmount", () => {
		const { unmount } = render(React.createElement(CameraUploadSync))

		expect(syncDebouncedHandle().cancel).not.toHaveBeenCalled()
		expect(updateBackgroundTaskHandle().cancel).not.toHaveBeenCalled()

		unmount()

		expect(syncDebouncedHandle().cancel).toHaveBeenCalled()
		expect(updateBackgroundTaskHandle().cancel).toHaveBeenCalled()
	})

	it("refuses to register the background task when the app is logged out (isAuthed === false)", async () => {
		offlineBg.value = true
		mockAuth.isAuthed.mockResolvedValue({ isAuthed: false })

		render(React.createElement(CameraUploadSync))

		// The registration effect arms updateBackgroundTask — fire its trailing body.
		updateBackgroundTaskHandle().body()
		await flushMicrotasks()

		expect(mockAuth.isAuthed).toHaveBeenCalled()
		expect(mockBackgroundTask.registerBackgroundSync).not.toHaveBeenCalled()
		expect(mockBackgroundTask.unregisterBackgroundSync).not.toHaveBeenCalled()
	})

	it("registers when authed and shouldRegisterBackground is true; unregisters when it is false", async () => {
		offlineBg.value = true

		const { rerender } = render(React.createElement(CameraUploadSync))

		updateBackgroundTaskHandle().body()
		await flushMicrotasks()

		expect(mockBackgroundTask.registerBackgroundSync).toHaveBeenCalledOnce()
		expect(mockBackgroundTask.unregisterBackgroundSync).not.toHaveBeenCalled()

		// Flip the desired state off → a rerender re-runs the registration effect, updating
		// lastShouldRegisterBackground to false, so the same debounce body now unregisters.
		offlineBg.value = false
		mockBackgroundTask.registerBackgroundSync.mockClear()

		rerender(React.createElement(CameraUploadSync))

		updateBackgroundTaskHandle().body()
		await flushMicrotasks()

		expect(mockBackgroundTask.unregisterBackgroundSync).toHaveBeenCalled()
		expect(mockBackgroundTask.registerBackgroundSync).not.toHaveBeenCalled()
	})

	// The single OS task serves three background producers. Offline notes has no settings toggle —
	// marking a note IS the opt-in — so a non-empty ledger has to keep the task registered on its own.
	// Without this, a user who only marks notes (camera upload and offline-files both default off)
	// gets the task UNREGISTERED, killing the only trigger that reaches someone who never opens the
	// app while online.
	it("keeps the background task registered for a user who only marked notes", async () => {
		useNotesOfflineStore.getState().setMarked({ "note-a": true })

		render(React.createElement(CameraUploadSync))

		updateBackgroundTaskHandle().body()
		await flushMicrotasks()

		expect(mockBackgroundTask.registerBackgroundSync).toHaveBeenCalledOnce()
		// The media trigger is camera upload's alone; marked notes keep the scheduled cadence.
		expect(mockBackgroundTask.registerBackgroundSync).toHaveBeenCalledWith({ mediaTrigger: null })
		expect(mockBackgroundTask.unregisterBackgroundSync).not.toHaveBeenCalled()
	})

	it("unregisters once the last marked note is removed and nothing else wants the task", async () => {
		useNotesOfflineStore.getState().setMarked({ "note-a": true })

		const { rerender } = render(React.createElement(CameraUploadSync))

		updateBackgroundTaskHandle().body()
		await flushMicrotasks()

		expect(mockBackgroundTask.registerBackgroundSync).toHaveBeenCalledOnce()

		useNotesOfflineStore.getState().setMarked({})
		mockBackgroundTask.registerBackgroundSync.mockClear()

		rerender(React.createElement(CameraUploadSync))

		updateBackgroundTaskHandle().body()
		await flushMicrotasks()

		expect(mockBackgroundTask.unregisterBackgroundSync).toHaveBeenCalled()
	})

	it("keeps the task registered for marked notes even with the offline-files setting off", async () => {
		offlineBg.value = false
		useNotesOfflineStore.getState().setMarked({ "note-a": true })

		render(React.createElement(CameraUploadSync))

		updateBackgroundTaskHandle().body()
		await flushMicrotasks()

		expect(mockBackgroundTask.unregisterBackgroundSync).not.toHaveBeenCalled()
	})

	it("serializes register/unregister so they never overlap and the LAST requested state wins", async () => {
		// Gate the first op (register) so it stays in-flight while a second op (unregister) is fired.
		// Held on an object so TS keeps the function type through the executor-closure assignment.
		const gate: { release: (() => void) | null } = { release: null }

		mockBackgroundTask.registerBackgroundSync.mockImplementation(
			() =>
				new Promise<void>(resolve => {
					gate.release = () => resolve()
				})
		)

		offlineBg.value = true

		const { rerender } = render(React.createElement(CameraUploadSync))

		// Fire #1 (register). It acquires the lock and blocks on the gated registerBackgroundSync.
		updateBackgroundTaskHandle().body()
		await flushMicrotasks()

		expect(mockBackgroundTask.registerBackgroundSync).toHaveBeenCalledOnce()
		expect(mockBackgroundTask.unregisterBackgroundSync).not.toHaveBeenCalled()

		// Now flip desired state to OFF and fire #2 (unregister) while #1 still holds the lock.
		offlineBg.value = false

		rerender(React.createElement(CameraUploadSync))

		updateBackgroundTaskHandle().body()
		await flushMicrotasks()

		// #2 must NOT have started its native call yet — it is blocked on the semaphore behind #1.
		expect(mockBackgroundTask.unregisterBackgroundSync).not.toHaveBeenCalled()

		// Release #1; #2 proceeds only now, in invocation order.
		if (gate.release) {
			gate.release()
		}

		await flushMicrotasks()

		expect(mockBackgroundTask.unregisterBackgroundSync).toHaveBeenCalledOnce()
		// Final OS state reflects the LAST requested value (off) — register ran once, then unregister ran.
		expect(mockBackgroundTask.registerBackgroundSync).toHaveBeenCalledOnce()
	})

	it("renders nothing", () => {
		const { container } = render(React.createElement(CameraUploadSync))

		expect(container.firstChild).toBeNull()
	})
})

describe("CameraUploadSync host — only while charging", () => {
	const SYNCING = { enabled: true, remoteDir: { inner: [{ uuid: "dir" }] }, albumIds: ["album-1"] }

	it("adds no battery listener while the setting is off", () => {
		configOverrides.value = SYNCING

		render(React.createElement(CameraUploadSync))

		expect(mockBattery.addBatteryStateListener).not.toHaveBeenCalled()
		expect(mockBattery.getBatteryStateAsync).not.toHaveBeenCalled()
	})

	it("syncs when the device is plugged in, not on every state event, and stops listening on unmount", async () => {
		configOverrides.value = { ...SYNCING, onlyWhileCharging: true }

		const { unmount } = render(React.createElement(CameraUploadSync))

		await flushMicrotasks()

		const before = syncDebouncedHandle().invokeCount

		for (const listener of batteryListeners) {
			listener({ batteryState: 2 })
			listener({ batteryState: 2 })
		}

		expect(syncDebouncedHandle().invokeCount).toBe(before + 1)

		const subscription = mockBattery.addBatteryStateListener.mock.results[0]?.value as { remove: ReturnType<typeof vi.fn> }

		unmount()

		expect(subscription.remove).toHaveBeenCalled()
	})

	it("hands the setting to the media trigger", async () => {
		configOverrides.value = { ...SYNCING, background: true, onlyWhileCharging: true }

		render(React.createElement(CameraUploadSync))

		updateBackgroundTaskHandle().body()
		await flushMicrotasks()

		expect(mockBackgroundTask.registerBackgroundSync).toHaveBeenCalledWith({
			mediaTrigger: expect.objectContaining({ requireCharging: true })
		})
	})

	it("does not sync on a plug-in while the app is not active", async () => {
		configOverrides.value = { ...SYNCING, onlyWhileCharging: true }

		render(React.createElement(CameraUploadSync))

		await flushMicrotasks()

		const before = syncDebouncedHandle().invokeCount
		const appStateMock = AppState as unknown as { currentState: string }

		appStateMock.currentState = "background"

		for (const listener of batteryListeners) {
			listener({ batteryState: 2 })
		}

		expect(syncDebouncedHandle().invokeCount).toBe(before)
	})

	it("does not sync on a state event when the device was already on power at mount", async () => {
		configOverrides.value = { ...SYNCING, onlyWhileCharging: true }
		mockBattery.getBatteryStateAsync.mockResolvedValueOnce(2)

		render(React.createElement(CameraUploadSync))

		await flushMicrotasks()

		const before = syncDebouncedHandle().invokeCount

		for (const listener of batteryListeners) {
			listener({ batteryState: 2 })
		}

		expect(syncDebouncedHandle().invokeCount).toBe(before)
	})

	it("clears a stale waiting-for-power line when the first read finds power", async () => {
		configOverrides.value = { ...SYNCING, onlyWhileCharging: true }
		mockStore.waitingForPower = true
		mockBattery.getBatteryStateAsync.mockResolvedValueOnce(2)

		render(React.createElement(CameraUploadSync))

		await flushMicrotasks()

		expect(mockStore.setWaitingForPower).toHaveBeenCalledWith(false)
	})

	it("re-reads the battery on returning to the foreground and clears a stale line", async () => {
		configOverrides.value = { ...SYNCING, onlyWhileCharging: true }

		const handlers: ((state: string) => void)[] = []
		const spy = vi.spyOn(AppState, "addEventListener").mockImplementation(((_type: string, handler: (state: string) => void) => {
			handlers.push(handler)

			return { remove: () => {} }
		}) as never)

		try {
			render(React.createElement(CameraUploadSync))

			await flushMicrotasks()

			// Plugged in while the app was away; the listener could not tell.
			mockStore.waitingForPower = true
			mockBattery.getBatteryStateAsync.mockResolvedValueOnce(2)

			for (const handler of handlers) {
				handler("active")
			}

			await flushMicrotasks()

			expect(mockStore.setWaitingForPower).toHaveBeenCalledWith(false)
		} finally {
			spy.mockRestore()
		}
	})

	it("writes nothing to the store while the setting is off and nothing is waiting", () => {
		configOverrides.value = SYNCING

		render(React.createElement(CameraUploadSync))

		expect(mockStore.setWaitingForPower).not.toHaveBeenCalled()
	})
})

describe("CameraUploadSync host: leaving mobile data", () => {
	const enabled = (cellular: boolean) => ({
		enabled: true,
		albumIds: ["album"],
		remoteDir: { inner: [{ uuid: "remote" }] },
		cellular
	})

	function mount(config: Record<string, unknown>): void {
		configOverrides.value = config
		render(React.createElement(CameraUploadSync))
		syncDebouncedHandle().invokeCount = 0
	}

	beforeEach(() => {
		reachability.setInterface(true, "cellular")
	})

	afterEach(() => {
		reachability.setInterface(true, "wifi")
	})

	it("syncs once another network takes over, directly or after a gap", () => {
		mount(enabled(false))
		reachability.setInterface(true, "wifi")

		expect(syncDebouncedHandle().invokeCount).toBe(1)

		reachability.setInterface(true, "ethernet")

		expect(syncDebouncedHandle().invokeCount).toBe(1)

		reachability.setInterface(true, "cellular")
		reachability.setInterface(false, "none")

		expect(syncDebouncedHandle().invokeCount).toBe(1)

		reachability.setInterface(true, "wifi")

		expect(syncDebouncedHandle().invokeCount).toBe(2)
	})

	it("does nothing with Cellular on, with camera upload off, in the background, or after unmount", () => {
		for (const config of [enabled(true), {}]) {
			mount(config)
			reachability.setInterface(true, "wifi")

			expect(syncDebouncedHandle().invokeCount).toBe(0)

			cleanup()
			reachability.setInterface(true, "cellular")
		}

		mount(enabled(false))
		;(AppState as unknown as { currentState: string }).currentState = "background"
		reachability.setInterface(true, "wifi")

		expect(syncDebouncedHandle().invokeCount).toBe(0)

		reachability.setInterface(true, "cellular")
		cleanup()
		;(AppState as unknown as { currentState: string }).currentState = "active"
		reachability.setInterface(true, "wifi")

		expect(syncDebouncedHandle().invokeCount).toBe(0)
	})
})
