import { describe, expect, it, vi } from "vitest"
import { createConvergence } from "../native/convergence.ts"
import { REMOTE_ROOT } from "./nativeFakes.ts"

describe("createConvergence", () => {
	it("passes deleted roots on after settling their waiters as not converged", async () => {
		const deleted = vi.fn()
		const c = createConvergence(deleted)
		const waiting = c.awaitConverged(REMOTE_ROOT, 1000, new AbortController().signal)

		c.onMessages([{ tag: "SyncRootsDeleted", inner: { roots: [REMOTE_ROOT] } }])

		await expect(waiting).resolves.toBe(false)
		expect(deleted).toHaveBeenCalledWith([REMOTE_ROOT])
	})
})
