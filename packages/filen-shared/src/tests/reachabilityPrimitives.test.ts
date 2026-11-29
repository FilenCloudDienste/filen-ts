import { describe, expect, it, vi } from "vitest"
import { ConnectionTrust, REACHABILITY_PROBE, classifyProbeErrorKind, computeOnline } from "@filen/shared/reachability"
import { isCancelledErrorKind } from "@filen/shared"

describe("computeOnline", () => {
	it("is offline only on a definitive false", () => {
		expect(computeOnline(null, null)).toBe(true)
		expect(computeOnline(true, true)).toBe(true)
		expect(computeOnline(false, true)).toBe(false)
		expect(computeOnline(true, false)).toBe(false)
	})
})

describe("classifyProbeErrorKind", () => {
	it.each([
		[{ hasSdkError: false, kind: undefined }, "inconclusive"],
		[{ hasSdkError: true, kind: "Cancelled" }, "inconclusive"],
		[{ hasSdkError: true, kind: "TlsVerification" }, "unverified"],
		[{ hasSdkError: true, kind: "Reqwest" }, "unreachable"],
		[{ hasSdkError: true, kind: "RetryFailed" }, "unreachable"],
		[{ hasSdkError: true, kind: "Response" }, "unreachable"],
		[{ hasSdkError: true, kind: "Unauthenticated" }, "reachable"],
		[{ hasSdkError: true, kind: undefined }, "reachable"]
	] as const)("%o → %s", (input, expected) => {
		expect(classifyProbeErrorKind(input)).toBe(expected)
	})
})

describe("ConnectionTrust", () => {
	it("notifies once per change, never on a repeat", () => {
		const trust = new ConnectionTrust()
		const listener = vi.fn()

		trust.subscribe(listener)
		trust.markUnverified()
		trust.markUnverified()
		trust.clear()

		expect(listener).toHaveBeenCalledTimes(2)
		expect(trust.isUnverified()).toBe(false)
	})
})

it("keeps mobile's probe timing", () => {
	expect(REACHABILITY_PROBE).toEqual({ timeoutMs: 30_000, unreachableIntervalMs: 15_000, reachableIntervalMs: 60_000, minGapMs: 5_000 })
})

it("matches the Cancelled kind by name", () => {
	expect(isCancelledErrorKind("Cancelled")).toBe(true)
	expect(isCancelledErrorKind("cancelled")).toBe(false)
})
