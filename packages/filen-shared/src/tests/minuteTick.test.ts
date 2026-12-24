import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { createMinuteTick, minuteStamp } from "@filen/shared"

const MINUTE_MS = 60_000
// A minute-aligned instant, so every expectation below reads as a plain offset from it.
const BASE = 1_700_000_040_000

beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(BASE + 2_123)
})

afterEach(() => {
	vi.useRealTimers()
})

describe("minuteStamp", () => {
	it("truncates to the minute", () => {
		expect(minuteStamp(BASE)).toBe(BASE)
		expect(minuteStamp(BASE + MINUTE_MS - 1)).toBe(BASE)
		expect(minuteStamp(BASE + MINUTE_MS)).toBe(BASE + MINUTE_MS)
	})
})

describe("createMinuteTick", () => {
	it("notifies every listener on each minute boundary, over one timer", () => {
		const tick = createMinuteTick()
		const first = vi.fn()
		const second = vi.fn()

		tick.subscribe(first)
		vi.advanceTimersByTime(10_000)
		tick.subscribe(second)

		expect(vi.getTimerCount()).toBe(1)
		expect(tick.getSnapshot()).toBe(BASE)

		vi.advanceTimersByTime(MINUTE_MS - 12_123 - 1)
		expect(first).not.toHaveBeenCalled()

		vi.advanceTimersByTime(1)
		expect(first).toHaveBeenCalledTimes(1)
		expect(second).toHaveBeenCalledTimes(1)
		expect(tick.getSnapshot()).toBe(BASE + MINUTE_MS)

		vi.advanceTimersByTime(MINUTE_MS)
		expect(first).toHaveBeenCalledTimes(2)
	})

	it("holds no timer once the last listener is gone", () => {
		const tick = createMinuteTick()
		const stopFirst = tick.subscribe(vi.fn())
		const stopSecond = tick.subscribe(vi.fn())

		stopFirst()
		expect(vi.getTimerCount()).toBe(1)

		stopSecond()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("holds no timer while paused, and notifies at once when resumed", () => {
		let setRunning: (running: boolean) => void = () => {}
		const tick = createMinuteTick(set => {
			setRunning = set

			return () => {}
		})
		const listener = vi.fn()

		tick.subscribe(listener)
		setRunning(false)
		expect(vi.getTimerCount()).toBe(0)

		vi.advanceTimersByTime(5 * MINUTE_MS)
		tick.subscribe(vi.fn())
		expect(listener).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)

		setRunning(true)
		expect(listener).toHaveBeenCalledTimes(1)
		expect(vi.getTimerCount()).toBe(1)

		vi.advanceTimersByTime(MINUTE_MS)
		expect(listener).toHaveBeenCalledTimes(2)
	})

	it("watches only while there are listeners, and does not carry a pause over to the next ones", () => {
		const unwatch = vi.fn()
		const watch = vi.fn((setRunning: (running: boolean) => void) => {
			if (watch.mock.calls.length === 1) {
				setRunning(false)
			}

			return unwatch
		})
		const tick = createMinuteTick(watch)

		expect(watch).not.toHaveBeenCalled()

		const stopFirst = tick.subscribe(vi.fn())
		const stopSecond = tick.subscribe(vi.fn())

		expect(watch).toHaveBeenCalledTimes(1)
		expect(vi.getTimerCount()).toBe(0)

		stopFirst()
		expect(unwatch).not.toHaveBeenCalled()

		stopSecond()
		expect(unwatch).toHaveBeenCalledTimes(1)

		tick.subscribe(vi.fn())
		expect(watch).toHaveBeenCalledTimes(2)
		expect(vi.getTimerCount()).toBe(1)
	})
})
