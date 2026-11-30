import { describe, expect, it, vi } from "vitest"
import { createReachability } from "../native/reachability.ts"

describe("createReachability", () => {
	it("calls back once per outage, whichever source reports it", () => {
		const onReturn = vi.fn()
		const r = createReachability(onReturn)

		r.returned()
		expect(onReturn).not.toHaveBeenCalled()

		r.lost()
		r.lost()
		r.returned()
		r.returned()
		expect(onReturn).toHaveBeenCalledOnce()

		r.lost()
		r.returned()
		expect(onReturn).toHaveBeenCalledTimes(2)
	})

	it("a nudge from main counts as a return, with or without an outage reported", () => {
		const onReturn = vi.fn()
		const r = createReachability(onReturn)

		r.nudged()
		expect(onReturn).toHaveBeenCalledOnce()

		r.lost()
		r.nudged()
		r.returned()
		expect(onReturn).toHaveBeenCalledTimes(3)

		r.returned()
		expect(onReturn).toHaveBeenCalledTimes(3)
	})

	it("a nudge before the server is reachable leaves the outage for the real return", () => {
		const onReturn = vi.fn()
		const r = createReachability(onReturn)

		r.lost()
		r.nudged()
		r.nudged()
		expect(onReturn).toHaveBeenCalledTimes(2)

		r.returned()
		expect(onReturn).toHaveBeenCalledTimes(3)

		r.returned()
		expect(onReturn).toHaveBeenCalledTimes(3)
	})
})
