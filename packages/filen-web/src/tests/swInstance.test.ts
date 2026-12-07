import { beforeEach, describe, expect, it, vi } from "vitest"

// The page's record of the service worker instance it hears from (lib/sw/instance.ts), fresh per test.
async function load() {
	vi.resetModules()

	const { noteSwInstance } = await import("@/lib/sw/instance")
	const { log } = await import("@/lib/log")

	return { noteSwInstance, lines: () => vi.mocked(log.info).mock.calls.map(([, msg]) => msg) }
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: 100_000 })

	return () => {
		vi.useRealTimers()
	}
})

describe("noteSwInstance", () => {
	it("logs the first instance heard, then only each change", async () => {
		const { noteSwInstance, lines } = await load()

		noteSwInstance({ ok: true, instance: "0a1b2c3d", startedAt: 40_000 })
		noteSwInstance({ ok: true, instance: "0a1b2c3d", startedAt: 40_000 })
		noteSwInstance({ ok: true, instance: "9f8e7d6c", startedAt: 99_000 })

		expect(lines()).toEqual(["sw instance id=0a1b2c3d upMs=60000", "sw instance changed 0a1b2c3d→9f8e7d6c upMs=1000"])
	})

	it("ignores an answer without an instance (an older worker) or with a malformed one", async () => {
		const { noteSwInstance, lines } = await load()

		noteSwInstance({ ok: true })
		noteSwInstance(null)
		noteSwInstance("0a1b2c3d")
		noteSwInstance({ instance: "not-an-id" })
		noteSwInstance({ instance: 42 })

		expect(lines()).toEqual([])

		noteSwInstance({ instance: "0a1b2c3d" })
		expect(lines()).toEqual(["sw instance id=0a1b2c3d"])
	})
})
