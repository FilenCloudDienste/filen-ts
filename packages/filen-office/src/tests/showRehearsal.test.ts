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

	it("holds every time on the end screen and times the slide that comes back", () => {
		const clock = new RehearsalClock(0)

		clock.show(A, 0)
		clock.show(B, 10_000)
		clock.leave(12_000)
		clock.leave(13_000)

		expect(clock.paused).toBe(false)
		expect(clock.slideMs(20_000)).toBe(2_000)
		expect(clock.totalMs(20_000)).toBe(12_000)

		// Nothing is on stage to be timed again.
		clock.repeat(20_000)
		expect(clock.totalMs(20_000)).toBe(12_000)

		clock.show(A, 30_000)
		expect(clock.slideMs(31_000)).toBe(1_000)
		expect(clock.totalMs(31_000)).toBe(13_000)

		clock.pause(31_000)
		clock.resume(40_000)
		clock.leave(42_000)
		// Ending on the end screen adds nothing.
		clock.stop(90_000)

		expect(clock.totalMs(99_000)).toBe(15_000)
		expect(clock.timings()).toEqual(
			new Map([
				[A, 3_000],
				[B, 2_000]
			])
		)
	})

	it("keeps a pause through the end screen, and pauses and resumes there without timing it", () => {
		const clock = new RehearsalClock(0)

		clock.show(A, 0)
		clock.pause(2_000)
		clock.leave(5_000)
		clock.show(B, 8_000)

		expect(clock.paused).toBe(true)
		expect(clock.slideMs(9_000)).toBe(0)
		expect(clock.totalMs(9_000)).toBe(2_000)

		clock.resume(10_000)
		clock.leave(11_000)
		clock.pause(12_000)
		expect(clock.paused).toBe(true)
		clock.resume(15_000)
		expect(clock.paused).toBe(false)
		expect(clock.slideMs(16_000)).toBe(1_000)
		expect(clock.totalMs(16_000)).toBe(3_000)

		clock.pause(16_000)
		clock.show(A, 20_000)
		expect(clock.slideMs(21_000)).toBe(0)
		clock.stop(22_000)

		expect(clock.totalMs(30_000)).toBe(3_000)
		expect(clock.timings()).toEqual(
			new Map([
				[A, 0],
				[B, 1_000]
			])
		)
	})

	it("keeps a slide's time when a return to it from the end screen is only passed through", () => {
		const passed = new RehearsalClock(0)

		passed.show(A, 0)
		passed.show(B, 10_000)
		passed.leave(30_000)
		passed.show(B, 40_000, true)
		passed.show(A, 40_600)
		passed.stop(45_600)

		expect(passed.timings()).toEqual(
			new Map([
				[A, 5_000],
				[B, 20_000]
			])
		)

		// Stayed on, or repeated: this visit is its time.
		for (const repeated of [false, true]) {
			const stayed = new RehearsalClock(0)

			stayed.show(B, 0)
			stayed.leave(20_000)
			stayed.show(B, 30_000, true)

			if (repeated) stayed.repeat(34_500)

			stayed.stop(35_000)

			expect(stayed.timings()).toEqual(new Map([[B, repeated ? 1_000 : 5_000]]))
		}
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
