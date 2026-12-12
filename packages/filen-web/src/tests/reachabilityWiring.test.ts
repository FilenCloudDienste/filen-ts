// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import { REACHABILITY_PROBE } from "@filen/shared/reachability"

const { health, reconnectSocket, subscribeToSocket, unsubscribeFromSocket } = vi.hoisted(() => ({
	health: vi.fn<() => Promise<void>>(),
	reconnectSocket: vi.fn<() => Promise<void>>(),
	subscribeToSocket: vi.fn<() => Promise<void>>(() => Promise.resolve()),
	unsubscribeFromSocket: vi.fn<() => void>()
}))

const { desktop } = vi.hoisted(() => ({
	desktop: { bridge: undefined as { networkOnline: () => void; networkOffline?: () => void } | undefined }
}))

vi.mock("@/lib/desktop", () => ({ desktopBridge: () => desktop.bridge }))

vi.mock("@/lib/sdk/boot", () => ({ whenBootReady: () => Promise.resolve() }))

const { boot } = vi.hoisted(() => ({ boot: { phase: "ready" } }))

vi.mock("@/stores/boot", () => ({ useBootStore: { getState: () => ({ phase: boot.phase }) } }))

vi.mock("@/lib/log", () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

let onLine = true
let visibility: DocumentVisibilityState = "visible"

function sdkError(kind: string): { species: "sdk"; kind: string; label: string; message: string } {
	return { species: "sdk", kind, label: "", message: "" }
}

async function load() {
	const [{ onlineManager }, reachabilityModule, socketSession, socket, { connectionTrust }, { noteSdkRejection }] = await Promise.all([
		import("@tanstack/react-query"),
		import("@/lib/reachability"),
		import("@/lib/sdk/socketSession"),
		import("@/lib/sdk/socket"),
		import("@/lib/connectionTrust"),
		import("@/lib/sdk/sessionHealth")
	])

	return {
		onlineManager,
		...reachabilityModule,
		...socketSession,
		socketBridge: socket.socketBridge,
		connectionTrust,
		noteSdkRejection
	}
}

// Starts reachability and lets the boot-ready probe registration and the first probe settle.
async function start(): Promise<Awaited<ReturnType<typeof load>>> {
	const loaded = await load()

	loaded.startReachability()

	await vi.advanceTimersByTimeAsync(0)

	return loaded
}

function setVisibility(state: DocumentVisibilityState): void {
	visibility = state
	document.dispatchEvent(new Event("visibilitychange"))
}

function fire(type: "online" | "offline"): void {
	window.dispatchEvent(new Event(type))
}

let windowListeners: MockInstance<typeof window.addEventListener>
let documentListeners: MockInstance<typeof document.addEventListener>

beforeEach(() => {
	vi.resetModules()

	// Wrapped as the real client is, so each call's rejection takes the real noteSdkRejection path. Registered per
	// test: a hoisted factory runs once, and its proxy would keep the first test's sessionHealth instance.
	vi.doMock("@/lib/sdk/client", async () => {
		const { watchSessionHealth } = await import("@/lib/sdk/sessionHealth")

		return { sdkApi: watchSessionHealth({ health, reconnectSocket, subscribeToSocket, unsubscribeFromSocket }) }
	})
	vi.useFakeTimers()

	health.mockReset()
	health.mockResolvedValue(undefined)
	reconnectSocket.mockReset()
	reconnectSocket.mockResolvedValue(undefined)

	onLine = true
	visibility = "visible"
	boot.phase = "ready"
	desktop.bridge = undefined

	vi.spyOn(navigator, "onLine", "get").mockImplementation(() => onLine)
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })

	windowListeners = vi.spyOn(window, "addEventListener")
	documentListeners = vi.spyOn(document, "addEventListener")
})

afterEach(() => {
	// Each test starts a fresh module instance; the previous one's page listeners and timers must not answer.
	for (const [type, listener] of windowListeners.mock.calls) {
		window.removeEventListener(type, listener)
	}

	for (const [type, listener] of documentListeners.mock.calls) {
		document.removeEventListener(type, listener)
	}

	vi.clearAllTimers()
	vi.useRealTimers()
	vi.restoreAllMocks()
})

