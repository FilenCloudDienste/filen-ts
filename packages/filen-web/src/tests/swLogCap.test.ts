import { afterEach, describe, expect, it, vi } from "vitest"
import { createLogCap, heldBackLine, logId } from "@/lib/sw/logCap"

afterEach(() => {
	vi.useRealTimers()
})

describe("createLogCap", () => {
	it("lets a window's first lines through and reports the rest once it ends, even when the burst ends in silence", () => {
		vi.useFakeTimers()

		const held: number[] = []
		const cap = createLogCap(2, 1_000, count => held.push(count))

		expect([cap(0), cap(10), cap(20), cap(999)]).toEqual([true, true, false, false])
		// Armed by the first line held back, at 20 ms into the window: due when it ends, 980 ms on.
		vi.advanceTimersByTime(979)
		expect(held).toEqual([])
		vi.advanceTimersByTime(1)
		expect(held).toEqual([2])

		expect([cap(1_000), cap(1_001)]).toEqual([true, true])
		vi.advanceTimersByTime(10_000)
		expect(held).toEqual([2])
	})

	it("runs no timer while nothing is held back", () => {
		vi.useFakeTimers()

		const cap = createLogCap(1, 1_000, () => undefined)

		cap(0)
		expect(vi.getTimerCount()).toBe(0)
		cap(1)
		expect(vi.getTimerCount()).toBe(1)
	})
})

describe("log text helpers", () => {
	it("cuts an id to its head and words a held-back count", () => {
		expect(logId("0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d")).toBe("0a1b2c3d")
		expect(heldBackLine("not found", 3)).toBe("not found: +3 more held back")
	})
})
