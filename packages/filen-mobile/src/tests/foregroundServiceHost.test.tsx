// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const h = vi.hoisted(() => {
	const appStateListeners = new Set<(state: string) => void>()
	const requestListeners = new Set<() => void>()

	return {
		appState: {
			currentState: "active",
			addEventListener: (_type: string, handler: (state: string) => void) => {
				appStateListeners.add(handler)

				return { remove: () => appStateListeners.delete(handler) }
			}
		},
		appStateListeners,
		requestListeners,
		requested: { value: false },
		enabled: { value: false },
		push: vi.fn(),
		fgs: {
			isRunning: vi.fn(() => false),
			start: vi.fn(async () => {}),
			update: vi.fn(async () => {}),
			stop: vi.fn(async () => {})
		}
	}
})

vi.mock("react-native", () => ({ Platform: { OS: "android" }, AppState: h.appState }))
vi.mock("@/lib/secureStore", () => ({ useSecureStore: () => [h.enabled.value] }))
vi.mock("@/lib/router", () => ({ router: { push: h.push } }))
vi.mock("@/features/copy/copyRowText", () => ({ copyingItemCount: () => null }))
vi.mock("@/features/transfers/foregroundService", () => ({
	TRANSFERS_FOREGROUND_SERVICE_ENABLED_SECURE_STORE_KEY: "k",
	DEFAULT_TRANSFERS_FOREGROUND_SERVICE_ENABLED: true,
	default: {
		...h.fgs,
		consumeOpenTransfersRequest: () => {
			const requested = h.requested.value

			h.requested.value = false

			return requested
		},
		onOpenTransfersRequest: (listener: () => void) => {
			h.requestListeners.add(listener)

			return () => h.requestListeners.delete(listener)
		}
	}
}))

import { render, cleanup, act } from "@testing-library/react"
import ForegroundService from "@/features/transfers/components/foregroundService"
import useAppStore from "@/stores/useApp.store"
import useTransfersStore, { type Transfer } from "@/features/transfers/store/useTransfers.store"

function tap(): void {
	h.requested.value = true

	for (const listener of h.requestListeners) {
		listener()
	}
}

function setAppState(state: string): void {
	h.appState.currentState = state

	for (const listener of h.appStateListeners) {
		listener(state)
	}
}

beforeEach(() => {
	h.push.mockReset()
	h.requested.value = false
	h.appState.currentState = "active"
	useAppStore.setState({ biometricUnlocked: true, pathname: "/tabs/drive" })
})

afterEach(() => {
	cleanup()
})

describe("a tap on the transfers notification", () => {
	it("opens Transfers when the app is unlocked and active", () => {
		render(<ForegroundService />)

		act(() => tap())

		expect(h.push).toHaveBeenCalledExactlyOnceWith("/transfers")
		expect(h.requested.value).toBe(false)
	})

	it("waits for the app to come forward", () => {
		h.appState.currentState = "background"

		render(<ForegroundService />)

		act(() => tap())

		expect(h.push).not.toHaveBeenCalled()

		act(() => setAppState("active"))

		expect(h.push).toHaveBeenCalledExactlyOnceWith("/transfers")
	})

	it("waits for the biometric lock to clear", () => {
		useAppStore.setState({ biometricUnlocked: false })

		render(<ForegroundService />)

		act(() => tap())

		expect(h.push).not.toHaveBeenCalled()

		act(() => useAppStore.setState({ biometricUnlocked: true }))

		expect(h.push).toHaveBeenCalledExactlyOnceWith("/transfers")
	})

	it("does not push a second Transfers screen", () => {
		useAppStore.setState({ pathname: "/transfers" })

		render(<ForegroundService />)

		act(() => tap())

		expect(h.push).not.toHaveBeenCalled()
		expect(h.requested.value).toBe(false)
	})

	it("a tap recorded before mount is honoured once ready", () => {
		h.requested.value = true

		render(<ForegroundService />)

		expect(h.push).toHaveBeenCalledExactlyOnceWith("/transfers")
	})
})

