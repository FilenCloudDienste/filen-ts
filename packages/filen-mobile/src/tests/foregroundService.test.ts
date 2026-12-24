import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const platformMock = vi.hoisted(() => ({ OS: "android" as "ios" | "android" }))
const appStateMock = vi.hoisted(() => ({ currentState: "active" as string }))

vi.mock("react-native", () => ({
	Platform: platformMock,
	AppState: appStateMock
}))

const mockFormatBytesPerSecond = vi.fn((speed: number) => `${speed}B/s`)

vi.mock("@filen/shared", () => ({
	formatBytesPerSecond: mockFormatBytesPerSecond
}))

const mockNotifee = {
	registerForegroundService: vi.fn(),
	onBackgroundEvent: vi.fn(),
	onForegroundEvent: vi.fn(),
	createChannel: vi.fn().mockResolvedValue(undefined),
	requestPermission: vi.fn().mockResolvedValue({ authorizationStatus: 2 }),
	getNotificationSettings: vi.fn().mockResolvedValue({ authorizationStatus: 2 }),
	openNotificationSettings: vi.fn().mockResolvedValue(undefined),
	displayNotification: vi.fn().mockResolvedValue("id"),
	stopForegroundService: vi.fn().mockResolvedValue(undefined)
}

vi.mock("react-native-notify-kit", () => ({
	default: mockNotifee,
	AndroidImportance: { LOW: 2, HIGH: 4 },
	AndroidForegroundServiceType: { FOREGROUND_SERVICE_TYPE_DATA_SYNC: 1 },
	AuthorizationStatus: { NOT_DETERMINED: 0, DENIED: 1, AUTHORIZED: 2, PROVISIONAL: 3 },
	EventType: { DISMISSED: 0, PRESS: 1, DELIVERED: 3, FG_ALREADY_EXIST: 8 }
}))

const mockT = vi.hoisted(() => vi.fn((key: string, _options?: Record<string, unknown>) => key))

vi.mock("@/lib/i18n", () => ({
	default: {
		t: mockT
	}
}))

// "Background transfers" setting. null → unset (defaults to enabled). Toggled per-test to assert
// start() gates on it.
const mockSecureStoreGet = vi.fn<(key: string) => Promise<unknown>>().mockResolvedValue(null)

vi.mock("@/lib/secureStore", () => ({
	default: {
		get: mockSecureStoreGet
	},
	useSecureStore: vi.fn()
}))

beforeEach(() => {
	vi.clearAllMocks()
	vi.resetModules()
	platformMock.OS = "android"
	appStateMock.currentState = "active"
	mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 2 })
	mockNotifee.requestPermission.mockResolvedValue({ authorizationStatus: 2 })
	mockNotifee.createChannel.mockResolvedValue(undefined)
	mockFormatBytesPerSecond.mockImplementation((speed: number) => `${speed}B/s`)
	mockT.mockImplementation((key: string) => key)
	mockSecureStoreGet.mockResolvedValue(null)
})

// Renders the interpolation values into the body, as the real catalog does.
function interpolateT(): void {
	mockT.mockImplementation((key: string, options?: Record<string, unknown>) => `${key} ${JSON.stringify(options)}`)
}

afterEach(() => {
	platformMock.OS = "android"
})

