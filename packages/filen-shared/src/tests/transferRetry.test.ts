import { describe, expect, it } from "vitest"
import { sdkNetworkOnline, transferRetryStateOf } from "@filen/shared"

describe("transferRetryStateOf", () => {
	it("maps the SDK's network states in either casing", () => {
		expect(transferRetryStateOf("retrying")).toBe("retrying")
		expect(transferRetryStateOf("Retrying")).toBe("retrying")
		expect(transferRetryStateOf("waitingForNetwork")).toBe("waitingForNetwork")
		expect(transferRetryStateOf("WaitingForNetwork")).toBe("waitingForNetwork")
	})

	it("clears on resumed, ended and anything else", () => {
		expect(transferRetryStateOf("resumed")).toBeNull()
		expect(transferRetryStateOf("Resumed")).toBeNull()
		expect(transferRetryStateOf("ended")).toBeNull()
		expect(transferRetryStateOf("Ended")).toBeNull()
		expect(transferRetryStateOf("")).toBeNull()
	})
})

describe("sdkNetworkOnline", () => {
	it("is offline only when the interface is reported down", () => {
		expect(sdkNetworkOnline(false)).toBe(false)
		expect(sdkNetworkOnline(true)).toBe(true)
		expect(sdkNetworkOnline(null)).toBe(true)
	})
})