describe("starting and stopping the service", () => {
	let running = false

	// Past any sensible grace period.
	const LONG_MS = 60_000

	function setTransferCount(count: number): void {
		useTransfersStore.setState({
			transfers: Array.from({ length: count }, (_, index) => ({ id: `t${index}`, paused: false }) as unknown as Transfer)
		})
	}

	// Lets the host's queued service calls settle.
	async function flush(): Promise<void> {
		await vi.advanceTimersByTimeAsync(0)
	}

	async function mountWithRunningService() {
		setTransferCount(1)

		const view = render(<ForegroundService />)

		await flush()

		expect(h.fgs.start).toHaveBeenCalledTimes(1)
		expect(running).toBe(true)

		return view
	}

	beforeEach(() => {
		vi.useFakeTimers()

		running = false
		h.enabled.value = true

		h.fgs.isRunning.mockReset().mockImplementation(() => running)
		h.fgs.start.mockReset().mockImplementation(async () => {
			running = true
		})
		h.fgs.update.mockReset().mockResolvedValue(undefined)
		h.fgs.stop.mockReset().mockImplementation(async () => {
			running = false
		})
	})

	afterEach(async () => {
		cleanup()
		await flush()

		vi.useRealTimers()

		h.enabled.value = false
		setTransferCount(0)
	})

	it("stops once, within seconds, in the foreground", async () => {
		await mountWithRunningService()

		setTransferCount(0)
		await vi.advanceTimersByTimeAsync(6_000)

		expect(h.fgs.stop).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(LONG_MS)

		expect(h.fgs.stop).toHaveBeenCalledTimes(1)
	})

	it("keeps the service when the app is left during a gap", async () => {
		await mountWithRunningService()

		setTransferCount(0)
		await vi.advanceTimersByTimeAsync(2_000)
		setAppState("background")
		await vi.advanceTimersByTimeAsync(10_000)

		expect(running).toBe(true)

		setTransferCount(1)
		await vi.advanceTimersByTimeAsync(LONG_MS)

		expect(h.fgs.stop).not.toHaveBeenCalled()
		expect(h.fgs.start).toHaveBeenCalledTimes(1)
		expect(h.fgs.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ count: 1 }))
	})

	it("stops once when the app is left during a gap and no transfer follows", async () => {
		await mountWithRunningService()

		setTransferCount(0)
		await vi.advanceTimersByTimeAsync(2_000)
		setAppState("background")
		await vi.advanceTimersByTimeAsync(LONG_MS)

		expect(h.fgs.stop).toHaveBeenCalledTimes(1)
	})

	it("keeps the service through a gap between two background transfers", async () => {
		await mountWithRunningService()
		setAppState("background")

		setTransferCount(0)
		await vi.advanceTimersByTimeAsync(5_000)
		setTransferCount(1)
		await flush()

		expect(h.fgs.stop).not.toHaveBeenCalled()
		expect(h.fgs.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ count: 1 }))

		await vi.advanceTimersByTimeAsync(LONG_MS)

		expect(h.fgs.stop).not.toHaveBeenCalled()
		expect(h.fgs.start).toHaveBeenCalledTimes(1)
	})

	it("gives every background gap its own full grace period", async () => {
		await mountWithRunningService()
		setAppState("background")

		for (let gap = 0; gap < 5; gap++) {
			setTransferCount(0)
			await vi.advanceTimersByTimeAsync(10_000)
			setTransferCount(1)
			await vi.advanceTimersByTimeAsync(1_000)
		}

		expect(h.fgs.stop).not.toHaveBeenCalled()
	})

	it("stops once when no transfer follows in the background", async () => {
		await mountWithRunningService()
		setAppState("background")

		setTransferCount(0)
		await flush()

		expect(h.fgs.stop).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(LONG_MS)

		expect(h.fgs.stop).toHaveBeenCalledTimes(1)
	})

	it("never starts from the background once stopped", async () => {
		await mountWithRunningService()
		setAppState("background")

		setTransferCount(0)
		await vi.advanceTimersByTimeAsync(LONG_MS)
		setTransferCount(1)
		await flush()

		expect(h.fgs.start).toHaveBeenCalledTimes(1)

		setAppState("active")
		await flush()

		expect(h.fgs.start).toHaveBeenCalledTimes(2)
	})

	it("stops within seconds once the app returns with nothing running", async () => {
		await mountWithRunningService()
		setAppState("background")

		setTransferCount(0)
		await flush()
		setAppState("active")
		await vi.advanceTimersByTimeAsync(6_000)

		expect(h.fgs.stop).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(LONG_MS)

		expect(h.fgs.stop).toHaveBeenCalledTimes(1)
	})

	it("stops at once on unmount during the grace period", async () => {
		const view = await mountWithRunningService()

		setAppState("background")

		setTransferCount(0)
		await flush()
		view.unmount()
		await flush()

		expect(h.fgs.stop).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(LONG_MS)

		expect(h.fgs.stop).toHaveBeenCalledTimes(1)
	})

	it("drops a queued stop when a transfer appears before it runs", async () => {
		await mountWithRunningService()
		setAppState("background")

		let finishUpdate = (): void => {}

		h.fgs.update.mockImplementationOnce(
			() =>
				new Promise<void>(resolve => {
					finishUpdate = resolve
				})
		)

		setTransferCount(2)
		await flush()
		setTransferCount(0)
		await vi.advanceTimersByTimeAsync(LONG_MS)
		setTransferCount(1)
		finishUpdate()
		await flush()

		expect(h.fgs.stop).not.toHaveBeenCalled()
		expect(running).toBe(true)
		expect(h.fgs.update).toHaveBeenLastCalledWith(expect.objectContaining({ count: 1 }))
	})
})
