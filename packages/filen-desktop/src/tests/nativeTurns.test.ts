import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import type { ManagedFuture } from "@filen/sdk-rs"
import { createTransferRegistry, transferOps } from "../native/transfers.ts"
import { memoryFs } from "./fileFakes.ts"
import { FakeFileTurns, FakePauseSignal, FakeTransferClient, fakeTransferSdk } from "./nativeFakes.ts"

const A = "0d3c6b1e-8f4a-4c2d-9b7e-5a1f3e2d4c6b"
const B = "1e4d7c2f-9a5b-4d3e-8c8f-6b2a4f3e5d7c"
const C = "2f5e8d3a-0b6c-4e4f-9d9a-7c3b5a4f6e8d"

function setup(cap = 1) {
	const turns = new FakeFileTurns(cap)
	const client = new FakeTransferClient()
	const takeFileTurn = vi.fn(turns.take)
	const registry = createTransferRegistry({
		client: Object.assign(client, { takeFileTurn }) as unknown as FakeTransferClient,
		sdk: fakeTransferSdk,
		fs: { ...memoryFs().fs, copyRange: () => Promise.reject(new Error("no copy expected")) },
		quarantine: { mark: () => Promise.resolve() },
		offline: null,
		offlineFile: null,
		openCopiesDir: path.resolve("open"),
		platform: "darwin",
		post: () => undefined,
		onAuthFailed: () => undefined,
		log: { warn: () => undefined }
	})
	const futures = () => takeFileTurn.mock.calls.map(([future]) => future)

	return { turns, client, registry, takeFileTurn, futures, ops: transferOps(registry, client) }
}

// What each take did by now: "held" once resolved.
function track(taking: Promise<unknown>): { state: string } {
	const tracked = { state: "waiting" }

	taking.then(
		() => {
			tracked.state = "held"
		},
		(error: unknown) => {
			tracked.state = `rejected: ${String(error)}`
		}
	)

	return tracked
}

const flush = () => new Promise(resolve => setImmediate(resolve))

describe("host file turns", () => {
	it("gives turns in the order they were taken, one per released place", async () => {
		const { registry, turns } = setup(1)
		const a = track(registry.takeTurn(A, false))
		const b = track(registry.takeTurn(B, false))
		const c = track(registry.takeTurn(C, false))

		await flush()
		expect([a.state, b.state, c.state]).toEqual(["held", "waiting", "waiting"])
		// Turns are not transfers of the host's own.
		expect(registry.active()).toBe(0)

		registry.releaseTurns([A])
		await flush()
		expect([b.state, c.state]).toEqual(["held", "waiting"])

		registry.releaseTurns([B])
		await flush()
		expect(c.state).toBe("held")
		expect(turns.held).toBe(1)
	})

	it("a release while in line drops it and resolves its take as not held; a second release is a no-op", async () => {
		const { registry, turns } = setup(1)

		track(registry.takeTurn(A, false))

		const b = registry.takeTurn(B, false)

		await flush()
		registry.releaseTurns([B, B])

		await expect(b).resolves.toBe("released")
		expect(turns.held).toBe(1)

		registry.releaseTurns([A, A])
		expect(turns.held).toBe(0)
		expect(turns.given[0]?.released).toBe(true)
	})

	it("takes a turn paused when asked, and forwards pause and resume to its signal", async () => {
		const { registry, futures } = setup(1)

		track(registry.takeTurn(A, true))
		await flush()

		const pause = (futures()[0] as ManagedFuture).pauseSignal as unknown as FakePauseSignal

		expect(pause.isPaused()).toBe(true)
		registry.pauseTurn(A, false)
		expect(pause.isPaused()).toBe(false)
		registry.pauseTurn(A, true)
		expect(pause.isPaused()).toBe(true)
		// Unknown ids are ignored.
		registry.pauseTurn(B, false)
	})

	it("abortAll gives back every turn, held or in line, and refuses new ones", async () => {
		const { registry, turns } = setup(1)

		track(registry.takeTurn(A, false))

		const b = track(registry.takeTurn(B, true))

		await flush()
		registry.abortAll()
		await flush()

		expect(turns.held).toBe(0)
		expect(b.state).toBe("held")
		await expect(registry.takeTurn(C, false)).rejects.toThrow("transfers stopped")
	})

	it("refuses a second take of an id, and answers unsupported on an addon without file turns", async () => {
		const { registry } = setup(1)

		track(registry.takeTurn(A, false))
		await expect(registry.takeTurn(A, false)).rejects.toThrow("already taken")

		const bare = createTransferRegistry({
			client: new FakeTransferClient(),
			sdk: fakeTransferSdk,
			fs: { ...memoryFs().fs, copyRange: () => Promise.reject(new Error("no copy expected")) },
			quarantine: { mark: () => Promise.resolve() },
			offline: null,
			offlineFile: null,
			openCopiesDir: path.resolve("open"),
			platform: "darwin",
			post: () => undefined,
			onAuthFailed: () => undefined,
			log: { warn: () => undefined }
		})

		await expect(bare.takeTurn(A, false)).resolves.toBe("unsupported")
	})

	it("keeps a pause state or release that came before its take for the take", async () => {
		const { registry, futures } = setup(1)

		registry.pauseTurn(A, false)
		registry.pauseTurn(A, true)
		track(registry.takeTurn(A, false))
		await flush()
		expect(((futures()[0] as ManagedFuture).pauseSignal as unknown as FakePauseSignal).isPaused()).toBe(true)

		registry.releaseTurns([B])
		registry.pauseTurn(B, false)
		await expect(registry.takeTurn(B, false)).resolves.toBe("released")
		expect(futures()).toHaveLength(1)
	})

	it("serves the turn ops", async () => {
		const { ops, turns } = setup(1)

		await expect(ops.transfersTakeTurn({ id: A, paused: false })).resolves.toEqual({ turn: "held" })
		await expect(ops.transfersPauseTurn({ id: A, paused: true })).resolves.toBeNull()
		await expect(ops.transfersReleaseTurns({ ids: [A] })).resolves.toBeNull()
		expect(turns.held).toBe(0)
	})
})