describe("foregroundService", () => {
	it("init registers runner and creates channel without requesting permission", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.init()
		await fgs.init()

		expect(mockNotifee.registerForegroundService).toHaveBeenCalledTimes(1)
		expect(mockNotifee.onBackgroundEvent).toHaveBeenCalledTimes(1)
		expect(mockNotifee.onForegroundEvent).toHaveBeenCalledTimes(1)
		expect(mockNotifee.createChannel).toHaveBeenCalledWith(expect.objectContaining({ id: "transfers" }))
		expect(mockNotifee.requestPermission).not.toHaveBeenCalled()
	})

	it("the registered runner never resolves and schedules no timers", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.init()

		const runner = mockNotifee.registerForegroundService.mock.calls[0]?.[0] as () => Promise<void>

		// As while the service runs: nothing may poll for the service's lifetime.
		Object.assign(fgs, { running: true })
		vi.useFakeTimers()

		try {
			let settled = false

			runner().then(
				() => {
					settled = true
				},
				() => {
					settled = true
				}
			)

			expect(vi.getTimerCount()).toBe(0)

			await vi.advanceTimersByTimeAsync(5000)

			expect(settled).toBe(false)
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	it("start with AUTHORIZED status displays a DATA_SYNC FGS notification", async () => {
		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 2 })

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.25, speed: 1024, copyingItems: null, retryState: null })

		expect(mockNotifee.requestPermission).not.toHaveBeenCalled()
		expect(mockNotifee.displayNotification).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "filen-transfers-fgs",
				android: expect.objectContaining({
					asForegroundService: true,
					foregroundServiceTypes: [1]
				})
			})
		)
	})

	it("isRunning() reflects the start → stop lifecycle", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		expect(fgs.isRunning()).toBe(false)

		await fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null })

		expect(fgs.isRunning()).toBe(true)

		await fgs.stop()

		expect(fgs.isRunning()).toBe(false)
	})

	it("isRunning() stays false when start is rejected (e.g. background-start), so the host can retry", async () => {
		mockNotifee.displayNotification.mockRejectedValueOnce(new Error("ForegroundServiceStartNotAllowedException"))

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await expect(fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null })).rejects.toThrow()

		expect(fgs.isRunning()).toBe(false)
	})

	it("start bails without displaying when the app is not active (avoids ForegroundServiceDidNotStartInTimeException)", async () => {
		// Backgrounded/frozen startForegroundService() can miss the ~5s startForeground() deadline and
		// trigger an UNCATCHABLE async system kill. start() must refuse to display from the background.
		appStateMock.currentState = "background"

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.25, speed: 1024, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).not.toHaveBeenCalled()
		expect(fgs.isRunning()).toBe(false)
	})

	it("start with NOT_DETERMINED requests permission and displays notification with correct payload shape on grant", async () => {
		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 0 })
		mockNotifee.requestPermission.mockResolvedValue({ authorizationStatus: 2 })

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null })

		expect(mockNotifee.requestPermission).toHaveBeenCalledTimes(1)
		expect(mockNotifee.displayNotification).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "filen-transfers-fgs",
				android: expect.objectContaining({
					asForegroundService: true,
					foregroundServiceTypes: [1]
				})
			})
		)
	})

	it("start no-ops when the Background transfers setting is disabled (never inits or requests permission)", async () => {
		mockSecureStoreGet.mockResolvedValue(false)

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.5, speed: 1024, copyingItems: null, retryState: null })

		expect(mockSecureStoreGet).toHaveBeenCalledWith("transfersForegroundServiceEnabled")
		expect(mockNotifee.registerForegroundService).not.toHaveBeenCalled()
		expect(mockNotifee.requestPermission).not.toHaveBeenCalled()
		expect(mockNotifee.displayNotification).not.toHaveBeenCalled()
	})

	it("start proceeds when the Background transfers setting is explicitly enabled", async () => {
		mockSecureStoreGet.mockResolvedValue(true)
		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 2 })

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.25, speed: 1024, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(1)
	})

	it("start treats an unset Background transfers setting as enabled (default on)", async () => {
		mockSecureStoreGet.mockResolvedValue(null)
		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 2 })

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.25, speed: 1024, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(1)
	})

	it("start with DENIED status silently no-ops", async () => {
		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 1 })

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null })
		await fgs.start({ count: 2, progress: 0.1, speed: 1024, copyingItems: null, retryState: null })

		expect(mockNotifee.requestPermission).not.toHaveBeenCalled()
		expect(mockNotifee.displayNotification).not.toHaveBeenCalled()
	})

	it("start with NOT_DETERMINED then user-deny memoizes the denial", async () => {
		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 0 })
		mockNotifee.requestPermission.mockResolvedValue({ authorizationStatus: 1 })

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null })
		await fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null })

		expect(mockNotifee.requestPermission).toHaveBeenCalledTimes(1)
		expect(mockNotifee.displayNotification).not.toHaveBeenCalled()
	})

	it("start aborted during permission await skips display", async () => {
		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 0 })

		let resolveRequest: ((value: { authorizationStatus: number }) => void) | undefined
		mockNotifee.requestPermission.mockReturnValue(
			new Promise(resolve => {
				resolveRequest = resolve
			})
		)

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		const controller = new AbortController()
		const startPromise = fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null }, controller.signal)

		await vi.waitFor(() => expect(mockNotifee.requestPermission).toHaveBeenCalledTimes(1))

		controller.abort()
		resolveRequest?.({ authorizationStatus: 2 })

		await startPromise

		expect(fgs.isRunning()).toBe(false)

		await fgs.stop()

		expect(mockNotifee.displayNotification).not.toHaveBeenCalled()
		expect(mockNotifee.stopForegroundService).not.toHaveBeenCalled()
	})

	it("start aborted while the setting is read skips init, the permission prompt and display", async () => {
		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 0 })

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		const controller = new AbortController()
		const startPromise = fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null }, controller.signal)

		controller.abort()

		await startPromise

		expect(mockSecureStoreGet).toHaveBeenCalledTimes(1)
		expect(mockNotifee.registerForegroundService).not.toHaveBeenCalled()
		expect(mockNotifee.requestPermission).not.toHaveBeenCalled()
		expect(mockNotifee.displayNotification).not.toHaveBeenCalled()
		expect(fgs.isRunning()).toBe(false)
	})

	it("start aborted while the channel is created skips the permission prompt and display", async () => {
		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 0 })

		let resolveChannel: (() => void) | undefined
		mockNotifee.createChannel.mockReturnValue(
			new Promise<void>(resolve => {
				resolveChannel = resolve
			})
		)

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		const controller = new AbortController()
		const startPromise = fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null }, controller.signal)

		await vi.waitFor(() => expect(mockNotifee.createChannel).toHaveBeenCalledTimes(1))

		controller.abort()
		resolveChannel?.()

		await startPromise

		expect(mockNotifee.requestPermission).not.toHaveBeenCalled()
		expect(mockNotifee.displayNotification).not.toHaveBeenCalled()
		expect(fgs.isRunning()).toBe(false)
	})

	it("start with an already-aborted signal skips init and display", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		const controller = new AbortController()
		controller.abort()

		await fgs.start({ count: 1, progress: 0.5, speed: 512, copyingItems: null, retryState: null }, controller.signal)

		expect(mockNotifee.registerForegroundService).not.toHaveBeenCalled()
		expect(mockNotifee.displayNotification).not.toHaveBeenCalled()
	})

	it("update before successful start is a no-op", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.update({ count: 1, progress: 0.5, speed: 0, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).not.toHaveBeenCalled()
	})

	it("update after successful start calls displayNotification with the new progress payload", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.25, speed: 512, copyingItems: null, retryState: null })

		vi.clearAllMocks()
		mockFormatBytesPerSecond.mockImplementation((speed: number) => `${speed}B/s`)

		await fgs.update({ count: 3, progress: 0.75, speed: 2048, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(1)
		expect(mockNotifee.displayNotification).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "filen-transfers-fgs",
				android: expect.objectContaining({
					asForegroundService: true,
					foregroundServiceTypes: [1],
					progress: expect.objectContaining({
						max: 100,
						current: 75,
						indeterminate: false
					})
				})
			})
		)
	})

	it("stop after successful start calls stopForegroundService once", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null })
		await fgs.stop()
		await fgs.stop()

		expect(mockNotifee.stopForegroundService).toHaveBeenCalledTimes(1)
	})

	it("stop clears running and swallows a failing stopForegroundService (no permanent zombie)", async () => {
		mockNotifee.stopForegroundService.mockRejectedValueOnce(new Error("teardown failed"))

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null })

		expect(fgs.isRunning()).toBe(true)

		// A throwing native teardown must NOT leave `running` true forever — that would block every
		// future start()/update(). stop() resolves (error swallowed) and the mirror is cleared.
		await expect(fgs.stop()).resolves.toBeUndefined()

		expect(fgs.isRunning()).toBe(false)
	})

	it("update clears running when displayNotification rejects, so the host can re-arm start()", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.25, speed: 512, copyingItems: null, retryState: null })

		expect(fgs.isRunning()).toBe(true)

		// A reissued display can be rejected when the service is no longer live (OS FGS timeout) or the
		// app is backgrounded. update() must self-heal by clearing `running` rather than throwing.
		mockNotifee.displayNotification.mockRejectedValueOnce(new Error("service not live"))

		await expect(fgs.update({ count: 1, progress: 0.5, speed: 1024, copyingItems: null, retryState: null })).resolves.toBeUndefined()

		expect(fgs.isRunning()).toBe(false)
	})

	it("the OS timing the foreground service out clears running, so no start is issued from the background", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.25, speed: 512, copyingItems: null, retryState: null })

		expect(fgs.isRunning()).toBe(true)

		// Android 15+ caps a dataSync foreground service at 6h per 24h, stops it, and then REJECTS
		// further starts until the app is foregrounded — fatally, from a system thread. notifee
		// reports the teardown as a raw type id (9); its own EventType enum stops at 8.
		const onForegroundEvent = mockNotifee.onForegroundEvent.mock.calls[0]?.[0] as (event: { type: number }) => void

		expect(onForegroundEvent).toBeTypeOf("function")

		onForegroundEvent({ type: 9 })

		expect(fgs.isRunning()).toBe(false)

		// A cleared mirror must actually stop the update loop — that is the whole point of observing
		// the timeout, since each further update would ask notifee to start a fresh service.
		mockNotifee.displayNotification.mockClear()

		await fgs.update({ count: 1, progress: 0.5, speed: 1024, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).not.toHaveBeenCalled()
	})

	it("the timeout is also observed while backgrounded, where it actually fires", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.25, speed: 512, copyingItems: null, retryState: null })

		const onBackgroundEvent = mockNotifee.onBackgroundEvent.mock.calls[0]?.[0] as (event: { type: number }) => Promise<void>

		expect(onBackgroundEvent).toBeTypeOf("function")

		appStateMock.currentState = "background"

		await onBackgroundEvent({ type: 9 })

		expect(fgs.isRunning()).toBe(false)
	})

	it("unrelated notifee events leave the mirror alone", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.25, speed: 512, copyingItems: null, retryState: null })

		const onForegroundEvent = mockNotifee.onForegroundEvent.mock.calls[0]?.[0] as (event: { type: number }) => void

		// 0 = DISMISSED, 3 = DELIVERED, 8 = FG_ALREADY_EXIST. None of these mean the service died.
		for (const type of [0, 3, 8]) {
			onForegroundEvent({ type })
		}

		expect(fgs.isRunning()).toBe(true)
	})

	it("says what is being copied when copies are all that runs", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 2, progress: 0.43, speed: 2048, copyingItems: 12, retryState: null })

		expect(mockT).toHaveBeenCalledWith("copying_progress", { count: 12, percent: "43", speed: "2048B/s" })
		expect(mockNotifee.displayNotification).toHaveBeenLastCalledWith(expect.objectContaining({ body: "copying_progress" }))

		await fgs.update({ count: 3, progress: 0.5, speed: 2048, copyingItems: null, retryState: null })

		expect(mockT).toHaveBeenLastCalledWith("transfers_progress", { count: 3, percent: "50", speed: "2048B/s" })
		expect(mockNotifee.displayNotification).toHaveBeenLastCalledWith(expect.objectContaining({ body: "transfers_progress" }))
	})

	it("records a tap on its own notification as a request to open Transfers", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.init()

		const listener = vi.fn()
		const unsubscribe = fgs.onOpenTransfersRequest(listener)
		const onForegroundEvent = mockNotifee.onForegroundEvent.mock.calls[0]?.[0] as (event: unknown) => void
		const onBackgroundEvent = mockNotifee.onBackgroundEvent.mock.calls[0]?.[0] as (event: unknown) => Promise<void>

		onForegroundEvent({ type: 1, detail: { notification: { id: "other" } } })

		expect(listener).not.toHaveBeenCalled()
		expect(fgs.consumeOpenTransfersRequest()).toBe(false)

		await onBackgroundEvent({ type: 1, detail: { notification: { id: "filen-transfers-fgs" } } })

		expect(listener).toHaveBeenCalledTimes(1)
		expect(fgs.consumeOpenTransfersRequest()).toBe(true)
		expect(fgs.consumeOpenTransfersRequest()).toBe(false)

		unsubscribe()

		onForegroundEvent({ type: 1, detail: { notification: { id: "filen-transfers-fgs" } } })

		expect(listener).toHaveBeenCalledTimes(1)
		expect(fgs.consumeOpenTransfersRequest()).toBe(true)
	})

	it("getStatus reports the correct status", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 2 })
		expect(await fgs.getStatus()).toBe("authorized")

		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 1 })
		expect(await fgs.getStatus()).toBe("denied")

		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 0 })
		expect(await fgs.getStatus()).toBe("notDetermined")
	})

	it("getStatus with PROVISIONAL authorization returns 'authorized'", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 3 })

		expect(await fgs.getStatus()).toBe("authorized")
	})

	it("start with PROVISIONAL from requestPermission displays notification with correct payload shape", async () => {
		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 0 })
		mockNotifee.requestPermission.mockResolvedValue({ authorizationStatus: 3 })

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null })

		expect(mockNotifee.requestPermission).toHaveBeenCalledTimes(1)
		expect(mockNotifee.displayNotification).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "filen-transfers-fgs",
				android: expect.objectContaining({
					asForegroundService: true,
					foregroundServiceTypes: [1]
				})
			})
		)
	})

	it("openSettings opens Android notification settings", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.openSettings()

		expect(mockNotifee.openNotificationSettings).toHaveBeenCalledTimes(1)
	})

	it("display sets progress.current to clamped percent and indeterminate false when ratio > 0", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 2, progress: 0.6, speed: 1024, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(1)

		const call = mockNotifee.displayNotification.mock.calls[0]?.[0] as {
			android: { progress: { max: number; current: number; indeterminate: boolean } }
		}

		expect(call.android.progress.max).toBe(100)
		expect(call.android.progress.current).toBe(60)
		expect(call.android.progress.indeterminate).toBe(false)
	})

	it("display sets indeterminate true when count > 0 and ratio is 0", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 3, progress: 0, speed: 0, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(1)

		const call = mockNotifee.displayNotification.mock.calls[0]?.[0] as {
			android: { progress: { max: number; current: number; indeterminate: boolean } }
		}

		expect(call.android.progress.indeterminate).toBe(true)
		expect(call.android.progress.current).toBe(0)
	})

	it("display uses em-dash speedText and does not call formatBytesPerSecond when speed is zero", async () => {
		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.5, speed: 0, copyingItems: null, retryState: null })

		expect(mockFormatBytesPerSecond).not.toHaveBeenCalled()
		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(1)
	})

	it("display calls formatBytesPerSecond when speed is non-zero", async () => {
		mockFormatBytesPerSecond.mockReturnValue("512 B/s")

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.5, speed: 512, copyingItems: null, retryState: null })

		expect(mockFormatBytesPerSecond).toHaveBeenCalledWith(512)
	})

	it("init error-reset recovery: failed init resets initPromise so a retry succeeds", async () => {
		const error = new Error("channel creation failed")
		mockNotifee.createChannel.mockRejectedValueOnce(error)

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		// First call: createChannel rejects → initPromise is reset and error is thrown
		await expect(fgs.init()).rejects.toThrow("channel creation failed")

		// Reset createChannel to succeed for the retry
		mockNotifee.createChannel.mockResolvedValueOnce(undefined)

		// Second call: should retry because initPromise was reset to null on failure
		await fgs.init()

		expect(mockNotifee.createChannel).toHaveBeenCalledTimes(2)
	})

	it("is a no-op on iOS, getStatus returns notAndroid", async () => {
		platformMock.OS = "ios"

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.init()
		await fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null })
		await fgs.stop()
		await fgs.openSettings()

		expect(await fgs.getStatus()).toBe("notAndroid")
		expect(mockNotifee.registerForegroundService).not.toHaveBeenCalled()
		expect(mockNotifee.displayNotification).not.toHaveBeenCalled()
		expect(mockNotifee.stopForegroundService).not.toHaveBeenCalled()
		expect(mockNotifee.openNotificationSettings).not.toHaveBeenCalled()
	})

	it("requestPermission returns true when getNotificationSettings reports AUTHORIZED", async () => {
		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 2 })

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		expect(await fgs.requestPermission()).toBe(true)
		expect(mockNotifee.requestPermission).not.toHaveBeenCalled()
	})

	it("requestPermission returns false when getNotificationSettings reports DENIED", async () => {
		mockNotifee.getNotificationSettings.mockResolvedValue({ authorizationStatus: 1 })

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		expect(await fgs.requestPermission()).toBe(false)
		expect(mockNotifee.requestPermission).not.toHaveBeenCalled()
	})
})

