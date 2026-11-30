import { afterEach, describe, expect, it, vi } from "vitest"

const { health } = vi.hoisted(() => ({ health: vi.fn<() => Promise<void>>() }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { health } }))

import { classifyProbeError, isProbeCallPending, probeGateway } from "@/lib/sdk/reachabilityProbe"

function sdkError(kind: string): { species: "sdk"; kind: string; label: string; message: string } {
	return { species: "sdk", kind, label: "", message: "" }
}

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void } {
	let resolve: () => void = () => undefined
	let reject: (e: unknown) => void = () => undefined
	const promise = new Promise<void>((res, rej) => {
		resolve = res
		reject = rej
	})

	return { promise, resolve, reject }
}

afterEach(() => {
	vi.clearAllMocks()
})

describe("reachability probe", () => {
	it("classifies an SDK network failure as unreachable, a TLS failure as unverified, an API answer as reachable, a plain error or Cancelled as inconclusive", () => {
		expect(classifyProbeError(sdkError("Reqwest"))).toBe("unreachable")
		expect(classifyProbeError(sdkError("TlsVerification"))).toBe("unverified")
		expect(classifyProbeError(sdkError("Unauthenticated"))).toBe("reachable")
		expect(classifyProbeError(sdkError("Cancelled"))).toBe("inconclusive")
		expect(classifyProbeError({ species: "plain", label: "", message: "" })).toBe("inconclusive")
	})

	it("answers reachable when health resolves", async () => {
		health.mockResolvedValueOnce(undefined)

		await expect(probeGateway(new AbortController().signal)).resolves.toBe("reachable")
		expect(health).toHaveBeenCalledTimes(1)
	})

	it("answers inconclusive when the signal aborts first, and swallows the late rejection", async () => {
		const call = deferred()
		const unhandled = vi.fn()

		process.on("unhandledRejection", unhandled)

		try {
			health.mockReturnValueOnce(call.promise)

			const controller = new AbortController()
			const outcome = probeGateway(controller.signal)

			controller.abort()

			await expect(outcome).resolves.toBe("inconclusive")

			call.reject(sdkError("Reqwest"))

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(unhandled).not.toHaveBeenCalled()
		} finally {
			process.off("unhandledRejection", unhandled)
		}
	})

	it("a probe started while the live probe's call is pending shares it", async () => {
		const call = deferred()

		health.mockReturnValueOnce(call.promise)

		const first = probeGateway(new AbortController().signal)
		const second = probeGateway(new AbortController().signal)

		expect(health).toHaveBeenCalledTimes(1)
		expect(isProbeCallPending()).toBe(true)

		call.resolve()

		await expect(first).resolves.toBe("reachable")
		await expect(second).resolves.toBe("reachable")
		expect(isProbeCallPending()).toBe(false)
	})

	it("a probe that gave up abandons its call: the next probe sends a fresh one, never more than two alive", async () => {
		const calls = [deferred(), deferred(), deferred()]

		for (const call of calls) {
			health.mockReturnValueOnce(call.promise)
		}

		// Probe 1 gives up: its call is abandoned, nothing is pending for the live probe.
		const first = new AbortController()
		const firstOutcome = probeGateway(first.signal)

		first.abort()

		await expect(firstOutcome).resolves.toBe("inconclusive")
		expect(isProbeCallPending()).toBe(false)

		// Probe 2 sends a fresh call.
		const second = new AbortController()
		const secondOutcome = probeGateway(second.signal)

		expect(health).toHaveBeenCalledTimes(2)

		// Probe 2 gives up while call 1 is still outstanding: call 2 stays shared.
		second.abort()

		await expect(secondOutcome).resolves.toBe("inconclusive")

		const third = new AbortController()
		const thirdOutcome = probeGateway(third.signal)

		expect(health).toHaveBeenCalledTimes(2)

		// Call 1 settles: a slot is free again, so the next probe that gives up frees call 2.
		calls[0]?.reject(sdkError("Reqwest"))
		await new Promise(resolve => setTimeout(resolve, 0))

		third.abort()

		await expect(thirdOutcome).resolves.toBe("inconclusive")

		const fourth = probeGateway(new AbortController().signal)

		expect(health).toHaveBeenCalledTimes(3)

		calls[2]?.resolve()

		await expect(fourth).resolves.toBe("reachable")

		calls[1]?.resolve()
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(isProbeCallPending()).toBe(false)
	})
})
