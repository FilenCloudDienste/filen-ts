import { afterEach, describe, expect, it, vi } from "vitest"
import {
	noteConnectivityEvidence,
	noteSdkRejection,
	noteSessionRejection,
	setSdkRejectionObserver,
	setSessionSuspectListener
} from "@/lib/sdk/sessionHealth"

const ENDED = { species: "sdk", kind: "Unauthenticated", label: "", message: "" }

const offs: (() => void)[] = []

afterEach(() => {
	for (const off of offs.splice(0)) {
		off()
	}
})

describe("sdk rejection observer", () => {
	it("hands every rejection to the observer and still reports an Unauthenticated one", () => {
		const observer = vi.fn()
		const listener = vi.fn()

		offs.push(setSdkRejectionObserver(observer), setSessionSuspectListener(listener))

		const network = { species: "sdk", kind: "Reqwest", label: "", message: "" }
		const plain = new Error("x")

		noteSdkRejection(network)
		noteSdkRejection(plain)
		noteSdkRejection(ENDED)

		expect(observer.mock.calls).toEqual([[network], [plain], [ENDED]])
		expect(listener).toHaveBeenCalledTimes(1)
	})

	it("connectivity evidence reaches the observer only, never the session check", () => {
		const observer = vi.fn()
		const listener = vi.fn()

		offs.push(setSdkRejectionObserver(observer), setSessionSuspectListener(listener))

		noteConnectivityEvidence(ENDED)

		expect(observer).toHaveBeenCalledWith(ENDED)
		expect(listener).not.toHaveBeenCalled()
	})

	it("a session-only rejection reaches the session check, never the observer", () => {
		const observer = vi.fn()
		const listener = vi.fn()

		offs.push(setSdkRejectionObserver(observer), setSessionSuspectListener(listener))

		noteSessionRejection(ENDED)

		expect(listener).toHaveBeenCalledTimes(1)
		expect(observer).not.toHaveBeenCalled()
	})

	it("a replaced observer's unsubscribe leaves the newer one in place", () => {
		const first = vi.fn()
		const second = vi.fn()
		const offFirst = setSdkRejectionObserver(first)

		offs.push(setSdkRejectionObserver(second))
		offFirst()

		noteConnectivityEvidence("e")

		expect(first).not.toHaveBeenCalled()
		expect(second).toHaveBeenCalledWith("e")
	})
})
