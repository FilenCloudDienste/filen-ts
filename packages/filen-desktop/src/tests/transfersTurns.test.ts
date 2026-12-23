import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import type { ManagedFuture } from "@filen/sdk-rs"
import { createFileTurns } from "../main/transfers/turns.ts"
import { createTransferRegistry, transferOps, type TransferOpHandlers } from "../native/transfers.ts"
import type { NativeOpArgs, TransfersOp } from "../shared/nativeProtocol.ts"
import { memoryFs } from "./fileFakes.ts"
import { FakeFileTurns, type FakePauseSignal, FakeTransferClient, fakeTransferSdk } from "./nativeFakes.ts"

const A = "0d3c6b1e-8f4a-4c2d-9b7e-5a1f3e2d4c6b"
const B = "1e4d7c2f-9a5b-4d3e-8c8f-6b2a4f3e5d7c"
const C = "2f5e8d3a-0b6c-4e4f-9d9a-7c3b5a4f6e8d"
const PAGE = 3
const OTHER_PAGE = 4

const UNAVAILABLE = { ok: false as const, error: { code: "hostUnavailable" as const } }

type Answer = { ok: true; value: unknown } | { ok: false; error: { code: string } }

// Main's broker against host registries on fake file turns, as the supervisor reaches them: `boot` starts a host (a new
// generation), `crash` ends it (its calls answer hostUnavailable), and a host `starting` holds callTransfers until it runs.
function setup(cap = 1, options: { turns?: boolean } = {}) {
	const host = { generation: 0, running: false, starting: false }
	let current: { generation: number; turns: FakeFileTurns; ops: TransferOpHandlers; takes: ManagedFuture[] } | null = null
	let startWaiters: (() => void)[] = []
	let inFlight = new Set<(answer: Answer) => void>()
	const sent: { op: TransfersOp; args: unknown }[] = []
	const warn = vi.fn()

	function forward<K extends TransfersOp>(op: K, args: NativeOpArgs<K>): Promise<Answer> {
		const target = current

		if (target === null) {
			return Promise.resolve(UNAVAILABLE)
		}

		sent.push({ op, args })

		return new Promise(resolve => {
			inFlight.add(resolve)
			;(target.ops[op] as (args: NativeOpArgs<K>) => Promise<unknown>)(args).then(
				value => {
					if (inFlight.delete(resolve)) {
						resolve({ ok: true, value })
					}
				},
				() => {
					if (inFlight.delete(resolve)) {
						resolve({ ok: false, error: { code: "unknown" } })
					}
				}
			)
		})
	}

	const supervisor = {
		callTransfers: vi.fn(async <K extends TransfersOp>(op: K, args: NativeOpArgs<K>) => {
			if (!host.running && host.starting) {
				await new Promise<void>(resolve => {
					startWaiters.push(resolve)
				})
			}

			return host.running ? forward(op, args) : UNAVAILABLE
		}),
		callTransfersIfRunning: vi.fn(<K extends TransfersOp>(op: K, args: NativeOpArgs<K>) =>
			host.running ? forward(op, args) : Promise.resolve(UNAVAILABLE)
		),
		ensure: vi.fn(),
		generation: () => host.generation
	}
	const downs: boolean[] = []
	const broker = createFileTurns({
		supervisor: supervisor as never,
		log: { warn },
		onHostDown: down => {
			downs.push(down)
		}
	})

	function boot(): void {
		const turns = new FakeFileTurns(cap)
		const takes: ManagedFuture[] = []
		const client = new FakeTransferClient()

		if (options.turns !== false) {
			Object.assign(client, {
				takeFileTurn: (future: ManagedFuture) => {
					takes.push(future)

					return turns.take(future)
				}
			})
		}

		const registry = createTransferRegistry({
			client,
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

		host.generation++
		host.running = true
		host.starting = false
		current = { generation: host.generation, turns, ops: transferOps(registry, client), takes }
		broker.hostChanged("running", host.generation)

		const waiters = startWaiters

		startWaiters = []

		for (const wake of waiters) {
			wake()
		}
	}

	// The host process exits: every call in flight answers hostUnavailable, and what it held is gone with it.
	function crash(): void {
		const calls = inFlight

		inFlight = new Set()
		host.running = false
		current = null

		for (const resolve of calls) {
			resolve(UNAVAILABLE)
		}

		broker.hostChanged("off", host.generation)
	}

	// The supervisor gave up on the host (a crash loop, a missing addon, a locked keychain).
	function fail(): void {
		host.running = false
		host.starting = false
		current = null
		broker.hostChanged("failed", host.generation)
	}

	const host$ = () => {
		if (current === null) {
			throw new Error("no host")
		}

		return current
	}
	const takesSent = () => sent.filter(call => call.op === "transfersTakeTurn").map(call => call.args)
	const pausesSent = () => sent.filter(call => call.op === "transfersPauseTurn").map(call => call.args)
	const releasesSent = () => sent.filter(call => call.op === "transfersReleaseTurns").map(call => call.args)

	return { broker, host, boot, crash, fail, downs, host$, supervisor, sent, takesSent, pausesSent, releasesSent, warn }
}

function track(taking: Promise<{ ok: boolean; value?: unknown }>): { state: string } {
	const tracked = { state: "waiting" }

	void taking.then(result => {
		tracked.state = result.ok ? String(result.value) : "failed"
	})

	return tracked
}

const flush = () => new Promise(resolve => setImmediate(resolve))

describe("main file turns", () => {
	it("grants the pages' turns in the order they were taken, through the host", async () => {
		const { broker, boot, host$ } = setup(2)

		boot()

		const a = track(broker.take(PAGE, A, false))
		const b = track(broker.take(OTHER_PAGE, B, false))
		const c = track(broker.take(PAGE, C, false))

		await flush()
		expect([a.state, b.state, c.state]).toEqual(["held", "held", "waiting"])
		expect(broker.count()).toBe(3)

		broker.release(OTHER_PAGE, B)
		await flush()
		expect(c.state).toBe("held")
		expect(host$().turns.held).toBe(2)
	})

	it("releases a turn when its upload settles, and only for the page that took it", async () => {
		const { broker, boot, host$, supervisor } = setup(1)

		boot()
		await broker.take(PAGE, A, false)
		broker.release(OTHER_PAGE, A)
		expect(host$().turns.held).toBe(1)

		broker.release(PAGE, A)
		await flush()
		expect(host$().turns.held).toBe(0)
		expect(broker.count()).toBe(0)
		expect(supervisor.ensure).toHaveBeenCalledWith("file turns released")
	})

	it("an abort while in line releases it at the host, and the next in line gets the place", async () => {
		const { broker, boot, host$ } = setup(1)

		boot()

		const a = track(broker.take(PAGE, A, false))
		const b = track(broker.take(PAGE, B, false))
		const c = track(broker.take(PAGE, C, false))

		await flush()
		broker.release(PAGE, B)
		await flush()
		expect(b.state).toBe("released")
		broker.release(PAGE, A)
		await flush()
		expect([a.state, c.state]).toEqual(["held", "held"])
		expect(host$().turns.held).toBe(1)
		expect(broker.count()).toBe(1)
	})

	it("gives back every turn of a page that reloaded, crashed or closed, held or in line", async () => {
		const { broker, boot, host$, releasesSent } = setup(1)

		boot()
		track(broker.take(PAGE, A, false))
		track(broker.take(PAGE, B, false))

		const c = track(broker.take(OTHER_PAGE, C, false))

		await flush()
		broker.pageGone(PAGE)
		await flush()

		expect(releasesSent()).toEqual([{ ids: [A, B] }])
		expect(c.state).toBe("held")
		expect(host$().turns.held).toBe(1)
		expect(broker.count()).toBe(1)

		broker.pageGone(PAGE)
		expect(releasesSent()).toHaveLength(1)
	})

	it("forwards a pause and resume once each, to a held turn and to one still in line", async () => {
		const { broker, boot, pausesSent } = setup(1)

		boot()
		await broker.take(PAGE, A, false)
		broker.pause(PAGE, A, true)
		broker.pause(PAGE, A, true)
		broker.pause(OTHER_PAGE, A, false)
		broker.pause(PAGE, A, false)

		expect(pausesSent()).toEqual([
			{ id: A, paused: true },
			{ id: A, paused: false }
		])

		// B waits in line behind A, paused: the host passes it over until it is resumed.
		const b = track(broker.take(PAGE, B, false))

		await flush()
		broker.pause(PAGE, B, true)
		broker.release(PAGE, A)
		await flush()
		expect(b.state).toBe("waiting")

		broker.pause(PAGE, B, false)
		await flush()
		expect(b.state).toBe("held")
		expect(pausesSent().slice(2)).toEqual([
			{ id: B, paused: true },
			{ id: B, paused: false }
		])
	})

	it("a take sent paused and resumed while in line is had (an export paused, then resumed, while queued)", async () => {
		const { broker, boot, host$ } = setup(1)

		boot()
		await broker.take(PAGE, A, false)

		const exported = track(broker.take(PAGE, B, true))

		await flush()
		broker.release(PAGE, A)
		await flush()
		// Paused: passed over though a place is free.
		expect(exported.state).toBe("waiting")
		expect(host$().turns.held).toBe(0)

		broker.pause(PAGE, B, false)
		await flush()
		expect(exported.state).toBe("held")
		expect(host$().turns.held).toBe(1)
	})

	it("a resume made while a starting host has not had the paused take yet reaches it after the take", async () => {
		const { broker, boot, host, host$, sent } = setup(1)

		host.starting = true

		const taking = broker.take(PAGE, A, true)

		broker.pause(PAGE, A, false)
		boot()
		await taking

		// The resume goes as the host runs, which keeps it for the paused take that follows.
		expect(sent).toEqual([
			{ op: "transfersPauseTurn", args: { id: A, paused: false } },
			{ op: "transfersTakeTurn", args: { id: A, paused: true } }
		])
		expect((host$().takes[0]?.pauseSignal as unknown as FakePauseSignal).isPaused()).toBe(false)
	})

	it("takes again on the next host a take that was in line when its host exited; a turn had goes on unheld", async () => {
		const { broker, boot, crash, host$, takesSent } = setup(1)

		boot()

		const a = track(broker.take(PAGE, A, false))
		const b = track(broker.take(PAGE, B, false))

		await flush()
		expect([a.state, b.state]).toEqual(["held", "waiting"])

		crash()
		await flush()
		// A's turn went with its host; B waits for the next one rather than failing.
		expect(broker.count()).toBe(1)
		expect(b.state).toBe("waiting")

		boot()
		await flush()
		expect(b.state).toBe("held")
		expect(takesSent()).toEqual([
			{ id: A, paused: false },
			{ id: B, paused: false },
			{ id: B, paused: false }
		])
		expect(host$().turns.held).toBe(1)
	})

	it("a turn taken while its host stops belongs to the next host, which answered it", async () => {
		const { broker, boot, crash, host, supervisor } = setup(1)

		boot()
		// Stopping: the call waits for the next host while the old one is still the running one here.
		host.running = false
		host.starting = true

		const taking = broker.take(PAGE, A, false)

		expect(supervisor.callTransfers).toHaveBeenCalledOnce()
		boot()
		await expect(taking).resolves.toEqual({ ok: true, value: "held" })
		expect(broker.count()).toBe(1)

		crash()
		expect(broker.count()).toBe(0)
	})

	it("a paused turn released while a host stops is released on the next host, which the take waits for", async () => {
		const { broker, boot, host, host$, releasesSent } = setup(1)

		boot()
		// Stopping: still the running one here, yet no call reaches it.
		host.running = false
		host.starting = true

		const taking = broker.take(PAGE, A, true)

		broker.release(PAGE, A)
		await flush()
		expect(releasesSent()).toEqual([])

		boot()
		await expect(taking).resolves.toEqual({ ok: true, value: "released" })
		expect(releasesSent()).toEqual([{ ids: [A] }])
		expect(host$().takes).toHaveLength(0)
		expect(broker.count()).toBe(0)
	})

	it("a release its host's end kept from an answer goes to the host that runs by then", async () => {
		const { broker, boot, supervisor, releasesSent } = setup(1)
		const answer = Promise.withResolvers<typeof UNAVAILABLE>()

		boot()
		await broker.take(PAGE, A, false)
		supervisor.callTransfersIfRunning.mockReturnValueOnce(answer.promise)
		broker.release(PAGE, A)
		boot()
		expect(releasesSent()).toEqual([])

		answer.resolve(UNAVAILABLE)
		await flush()
		expect(releasesSent()).toEqual([{ ids: [A] }])
	})

	it("a turn released while its host starts is given back as the host runs, before the take can hold a place", async () => {
		const { broker, boot, host, host$, releasesSent } = setup(1)

		host.starting = true

		const taking = broker.take(PAGE, A, false)

		broker.release(PAGE, A)
		expect(releasesSent()).toEqual([])

		boot()
		await expect(taking).resolves.toEqual({ ok: true, value: "released" })
		expect(releasesSent()).toEqual([{ ids: [A] }])
		// The host had the release first: the take never took a place.
		expect(host$().turns.given).toHaveLength(0)
	})

	it("answers every take hostDown while the host has failed, and turns again once it runs", async () => {
		const { broker, boot, crash, fail, downs, sent } = setup(1)

		boot()
		await broker.take(PAGE, A, false)

		const waiting = broker.take(PAGE, B, false)

		await flush()
		crash()
		fail()

		await expect(waiting).resolves.toEqual({ ok: true, value: "hostDown" })
		await expect(broker.take(PAGE, C, false)).resolves.toEqual({ ok: true, value: "hostDown" })
		expect(broker.count()).toBe(0)
		expect(broker.hostDown()).toBe(true)
		expect(downs).toEqual([true])

		const takes = sent.length

		boot()
		expect(downs).toEqual([true, false])
		await expect(broker.take(PAGE, C, false)).resolves.toEqual({ ok: true, value: "held" })
		expect(sent.length).toBeGreaterThan(takes)
	})

	it("a take that waits for a host ends on sign-out", async () => {
		const { broker } = setup(1)
		const taking = broker.take(PAGE, A, false)

		await flush()
		expect(broker.count()).toBe(1)
		broker.signedOut()
		await expect(taking).resolves.toEqual({ ok: true, value: "released" })
		expect(broker.count()).toBe(0)
	})

	it("answers unsupported for an addon without file turns, and refuses an id already taken", async () => {
		const bare = setup(1, { turns: false })

		bare.boot()
		await expect(bare.broker.take(PAGE, A, false)).resolves.toEqual({ ok: true, value: "unsupported" })
		expect(bare.broker.count()).toBe(0)

		const { broker, boot } = setup(1)

		boot()
		await broker.take(PAGE, A, false)
		await expect(broker.take(PAGE, A, false)).resolves.toEqual({ ok: false, error: { code: "invalidItem" } })
	})
})
