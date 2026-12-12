import { describe, it, expect } from "vitest"
import { retryStateLabelKey, transfersRetryState } from "@/features/transfers/retryState"

describe("retryStateLabelKey", () => {
	it("names each state", () => {
		expect(retryStateLabelKey("retrying")).toBe("transfers_status_retrying")
		expect(retryStateLabelKey("waitingForNetwork")).toBe("transfers_status_waiting_for_network")
	})
})

describe("transfersRetryState", () => {
	it("is null when nothing waits", () => {
		expect(transfersRetryState([])).toBeNull()
		expect(transfersRetryState([{ paused: false }])).toBeNull()
	})

	it("prefers waiting for the network over retrying", () => {
		expect(
			transfersRetryState([
				{ paused: false, retryState: "retrying" },
				{ paused: false, retryState: "waitingForNetwork" }
			])
		).toBe("waitingForNetwork")
		expect(transfersRetryState([{ paused: false, retryState: "retrying" }, { paused: false }])).toBe("retrying")
	})

	it("ignores paused transfers", () => {
		expect(transfersRetryState([{ paused: true, retryState: "waitingForNetwork" }])).toBeNull()
	})
})
