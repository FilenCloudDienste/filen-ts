import { describe, expect, it } from "vitest"
import { slideRef, type ShowSettings } from "../core/presentation/model"
import { RehearsalClock, rehearsalTime, rehearsedTimingsOp } from "../react/presentation/show/rehearsal"

// Rehearse Timings' clock: each slide's last visit timed, pause and repeat, the end screen stopping it, whole seconds
// kept; and the op that keeps the timings.

const A = slideRef(1)
const B = slideRef(2)
const SHOW: ShowSettings = { kind: "present", loop: false, showAnimation: true, useTimings: false, range: { kind: "all" } }

describe("rehearsal clock", () => {
	it("times each slide's last visit, leaving pauses out of every time", () => {
		const clock = new RehearsalClock(0)

		clock.show(A, 100)
		clock.show(B, 2_600)
		expect(clock.slideMs(3_000)).toBe(400)

		clock.pause(3_000)
		expect(clock.paused).toBe(true)
		expect(clock.slideMs(60_000)).toBe(400)
		expect(clock.totalMs(60_000)).toBe(3_000)

		clock.resume(60_000)
		// Back to the first slide: its time is this visit's.
		clock.show(A, 61_000)
		clock.stop(64_400)

		expect(clock.timings()).toEqual(
			new Map([
				[A, 3_000],
				[B, 1_000]
			])
		)
		expect(clock.totalMs(99_999)).toBe(7_400)
	})

	it("times the current slide again from zero, taking its time out of the total", () => {
		const clock = new RehearsalClock(0)

		clock.show(A, 0)
		clock.repeat(5_000)
		expect(clock.slideMs(5_000)).toBe(0)
		expect(clock.totalMs(7_000)).toBe(2_000)

		clock.stop(7_000)
		clock.show(B, 8_000)

		expect(clock.timings()).toEqual(new Map([[A, 2_000]]))
	})

	it("keeps at most PowerPoint's longest advance time", () => {
		const clock = new RehearsalClock(0)

		clock.show(A, 0)
		clock.stop(100_000_000)

		expect(clock.timings().get(A)).toBe(86_399_000)
	})
})

describe("keeping rehearsed timings", () => {
	it("sets the slides' advance times and the show to use them, in one step", () => {
		const timings = new Map([
			[A, 4_000],
			[B, 0]
		])

		expect(rehearsedTimingsOp(timings, SHOW)).toEqual({
			family: "batch",
			kind: "batch",
			ops: [
				{
					family: "transition",
					kind: "setAdvance",
					timings: [
						{ slide: A, afterMs: 4_000 },
						{ slide: B, afterMs: 0 }
					]
				},
				{ family: "presentation", kind: "setShow", show: { ...SHOW, useTimings: true } }
			]
		})
		expect(rehearsedTimingsOp(timings, { ...SHOW, useTimings: true })).toMatchObject({ family: "transition", kind: "setAdvance" })
		expect(rehearsedTimingsOp(new Map(), SHOW)).toBeUndefined()
	})

	it("shows times as m:ss, and h:mm:ss from an hour", () => {
		expect(rehearsalTime(0)).toBe("0:00")
		expect(rehearsalTime(65_900)).toBe("1:05")
		expect(rehearsalTime(3_726_000)).toBe("1:02:06")
	})
})