describe("web reachability wiring", () => {
	it("starts offline without a request when the tab loads offline", async () => {
		onLine = false

		const { onlineManager } = await start()

		expect(onlineManager.isOnline()).toBe(false)
		expect(health).not.toHaveBeenCalled()
	})

	it("probes once at start when visible and online, and stays online on an answer", async () => {
		const { onlineManager } = await start()

		expect(health).toHaveBeenCalledTimes(1)
		expect(onlineManager.isOnline()).toBe(true)
	})

	it("goes offline at once on an offline event and sends no probe", async () => {
		const { onlineManager } = await start()

		fire("offline")

		expect(onlineManager.isOnline()).toBe(false)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 2)

		expect(health).toHaveBeenCalledTimes(1)
	})

	it("an online event after an offline one probes and wakes the page's socket", async () => {
		const { socketBridge, onlineManager } = await load()

		await socketBridge.start()

		await start()

		expect(health).toHaveBeenCalledTimes(1)

		fire("offline")
		fire("online")

		expect(reconnectSocket).toHaveBeenCalledTimes(1)
		expect(onlineManager.isOnline()).toBe(true)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(health).toHaveBeenCalledTimes(2)
	})

	it("a return to visible probes and wakes the socket", async () => {
		const { socketBridge } = await load()

		await socketBridge.start()
		await start()

		setVisibility("hidden")
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)
		setVisibility("visible")
		await vi.advanceTimersByTimeAsync(0)

		expect(reconnectSocket).toHaveBeenCalledTimes(1)
		expect(health).toHaveBeenCalledTimes(2)
	})

	it("a return to visible while the page's socket is authenticated sends no probe", async () => {
		const { socketBridge, socketAuthenticated } = await load()

		await socketBridge.start()
		await start()

		socketAuthenticated()

		setVisibility("hidden")
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)
		setVisibility("visible")
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(health).toHaveBeenCalledTimes(1)
		expect(reconnectSocket).not.toHaveBeenCalled()
	})

	it("asks the worker to reconnect nothing while the bridge is not started (signed out)", async () => {
		await start()

		fire("offline")
		fire("online")

		expect(reconnectSocket).not.toHaveBeenCalled()
	})

	it("signed out: no idle re-check while reachable, yet a return to visible, an online event and a failed request still probe", async () => {
		const { reachability } = await start()

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(health).toHaveBeenCalledTimes(1)

		setVisibility("hidden")
		setVisibility("visible")
		await vi.advanceTimersByTimeAsync(0)

		expect(health).toHaveBeenCalledTimes(2)

		fire("offline")
		fire("online")
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(health).toHaveBeenCalledTimes(3)

		reachability.requestProbe()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(health).toHaveBeenCalledTimes(4)
	})

	it("signed in, socket down: re-checks every 60 s while visible and reachable", async () => {
		const { socketBridge } = await load()

		await socketBridge.start()
		await start()

		expect(health).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs)

		expect(health).toHaveBeenCalledTimes(2)
	})

	it("an in-page sign-in after a signed-out reachable answer re-checks every 60 s while the socket stays down", async () => {
		const { socketBridge } = await start()

		expect(health).toHaveBeenCalledTimes(1)

		await socketBridge.start()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs)

		expect(health).toHaveBeenCalledTimes(2)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs)

		expect(health).toHaveBeenCalledTimes(3)
	})

	it("a hidden tab sets no timed re-check while offline, and probes again on becoming visible", async () => {
		health.mockRejectedValue(sdkError("Reqwest"))

		const { onlineManager } = await start()

		expect(onlineManager.isOnline()).toBe(false)

		setVisibility("hidden")
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs * 10)

		expect(health).toHaveBeenCalledTimes(1)

		setVisibility("visible")
		await vi.advanceTimersByTimeAsync(0)

		expect(health).toHaveBeenCalledTimes(2)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs)

		expect(health).toHaveBeenCalledTimes(3)
	})

	it("sends no periodic probe while the page's socket is authenticated", async () => {
		const { socketBridge, socketAuthenticated } = await load()

		await socketBridge.start()
		await start()

		socketAuthenticated()

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(health).toHaveBeenCalledTimes(1)
	})

	it("probes when the page's socket drops while visible", async () => {
		const { socketBridge, socketAuthenticated, socketDropped } = await load()

		await socketBridge.start()
		await start()

		socketAuthenticated()
		socketDropped()

		expect(health).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(health).toHaveBeenCalledTimes(2)
	})

	it("goes offline on a network-class health rejection and re-probes every 15 s", async () => {
		health.mockRejectedValue(sdkError("Reqwest"))

		const { onlineManager } = await start()

		expect(onlineManager.isOnline()).toBe(false)
		expect(health).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs)

		expect(health).toHaveBeenCalledTimes(2)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs)

		expect(health).toHaveBeenCalledTimes(3)
	})

	it("marks the connection unverified on a TlsVerification rejection", async () => {
		health.mockRejectedValue(sdkError("TlsVerification"))

		const { onlineManager, connectionTrust } = await start()

		expect(connectionTrust.isUnverified()).toBe(true)
		expect(onlineManager.isOnline()).toBe(false)
	})

	it("counts a health call past 30 s as unreachable and ignores its late answer", async () => {
		let answer: () => void = () => undefined

		health.mockReturnValueOnce(
			new Promise<void>(resolve => {
				answer = resolve
			})
		)

		const { onlineManager } = await start()

		expect(onlineManager.isOnline()).toBe(true)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.timeoutMs)

		expect(onlineManager.isOnline()).toBe(false)

		answer()
		await vi.advanceTimersByTimeAsync(0)

		expect(onlineManager.isOnline()).toBe(false)
		expect(health).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs)

		expect(health).toHaveBeenCalledTimes(2)
		expect(onlineManager.isOnline()).toBe(true)
	})

	it("re-seeds onlineManager when its listeners come back", async () => {
		const { onlineManager } = await start()

		const unsubscribe = onlineManager.subscribe(() => undefined)

		unsubscribe()
		fire("offline")

		const resubscribed = onlineManager.subscribe(() => undefined)

		expect(onlineManager.isOnline()).toBe(false)

		resubscribed()
	})

	it("desktop: tells the native host on an online event while the page's socket is up", async () => {
		const networkOnline = vi.fn()

		desktop.bridge = { networkOnline, networkOffline: vi.fn() }

		const { socketBridge, socketAuthenticated } = await load()

		await socketBridge.start()
		await start()

		socketAuthenticated()
		networkOnline.mockClear()

		fire("offline")
		fire("online")

		expect(networkOnline).toHaveBeenCalledTimes(1)
		expect(reconnectSocket).not.toHaveBeenCalled()
	})

	it("feeds the interface state, never the probe's answer, to the page's SDK instances, changes only", async () => {
		const { onSdkNetworkChange, sdkNetworkIsOnline } = await import("@/lib/sdk/sdkNetwork")
		const changes: boolean[] = []

		onSdkNetworkChange(online => changes.push(online))
		health.mockRejectedValue(sdkError("Reqwest"))

		const { onlineManager } = await start()

		// Unreachable, but the interface is up: the SDK stays online.
		expect(onlineManager.isOnline()).toBe(false)
		expect(sdkNetworkIsOnline()).toBe(true)

		fire("offline")
		fire("offline")
		fire("online")

		expect(changes).toEqual([false, true])
	})

	it("desktop: tells the native host when the interface goes down", async () => {
		const networkOffline = vi.fn()

		desktop.bridge = { networkOnline: vi.fn(), networkOffline }

		await start()

		fire("offline")

		expect(networkOffline).toHaveBeenCalledTimes(1)

		fire("online")

		expect(networkOffline).toHaveBeenCalledTimes(1)
	})

	it("desktop: tells the native host once with the page's socket down", async () => {
		const networkOnline = vi.fn()

		desktop.bridge = { networkOnline, networkOffline: vi.fn() }

		await start()
		networkOnline.mockClear()

		fire("offline")
		fire("online")

		expect(networkOnline).toHaveBeenCalledTimes(1)
	})

	it("desktop: a return to visible with the page's socket down tells the native host", async () => {
		const networkOnline = vi.fn()

		desktop.bridge = { networkOnline, networkOffline: vi.fn() }

		await start()
		networkOnline.mockClear()

		setVisibility("hidden")
		setVisibility("visible")

		expect(networkOnline).toHaveBeenCalledTimes(1)
	})

	it("desktop: tells the native host once on the page's first reachable answer, as a save may have waited since before launch", async () => {
		const networkOnline = vi.fn()

		desktop.bridge = { networkOnline, networkOffline: vi.fn() }

		const { socketBridge, socketAuthenticated } = await load()

		await socketBridge.start()
		await start()

		expect(networkOnline).toHaveBeenCalledTimes(1)
		expect(reconnectSocket).not.toHaveBeenCalled()

		socketAuthenticated()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 3)

		expect(networkOnline).toHaveBeenCalledTimes(1)
	})

	it("desktop: tells the native host when the page's socket coming up ends an unreachable answer", async () => {
		const networkOnline = vi.fn()

		desktop.bridge = { networkOnline, networkOffline: vi.fn() }
		health.mockRejectedValue(sdkError("Reqwest"))

		const { socketBridge, socketAuthenticated, onlineManager } = await load()

		await socketBridge.start()
		await start()

		expect(onlineManager.isOnline()).toBe(false)
		expect(networkOnline).not.toHaveBeenCalled()

		socketAuthenticated()

		expect(onlineManager.isOnline()).toBe(true)
		expect(networkOnline).toHaveBeenCalledTimes(1)
		expect(reconnectSocket).not.toHaveBeenCalled()
	})

	it("registers no probe when the SDK boot failed", async () => {
		boot.phase = "error"

		await start()
		await vi.advanceTimersByTimeAsync(120_000)

		expect(health).not.toHaveBeenCalled()
	})

	it("a network-class rejection of any SDK call while online asks for one probe", async () => {
		const { noteSdkRejection } = await start()

		expect(health).toHaveBeenCalledTimes(1)

		noteSdkRejection(sdkError("Reqwest"))
		noteSdkRejection(sdkError("RetryFailed"))
		noteSdkRejection(sdkError("Response"))

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(health).toHaveBeenCalledTimes(2)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs * 2)

		expect(health).toHaveBeenCalledTimes(2)
	})

	it("a network-class rejection while already offline asks for nothing", async () => {
		health.mockRejectedValue(sdkError("Reqwest"))

		const { noteSdkRejection, onlineManager } = await start()

		expect(onlineManager.isOnline()).toBe(false)

		noteSdkRejection(sdkError("Reqwest"))
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs - 1)

		expect(health).toHaveBeenCalledTimes(1)
	})

	it("a TlsVerification rejection marks the connection unverified and asks for a confirming probe", async () => {
		const { noteSdkRejection, connectionTrust } = await start()

		noteSdkRejection(sdkError("TlsVerification"))

		expect(connectionTrust.isUnverified()).toBe(true)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(health).toHaveBeenCalledTimes(2)
	})

	it("a Cancelled, plain or API rejection asks for nothing", async () => {
		const { noteSdkRejection, connectionTrust } = await start()

		noteSdkRejection(sdkError("Cancelled"))
		noteSdkRejection(new Error("x"))
		noteSdkRejection({ species: "plain", label: "x", message: "x" })
		noteSdkRejection(sdkError("Server"))
		noteSdkRejection(sdkError("Unauthenticated"))

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs * 2)

		expect(health).toHaveBeenCalledTimes(1)
		expect(connectionTrust.isUnverified()).toBe(false)
	})

	it("the probe's own failure asks for no second probe", async () => {
		health.mockRejectedValue(sdkError("Reqwest"))

		await start()

		expect(health).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs - 1)

		expect(health).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(1)

		expect(health).toHaveBeenCalledTimes(2)
	})

	// The timed-out probe abandoned its call, so its late failure is ordinary evidence: one spaced probe, no flip.
	it("a timed-out probe failing late, after the socket proved Filen reachable, asks for one spaced probe and stays online", async () => {
		let fail: (e: unknown) => void = () => undefined

		health.mockReturnValueOnce(
			new Promise<void>((_resolve, reject) => {
				fail = reject
			})
		)

		const { socketBridge, socketAuthenticated, onlineManager } = await load()

		await socketBridge.start()
		await start()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.timeoutMs)

		socketAuthenticated()

		expect(onlineManager.isOnline()).toBe(true)

		fail(sdkError("Reqwest"))
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(health).toHaveBeenCalledTimes(2)
		expect(onlineManager.isOnline()).toBe(true)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs * 4)

		expect(health).toHaveBeenCalledTimes(2)
	})

	it("starting twice adds no second listener", async () => {
		const { startReachability } = await start()

		const windowCount = windowListeners.mock.calls.length
		const documentCount = documentListeners.mock.calls.length

		startReachability()

		expect(windowListeners.mock.calls.length).toBe(windowCount)
		expect(documentListeners.mock.calls.length).toBe(documentCount)
	})
})
