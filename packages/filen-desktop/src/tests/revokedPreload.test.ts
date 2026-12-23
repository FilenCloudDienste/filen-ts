import { describe, expect, it, vi } from "vitest"
import { createRevokedListeners } from "../preload/revoked.ts"

describe("session revocations in the preload", () => {
	it("replays one the page was not listening for yet and delivers later ones until unsubscribed", () => {
		const revoked = createRevokedListeners()

		revoked.receive()

		const callback = vi.fn()
		const unsubscribe = revoked.subscribe(callback)

		expect(callback).toHaveBeenCalledTimes(1)

		revoked.receive()
		expect(callback).toHaveBeenCalledTimes(2)

		unsubscribe()
		revoked.receive()
		expect(callback).toHaveBeenCalledTimes(2)
	})

	// The boot already finished that sign-out; the shell mounted after the next sign-in must not end the new session.
	it("forgets one once the page stored another session, but still delivers that one's own", () => {
		const revoked = createRevokedListeners()

		revoked.receive()
		revoked.sessionStored()

		const callback = vi.fn()

		revoked.subscribe(callback)
		expect(callback).not.toHaveBeenCalled()

		revoked.receive()
		expect(callback).toHaveBeenCalledTimes(1)
	})
})
