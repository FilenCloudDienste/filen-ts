import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createNetworkNudge, NET_POLL_MS, RESUME_REPEAT_MS } from "../main/networkNudge.ts"

describe("createNetworkNudge", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("polls only while watching and nudges on a flip from offline to online", () => {
		const online = [false, false, true, true, false, true]
		const isOnline = vi.fn(() => online.shift() ?? true)
		const nudge = vi.fn()
		const watch = createNetworkNudge({ isOnline, nudge, setOnline: vi.fn() })

		// Baseline: offline, no nudge for it.
		watch.setWatching(true)
		expect(isOnline).toHaveBeenCalledOnce()
		expect(nudge).not.toHaveBeenCalled()

		const nudgesAfterEachPoll = [0, 1, 1, 1, 2]

		for (const expected of nudgesAfterEachPoll) {
			vi.advanceTimersByTime(NET_POLL_MS)
			expect(nudge).toHaveBeenCalledTimes(expected)
		}

		watch.setWatching(false)
		isOnline.mockClear()
		vi.advanceTimersByTime(NET_POLL_MS * 3)
		expect(isOnline).not.toHaveBeenCalled()
	})

	it("watching again reads a fresh baseline: a flip while unwatched is no nudge", () => {
		const online = [false, true, true]
		const isOnline = vi.fn(() => online.shift() ?? true)
		const nudge = vi.fn()
		const watch = createNetworkNudge({ isOnline, nudge, setOnline: vi.fn() })

		watch.setWatching(true)
		watch.setWatching(false)
		watch.setWatching(true)
		expect(isOnline).toHaveBeenCalledTimes(2)
		vi.advanceTimersByTime(NET_POLL_MS * 3)
		expect(nudge).not.toHaveBeenCalled()
	})

	it("a resume nudges now and once more after the repeat delay", () => {
		const nudge = vi.fn()
		const watch = createNetworkNudge({ isOnline: () => true, nudge, setOnline: vi.fn() })

		watch.resumed()
		expect(nudge).toHaveBeenCalledTimes(1)
		vi.advanceTimersByTime(RESUME_REPEAT_MS - 1)
		expect(nudge).toHaveBeenCalledTimes(1)
		vi.advanceTimersByTime(1)
		expect(nudge).toHaveBeenCalledTimes(2)
	})

	it("a second resume replaces the pending repeat", () => {
		const nudge = vi.fn()
		const watch = createNetworkNudge({ isOnline: () => true, nudge, setOnline: vi.fn() })

		watch.resumed()
		vi.advanceTimersByTime(5000)
		watch.resumed()
		expect(nudge).toHaveBeenCalledTimes(2)
		vi.advanceTimersByTime(RESUME_REPEAT_MS)
		expect(nudge).toHaveBeenCalledTimes(3)
		vi.advanceTimersByTime(RESUME_REPEAT_MS)
		expect(nudge).toHaveBeenCalledTimes(3)
	})

	it("stop ends the poll and the pending repeat for good", () => {
		const isOnline = vi.fn(() => false)
		const nudge = vi.fn()
		const watch = createNetworkNudge({ isOnline, nudge, setOnline: vi.fn() })

		watch.setWatching(true)
		watch.resumed()
		watch.stop()
		vi.advanceTimersByTime(60_000)
		expect(nudge).toHaveBeenCalledTimes(1)
		expect(isOnline).toHaveBeenCalledTimes(1)

		watch.setWatching(true)
		watch.resumed()
		vi.advanceTimersByTime(60_000)
		expect(nudge).toHaveBeenCalledTimes(1)
		expect(isOnline).toHaveBeenCalledTimes(1)
	})

	it("watching twice keeps one poll", () => {
		const isOnline = vi.fn(() => true)
		const watch = createNetworkNudge({ isOnline, nudge: vi.fn(), setOnline: vi.fn() })

		watch.setWatching(true)
		watch.setWatching(true)
		vi.advanceTimersByTime(NET_POLL_MS)
		expect(isOnline).toHaveBeenCalledTimes(2)
	})

	it("tells setOnline the baseline and each flip, never a repeat", () => {
		const online = [false, false, true, true, false]
		const isOnline = vi.fn(() => online.shift() ?? false)
		const setOnline = vi.fn()
		const watch = createNetworkNudge({ isOnline, nudge: vi.fn(), setOnline })

		watch.setWatching(true)
		expect(setOnline.mock.calls).toEqual([[false]])

		vi.advanceTimersByTime(NET_POLL_MS * 4)
		expect(setOnline.mock.calls).toEqual([[false], [true], [false]])
		watch.stop()
	})
})
