import { afterEach, describe, expect, it, vi } from "vitest"

const { health } = vi.hoisted(() => ({ health: vi.fn<() => Promise<void>>() }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { health } }))

import { classifyProbeError, probeGateway } from "@/lib/sdk/reachabilityProbe"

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

	it("a probe started while an earlier health call is still pending sends no second request", async () => {
		const call = deferred()

		health.mockReturnValueOnce(call.promise)

		const first = new AbortController()
		const firstOutcome = probeGateway(first.signal)

		first.abort()

		await expect(firstOutcome).resolves.toBe("inconclusive")

		const second = probeGateway(new AbortController().signal)

		expect(health).toHaveBeenCalledTimes(1)

		call.resolve()

		await expect(second).resolves.toBe("reachable")

		// Settled: the next probe sends a request of its own.
		health.mockResolvedValueOnce(undefined)

		await expect(probeGateway(new AbortController().signal)).resolves.toBe("reachable")
		expect(health).toHaveBeenCalledTimes(2)
	})
})