describe("notification dedupe", () => {
	it("notificationContent derives the displayed percent, body and indeterminate flag", async () => {
		const { notificationContent } = await import("@/features/transfers/foregroundService")

		expect(notificationContent({ count: 2, progress: 0.426, speed: 2048, copyingItems: null, retryState: null })).toEqual({
			body: "transfers_progress",
			percent: 43,
			indeterminate: false
		})
		expect(mockT).toHaveBeenLastCalledWith("transfers_progress", { count: 2, percent: "43", speed: "2048B/s" })

		expect(notificationContent({ count: 1, progress: 0, speed: 0, copyingItems: 5, retryState: null })).toEqual({
			body: "copying_progress",
			percent: 0,
			indeterminate: true
		})
		expect(mockT).toHaveBeenLastCalledWith("copying_progress", { count: 5, percent: "0", speed: "—" })

		// Rounds to 0 but is not indeterminate: only an exact 0 ratio is.
		expect(notificationContent({ count: 1, progress: 0.004, speed: 0, copyingItems: null, retryState: null })).toMatchObject({
			percent: 0,
			indeterminate: false
		})
	})

	it("notificationContent leads with what the transfers wait on and keeps the figures", async () => {
		const { notificationContent } = await import("@/features/transfers/foregroundService")

		expect(notificationContent({ count: 2, progress: 0.5, speed: 0, copyingItems: null, retryState: "waitingForNetwork" })).toEqual({
			body: "transfers_status_waiting_for_network · transfers_progress",
			percent: 50,
			indeterminate: false
		})
		expect(notificationContent({ count: 1, progress: 0.5, speed: 0, copyingItems: null, retryState: "retrying" }).body).toBe(
			"transfers_status_retrying · transfers_progress"
		)
	})

	it("update skips a re-post whose rendered content is unchanged", async () => {
		interpolateT()
		mockFormatBytesPerSecond.mockImplementation((speed: number) => `${(speed / 1024).toFixed(1)} KiB/s`)

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.251, speed: 2048, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(1)

		// Raw floats moved, but the percent and one-decimal speed text did not.
		await fgs.update({ count: 1, progress: 0.2512, speed: 2049, copyingItems: null, retryState: null })
		await fgs.update({ count: 1, progress: 0.2534, speed: 2050, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(1)

		// The speed text changes.
		await fgs.update({ count: 1, progress: 0.2534, speed: 4096, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(2)

		// The percent changes.
		await fgs.update({ count: 1, progress: 0.26, speed: 4096, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(3)

		// The count changes.
		await fgs.update({ count: 2, progress: 0.26, speed: 4096, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(4)
		expect(mockNotifee.displayNotification).toHaveBeenLastCalledWith(
			expect.objectContaining({
				body: `transfers_progress ${JSON.stringify({ count: 2, percent: "26", speed: "4.0 KiB/s" })}`,
				android: expect.objectContaining({ progress: { max: 100, current: 26, indeterminate: false } })
			})
		)
	})

	it("update re-posts when only the indeterminate flag changes", async () => {
		interpolateT()

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0, speed: 0, copyingItems: null, retryState: null })
		await fgs.update({ count: 1, progress: 0.001, speed: 0, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(2)
		expect(mockNotifee.displayNotification).toHaveBeenLastCalledWith(
			expect.objectContaining({
				android: expect.objectContaining({ progress: { max: 100, current: 0, indeterminate: false } })
			})
		)
	})

	it("start always posts, even with content identical to the last post", async () => {
		interpolateT()

		const { default: fgs } = await import("@/features/transfers/foregroundService")
		const snapshot = { count: 1, progress: 0.5, speed: 1024, copyingItems: null, retryState: null }

		await fgs.start(snapshot)
		await fgs.stop()
		await fgs.start(snapshot)

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(2)

		// After an OS timeout the re-armed start posts again too.
		const onForegroundEvent = mockNotifee.onForegroundEvent.mock.calls[0]?.[0] as (event: { type: number }) => void

		onForegroundEvent({ type: 9 })

		await fgs.start(snapshot)

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(3)

		await fgs.update(snapshot)

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(3)
	})

	it("a rejected update is not recorded as posted", async () => {
		interpolateT()

		const { default: fgs } = await import("@/features/transfers/foregroundService")

		await fgs.start({ count: 1, progress: 0.25, speed: 1024, copyingItems: null, retryState: null })

		mockNotifee.displayNotification.mockRejectedValueOnce(new Error("service not live"))

		await fgs.update({ count: 1, progress: 0.5, speed: 1024, copyingItems: null, retryState: null })

		expect(fgs.isRunning()).toBe(false)

		await fgs.start({ count: 1, progress: 0.5, speed: 1024, copyingItems: null, retryState: null })

		expect(mockNotifee.displayNotification).toHaveBeenCalledTimes(3)
		expect(fgs.isRunning()).toBe(true)
	})
})

describe("backgroundTransfersNotificationGap", () => {
	it("is true only when the toggle is enabled AND notifications are denied", async () => {
		const { backgroundTransfersNotificationGap } = await import("@/features/transfers/foregroundService")

		expect(backgroundTransfersNotificationGap(true, "denied")).toBe(true)
		expect(backgroundTransfersNotificationGap(false, "denied")).toBe(false)
		expect(backgroundTransfersNotificationGap(true, "authorized")).toBe(false)
		expect(backgroundTransfersNotificationGap(true, "notDetermined")).toBe(false)
		expect(backgroundTransfersNotificationGap(true, "notAndroid")).toBe(false)
	})
})
