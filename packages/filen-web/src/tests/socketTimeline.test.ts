import { describe, expect, it } from "vitest"
import { SocketTimeline, formatElapsed } from "@/lib/sdk/socketTimeline"

describe("formatElapsed", () => {
	it("picks the unit by magnitude", () => {
		expect(formatElapsed(0)).toBe("0ms")
		expect(formatElapsed(849.6)).toBe("850ms")
		expect(formatElapsed(25_000)).toBe("25.0s")
		expect(formatElapsed(59_949)).toBe("59.9s")
		expect(formatElapsed(65_000)).toBe("1m 05s")
		expect(formatElapsed(3_599_999)).toBe("59m 59s")
		expect(formatElapsed(3_720_000)).toBe("1h 02m")
	})

	it("clamps a negative span to zero", () => {
		expect(formatElapsed(-5)).toBe("0ms")
	})
})

describe("SocketTimeline", () => {
	it("reports a first connect, then the live time and the downtime of each outage", () => {
		const timeline = new SocketTimeline()

		expect(timeline.transition("authSuccess", 1000)).toEqual({ firstConnect: true })
		expect(timeline.transition("reconnecting", 26_000)).toEqual({ liveFor: "25.0s" })
		expect(timeline.transition("authSuccess", 27_000)).toEqual({ downFor: "1.0s" })
	})

	it("measures an outage from its first drop when it drops again before authenticating", () => {
		const timeline = new SocketTimeline()

		timeline.transition("authSuccess", 0)
		timeline.transition("reconnecting", 10_000)

		expect(timeline.transition("reconnecting", 40_000)).toEqual({ downFor: "30.0s", stillDown: true })
		expect(timeline.transition("authFailed", 70_000)).toEqual({ downFor: "1m 00s", stillDown: true })
		expect(timeline.transition("authSuccess", 75_000)).toEqual({ downFor: "1m 05s" })
	})

	it("starts the outage at a drop that comes before any authSuccess", () => {
		const timeline = new SocketTimeline()

		expect(timeline.transition("reconnecting", 5000)).toEqual({})
		expect(timeline.transition("authSuccess", 7000)).toEqual({ downFor: "2.0s" })
	})

	it("reports a re-auth of a live session without restarting its live time", () => {
		const timeline = new SocketTimeline()

		timeline.transition("authSuccess", 0)

		expect(timeline.transition("authSuccess", 4000)).toEqual({ reauthenticated: true, liveFor: "4.0s" })
		expect(timeline.transition("reconnecting", 9000)).toEqual({ liveFor: "9.0s" })
	})

	it("treats the first authSuccess after a reset as a first connect", () => {
		const timeline = new SocketTimeline()

		timeline.transition("authSuccess", 0)
		timeline.transition("unsubscribed", 1000)
		timeline.reset()

		expect(timeline.transition("authSuccess", 2000)).toEqual({ firstConnect: true })
	})
})
