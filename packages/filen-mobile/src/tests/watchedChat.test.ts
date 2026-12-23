import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { appState, updateLastFocusTimesNow, cachedChats } = vi.hoisted(() => ({
	appState: { current: "active", listeners: new Set<(state: string) => void>() },
	updateLastFocusTimesNow: vi.fn(),
	cachedChats: { current: [] as { uuid: string }[] }
}))

vi.mock("react-native", () => ({
	AppState: {
		get currentState() {
			return appState.current
		},
		addEventListener: (_type: string, listener: (state: string) => void) => {
			appState.listeners.add(listener)

			return { remove: () => appState.listeners.delete(listener) }
		}
	}
}))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/features/chats/chats", () => ({ default: { updateLastFocusTimesNow } }))
vi.mock("@/features/chats/queries/useChats.query", () => ({ chatsQueryGet: () => cachedChats.current }))

import { isChatWatched, READ_POSITION_WRITE_DELAY_MS, scheduleReadPositionWrite, watchChat } from "@/features/chats/watchedChat"
import useAppStore from "@/stores/useApp.store"
import events from "@/lib/events"
import logger from "@/lib/logger"

function setAppState(next: string): void {
	appState.current = next

	for (const listener of appState.listeners) {
		listener(next)
	}
}

beforeEach(() => {
	vi.useFakeTimers()
	updateLastFocusTimesNow.mockReset().mockResolvedValue([])
	vi.mocked(logger.warn).mockClear()
	appState.current = "active"
	cachedChats.current = [{ uuid: "a" }, { uuid: "b" }]
	useAppStore.setState({ biometricUnlocked: true })
})

afterEach(() => {
	events.emit("logout")
	vi.useRealTimers()
})

describe("isChatWatched", () => {
	it("holds for the focused chat of an unlocked app in front", () => {
		const leave = watchChat("a")

		expect(isChatWatched("a")).toBe(true)
		expect(isChatWatched("b")).toBe(false)

		useAppStore.setState({ biometricUnlocked: false })
		expect(isChatWatched("a")).toBe(false)

		useAppStore.setState({ biometricUnlocked: true })
		setAppState("inactive")
		expect(isChatWatched("a")).toBe(false)

		setAppState("active")
		leave()
		expect(isChatWatched("a")).toBe(false)
		expect(appState.listeners.size).toBe(0)
	})

	it("keeps the chat opened last when the earlier one loses focus after it", () => {
		const leaveA = watchChat("a")
		const leaveB = watchChat("b")

		leaveA()
		expect(isChatWatched("b")).toBe(true)

		leaveB()
	})
})

describe("the read position write", () => {
	it("goes out once, after the burst's last message", () => {
		const leave = watchChat("a")

		scheduleReadPositionWrite("a")
		vi.advanceTimersByTime(READ_POSITION_WRITE_DELAY_MS - 1)
		scheduleReadPositionWrite("a")
		vi.advanceTimersByTime(READ_POSITION_WRITE_DELAY_MS - 1)
		expect(updateLastFocusTimesNow).not.toHaveBeenCalled()

		vi.advanceTimersByTime(1)
		expect(updateLastFocusTimesNow).toHaveBeenCalledExactlyOnceWith({ chats: [{ uuid: "a" }] })

		leave()
		expect(updateLastFocusTimesNow).toHaveBeenCalledTimes(1)
	})

	it("goes out at once when the chat is left or the app goes to the background", () => {
		const leaveA = watchChat("a")

		scheduleReadPositionWrite("a")
		leaveA()
		expect(updateLastFocusTimesNow).toHaveBeenCalledTimes(1)

		const leaveB = watchChat("b")

		scheduleReadPositionWrite("b")
		setAppState("background")
		expect(updateLastFocusTimesNow).toHaveBeenCalledTimes(2)

		vi.runAllTimers()
		leaveB()
		expect(updateLastFocusTimesNow).toHaveBeenCalledTimes(2)
	})

	it("is dropped at logout and for a chat no longer listed", () => {
		const leave = watchChat("a")

		scheduleReadPositionWrite("a")
		events.emit("logout")
		vi.runAllTimers()

		cachedChats.current = []
		scheduleReadPositionWrite("a")
		vi.runAllTimers()
		leave()

		expect(updateLastFocusTimesNow).not.toHaveBeenCalled()
	})

	it("only logs a failure", async () => {
		updateLastFocusTimesNow.mockRejectedValueOnce(new Error("offline"))
		scheduleReadPositionWrite("a")

		await vi.runAllTimersAsync()

		expect(logger.warn).toHaveBeenCalledTimes(1)
	})
})
