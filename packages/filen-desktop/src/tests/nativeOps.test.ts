import { type } from "arktype"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CacheStatusMessage, Dir, PlannedAction, SyncProblemCause, UnsyncablePath } from "@filen/sdk-rs"
import { createConvergence } from "../native/convergence.ts"
import { classify } from "../native/errors.ts"
import { createHostEngine } from "../native/ops.ts"
import { createPlanRegistry } from "../native/plans.ts"
import { createRuntimeFeed, FEED_INTERVAL_MS } from "../native/reducer.ts"
import { type FromNative, opResult } from "../shared/nativeProtocol.ts"
import {
	action,
	DIVERGED,
	fakeEngine,
	fakePlan,
	fakePreparation,
	fakeSdk,
	knownProblem,
	pairInfo,
	passEvent,
	REMOTE_ROOT,
	report,
	sdkError,
	syncFailure
} from "./nativeFakes.ts"

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

function setup(pairs = [pairInfo()]) {
	const fake = fakeEngine(pairs)
	const log = { info: vi.fn(), warn: vi.fn() }
	const convergence = createConvergence()
	const plans = createPlanRegistry()
	const posted: FromNative[] = []
	const feed = createRuntimeFeed(fakeSdk, {
		post: message => {
			posted.push(message)
		},
		log,
		onAuthFailed: () => undefined,
		onPassEnded: () => undefined,
		onReachable: () => undefined,
		countProblems: pairId => fake.engine.listProblems(pairId, undefined, 0n, 0n)
	})
	// Every directory the host asks for sits at the top of the drive.
	const client = {
		root: () => ({ uuid: ACCOUNT_ROOT }),
		getDirOptional: vi.fn((uuid: string) =>
			Promise.resolve(uuid === GONE ? undefined : ({ uuid, parent: { tag: "Uuid", inner: [ACCOUNT_ROOT] } } as Dir))
		)
	}
	const onPrepareProgress = vi.fn()
	const host = createHostEngine({
		sdk: fakeSdk,
		engine: fake.handle,
		client,
		feed,
		plans,
		onPrepareProgress,
		convergence,
		signal: new AbortController().signal,
		convergenceTimeoutMs: 5000,
		log
	})

	return { ...fake, convergence, plans, host, log, feed, posted, client, onPrepareProgress }
}

const ACCOUNT_ROOT = "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e9f0a2b"
const GONE = "0d0d0d0d-0000-0000-0000-000000000000"
const FREE = "8d3e1a2b-0000-0000-0000-000000000000"

function sized(planned: PlannedAction, size: bigint): PlannedAction {
	return { ...planned, size }
}

const resync = (roots: string[], converged: boolean): CacheStatusMessage[] => [
	{ tag: "ResyncProgress", inner: { progress: { tag: "Started", inner: { roots } } } },
	{ tag: "ResyncProgress", inner: { progress: { tag: "Finished", inner: { converged } } } }
]

async function failure(promise: Promise<unknown>) {
	try {
		await promise
	} catch (error) {
		return classify(fakeSdk, error)
	}

	throw new Error("resolved")
}

describe("native ops", () => {
	it("checkReplacement checks the new cloud directory against every pair but the one it replaces", async () => {
		const { host } = setup([pairInfo({ id: 1n }), pairInfo({ id: 2n, localRoot: "/b", remoteRoot: FREE.replace("8d", "9d") })])

		await host.refreshPairs()
		expect(await host.ops.checkReplacement({ pairId: "1", remoteRoot: FREE })).toBeNull()
		// The replaced pair is left out; the other is not.
		expect(await host.ops.checkReplacement({ pairId: "1", remoteRoot: REMOTE_ROOT })).toBeNull()
		expect(await failure(host.ops.checkReplacement({ pairId: "2", remoteRoot: REMOTE_ROOT }))).toEqual({ code: "remoteRootInUse" })
		expect(await failure(host.ops.checkReplacement({ pairId: "1", remoteRoot: GONE }))).toEqual({ code: "remoteRootMissing" })
		expect(await failure(host.ops.checkReplacement({ pairId: "1", remoteRoot: FREE.replace("8d", "9d") }))).toEqual({
			code: "remoteRootInUse"
		})
		expect(await failure(host.ops.checkReplacement({ pairId: "1", remoteRoot: ACCOUNT_ROOT }))).toEqual({
			code: "remoteRootContains"
		})
		expect(await failure(host.ops.checkReplacement({ pairId: "9", remoteRoot: FREE }))).toEqual({ code: "pairNotFound", pairId: "9" })
	})

	const REQUEST = "5f0c1b1e-7a52-4c0e-9d53-0a4b8f6f2c11"
	const NEW_PAIR = { localRoot: "/Users/u/Documents", remoteRoot: FREE, mode: "twoWay" as const }

	it("preparePair checks a directory without adding it, and never lets the token out", async () => {
		const { engine, host, onPrepareProgress } = setup()

		engine.preparePair.mockImplementation((_params, callback) => {
			callback?.onProgress({ entries: 40n, filesToHash: 0n, bytesToHash: 0n, filesHashed: 0n, bytesHashed: 0n })

			return Promise.resolve(
				fakePreparation({ files: 3n, bytes: 2n ** 64n - 1n }, [{ relPath: "a/up", ancestor: "/Users/u" }]).handle
			)
		})

		const prepared = await host.ops.preparePair({ requestId: REQUEST, ...NEW_PAIR })

		expect(opResult("preparePair")(prepared)).not.toBeInstanceOf(type.errors)
		// Past what the protocol carries: bounded, not a broken host.
		expect(prepared.survey).toMatchObject({ files: 3, bytes: Number.MAX_SAFE_INTEGER, loops: 1, remoteUnverified: false })
		expect(JSON.stringify(prepared)).not.toContain("secret")
		expect(onPrepareProgress).toHaveBeenCalledExactlyOnceWith(REQUEST, 40)
		expect(engine.confirmPair).not.toHaveBeenCalled()

		const { preparationId } = prepared

		await expect(host.ops.preparationPage({ preparationId, list: "loops", offset: 0, limit: 10 })).resolves.toEqual({
			total: 1,
			entries: [{ relPath: "a/up", detail: "/Users/u" }]
		})
		await expect(host.ops.confirmPair({ preparationId })).resolves.toEqual({ pairId: "2" })
		expect(engine.confirmPair).toHaveBeenCalledExactlyOnceWith("secret")
	})

	it("confirmPair answers with the pair a lost confirmation added, and refuses a released check", async () => {
		const { engine, host } = setup()
		const checked = fakePreparation()

		engine.preparePair.mockResolvedValue(checked.handle)

		const { preparationId } = await host.ops.preparePair({ requestId: REQUEST, ...NEW_PAIR })

		engine.confirmPair.mockRejectedValue(sdkError(fakeSdk.ErrorKind.InvalidState, "", { tag: "PreparationUsed", inner: { pair: 9n } }))
		await expect(host.ops.confirmPair({ preparationId })).resolves.toEqual({ pairId: "9" })

		engine.confirmPair.mockRejectedValue(sdkError(fakeSdk.ErrorKind.InvalidState, "", { tag: "PreparationSuperseded" }))
		expect(await failure(host.ops.confirmPair({ preparationId }))).toEqual({ code: "preparationExpired" })

		await host.ops.releasePreparation({ preparationId })
		await host.ops.releasePreparation({ preparationId })
		expect(checked.preparation.release).toHaveBeenCalledOnce()
		expect(await failure(host.ops.confirmPair({ preparationId }))).toEqual({ code: "preparationExpired" })
		expect(await failure(host.ops.preparationPage({ preparationId, list: "loops", offset: 0, limit: 1 }))).toEqual({
			code: "preparationExpired"
		})
	})

	it("cancelPrepare aborts the engine's walk, and only that one", async () => {
		const { engine, host } = setup()
		let stop: (error: Error) => void = () => undefined

		engine.preparePair.mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					stop = reject
				})
		)

		const outcome = failure(host.ops.preparePair({ requestId: REQUEST, ...NEW_PAIR }))
		const signal = engine.preparePair.mock.calls[0]?.[2].abortSignal

		await host.ops.cancelPrepare({ requestId: REQUEST.replace("5f", "6f") })
		expect(signal?.aborted()).toBe(false)
		await host.ops.cancelPrepare({ requestId: REQUEST })
		expect(signal?.aborted()).toBe(true)

		stop(sdkError(fakeSdk.ErrorKind.Cancelled))
		expect(await outcome).toEqual({ code: "canceled" })
	})

	it("a canceled addPair adds nothing, also when the walk ended as it was canceled", async () => {
		const { engine, host } = setup()

		engine.preparePair.mockImplementation(async () => {
			await host.ops.cancelPrepare({ requestId: REQUEST })

			return fakePreparation().handle
		})
		expect(await failure(host.ops.addPair({ ...NEW_PAIR, requestId: REQUEST }))).toEqual({ code: "canceled" })

		engine.preparePair.mockRejectedValue(sdkError(fakeSdk.ErrorKind.Cancelled))
		expect(await failure(host.ops.addPair({ ...NEW_PAIR, requestId: REQUEST }))).toEqual({ code: "canceled" })
		expect(engine.confirmPair).not.toHaveBeenCalled()
	})

	it("a check that a later one of the same directories replaced is expired, not canceled", async () => {
		const { engine, host } = setup()

		engine.preparePair.mockRejectedValue(sdkError(fakeSdk.ErrorKind.Cancelled, "", { tag: "PreparationSuperseded" }))
		expect(await failure(host.ops.preparePair({ requestId: REQUEST, ...NEW_PAIR }))).toEqual({ code: "preparationExpired" })
	})

	it("a refused check throws its code and confirms nothing", async () => {
		const { engine, host } = setup()

		for (const [survey, error] of [
			[{ refusal: { tag: "RemoteRootTrashed", inner: { root: FREE } } }, { code: "remoteRootMissing" }],
			[{ refusal: { tag: "LocalRootNotUtf8", inner: { path: "/x" } } }, { code: "localRootUnsupported" }],
			[{ refusal: { tag: "LocalRootNested", inner: { pair: 1n, existing: "/x" } } }, { code: "localRootNested" }],
			// One the addon could not name.
			[{}, { code: "unknown" }]
		] as const) {
			const refused = fakePreparation({ ...survey, token: undefined })

			engine.preparePair.mockResolvedValue(refused.handle)
			expect(await failure(host.ops.preparePair({ requestId: REQUEST, ...NEW_PAIR }))).toEqual(error)
			expect(await failure(host.ops.addPair(NEW_PAIR))).toEqual(error)
			expect(refused.preparation.release).toHaveBeenCalledTimes(2)
		}

		expect(engine.confirmPair).not.toHaveBeenCalled()
	})

	it("a check of a pair there already is refuses it; addPair, for pairs agreed to before, takes it", async () => {
		const { engine, host } = setup()

		engine.preparePair.mockResolvedValue(fakePreparation({ existingPairId: 1n }).handle)
		engine.confirmPair.mockResolvedValue(1n)

		expect(await failure(host.ops.preparePair({ requestId: REQUEST, ...NEW_PAIR }))).toEqual({ code: "localRootInUse", pairId: "1" })
		await expect(host.ops.addPair(NEW_PAIR)).resolves.toEqual({ pairId: "1" })
	})

	it("a check the server could not answer still counts, unless it no longer takes the session", async () => {
		const { engine, host } = setup()
		const unverified = (kind: number) =>
			fakePreparation({ remoteRootCheck: { tag: "Unverified", inner: { error: "no answer", kind } } }).handle

		engine.preparePair.mockResolvedValue(unverified(fakeSdk.ErrorKind.Reqwest))
		expect((await host.ops.preparePair({ requestId: REQUEST, ...NEW_PAIR })).survey.remoteUnverified).toBe(true)

		engine.preparePair.mockResolvedValue(unverified(fakeSdk.ErrorKind.Unauthenticated))
		expect(await failure(host.ops.preparePair({ requestId: REQUEST, ...NEW_PAIR }))).toEqual({ code: "unauthenticated" })
	})

	it("resume watches a pair paused at open", async () => {
		const { engine, host } = setup([pairInfo({ id: 1n, paused: true }), pairInfo({ id: 2n, localRoot: "/b" })])

		await host.watchAll([], () => undefined)
		expect(engine.watchPair).toHaveBeenCalledOnce()
		expect(engine.watchPair).toHaveBeenCalledWith(2n, undefined)

		await host.ops.resume({ pairId: "1" })
		expect(engine.resumePair).toHaveBeenCalledWith(1n)
		expect(engine.watchPair).toHaveBeenLastCalledWith(1n, undefined)

		// Its watch survives a pause, so the next resume starts none.
		await host.ops.pause({ pairId: "1" })
		await host.ops.resume({ pairId: "1" })
		expect(engine.watchPair).toHaveBeenCalledTimes(2)
	})

	it("resume lets the pair's cloud directory be checked again before it resumes", async () => {
		const { engine, host, feed } = setup([pairInfo({ paused: true })])
		const resumed = vi.spyOn(feed, "resumed")

		await host.watchAll([], () => undefined)
		await host.ops.resume({ pairId: "1" })
		expect(resumed).toHaveBeenCalledExactlyOnceWith("1")
		expect(resumed.mock.invocationCallOrder[0]).toBeLessThan(engine.resumePair.mock.invocationCallOrder[0] ?? 0)
	})

	it("evaluatePlan waits for convergence", async () => {
		const { engine, convergence, host } = setup()
		const { handle } = fakePlan([action("UploadFile", "a.txt")], { uploadBytes: 5n })

		engine.planPair.mockResolvedValue(handle)
		await host.refreshPairs()

		const evaluated = host.ops.evaluatePlan({ pairId: "1" })

		await vi.advanceTimersByTimeAsync(100)
		expect(engine.planPair).not.toHaveBeenCalled()

		convergence.onMessages(resync(["other"], true))
		convergence.onMessages(resync([REMOTE_ROOT], false))
		await vi.advanceTimersByTimeAsync(100)
		expect(engine.planPair).not.toHaveBeenCalled()

		convergence.onMessages(resync([REMOTE_ROOT], true))
		await expect(evaluated).resolves.toMatchObject({
			status: "ok",
			planId: "1",
			summary: { actions: 1, uploadBytes: 5, heldReason: null, refused: null, passToken: null },
			check: null
		})
	})

	it("evaluatePlan reports an unconverged remote after the timeout", async () => {
		const { engine, host } = setup()

		await host.refreshPairs()

		const evaluated = host.ops.evaluatePlan({ pairId: "1" })

		await vi.advanceTimersByTimeAsync(5000)
		await expect(evaluated).resolves.toEqual({ status: "unconverged" })
		expect(engine.planPair).not.toHaveBeenCalled()
	})

	it("awaitConverged answers whether the cache read the pair's cloud directory", async () => {
		const { convergence, host } = setup()

		await host.refreshPairs()

		const unread = host.ops.awaitConverged({ pairId: "1" })

		await vi.advanceTimersByTimeAsync(5000)
		await expect(unread).resolves.toBe(false)

		const read = host.ops.awaitConverged({ pairId: "1" })

		convergence.onMessages(resync([REMOTE_ROOT], true))
		await expect(read).resolves.toBe(true)
	})

	it("evaluatePlan counts the transfers, and those that replace a file, when asked", async () => {
		const replaced = (planned: PlannedAction): PlannedAction => ({ ...planned, transfer: fakeSdk.PlannedTransfer.Replace })
		const actions = [
			sized(replaced(action("UploadFile", "up.txt")), 7n),
			sized(replaced(action("DownloadFile", "d/kept.txt")), 5n),
			sized({ ...action("DownloadFile", "new.txt"), transfer: fakeSdk.PlannedTransfer.Create }, 11n),
			action("AdoptBaseline", "c.txt"),
			...Array.from({ length: 2500 }, (_, i) => action("AdoptBaseline", `bulk/${String(i)}`))
		]
		const { plan, handle } = fakePlan(actions)
		const { engine, convergence, host } = setup()

		engine.planPair.mockResolvedValue(handle)
		await host.refreshPairs()
		convergence.onMessages(resync([REMOTE_ROOT], true))

		await expect(host.ops.evaluatePlan({ pairId: "1", check: true })).resolves.toMatchObject({
			check: { uploads: 1, downloads: 2, overwrites: { files: 2, bytes: 12 } }
		})
		// Paged at the engine's limit.
		expect(plan.actions).toHaveBeenCalledTimes(3)
	})

	it("evaluatePlan counts directory symlinks apart from the unsyncable paths, and pages each list without the other", async () => {
		const alias = (relPath: string, target: string): UnsyncablePath => ({ relPath, reason: { tag: "LocalAlias", inner: { target } } })
		const collision = (relPath: string): UnsyncablePath => ({ relPath, reason: { tag: "LocalNameCollision" } })
		const { plan, handle } = fakePlan([], {}, [
			alias("link", "real"),
			collision("x"),
			alias("b/loop", "b"),
			collision("y"),
			collision("z")
		])
		const { engine, convergence, host } = setup()

		engine.planPair.mockResolvedValue(handle)
		await host.refreshPairs()
		convergence.onMessages(resync([REMOTE_ROOT], true))

		await expect(host.ops.evaluatePlan({ pairId: "1" })).resolves.toMatchObject({
			summary: { unsyncable: 3, skippedSymlinks: 2 }
		})

		const page = (list: "unsyncable" | "skippedSymlinks", offset: number, limit: number) =>
			host.ops.planPage({ planId: "1", list, offset, limit })

		await expect(page("unsyncable", 0, 2)).resolves.toEqual({
			list: "unsyncable",
			total: 3,
			entries: [
				{ relPath: "x", reason: "localNameCollision", detail: null },
				{ relPath: "y", reason: "localNameCollision", detail: null }
			]
		})
		plan.unsyncable.mockClear()
		await expect(page("unsyncable", 2, 2)).resolves.toEqual({
			list: "unsyncable",
			total: 3,
			entries: [{ relPath: "z", reason: "localNameCollision", detail: null }]
		})
		// Only the span the page covers is read.
		expect(plan.unsyncable).toHaveBeenCalledExactlyOnceWith(4n, 1n)
		await expect(page("unsyncable", 3, 2)).resolves.toEqual({ list: "unsyncable", total: 3, entries: [] })
		await expect(page("skippedSymlinks", 0, 10)).resolves.toEqual({
			list: "skippedSymlinks",
			total: 2,
			entries: [
				{ relPath: "link", target: "real" },
				{ relPath: "b/loop", target: "b" }
			]
		})
		await expect(page("skippedSymlinks", 1, 10)).resolves.toEqual({
			list: "skippedSymlinks",
			total: 2,
			entries: [{ relPath: "b/loop", target: "b" }]
		})
	})

	it("evaluatePlan reads a listing that started over as not ready", async () => {
		const { engine, convergence, host } = setup()

		engine.planPair.mockRejectedValue(sdkError(fakeSdk.ErrorKind.StaleState))
		await host.refreshPairs()
		convergence.onMessages(resync([REMOTE_ROOT], true))

		await expect(host.ops.evaluatePlan({ pairId: "1" })).resolves.toEqual({ status: "unconverged" })
	})

	it("a root listed again, or its pair removed, is not converged until listed anew", async () => {
		const { convergence, host } = setup()

		await host.refreshPairs()
		convergence.onMessages(resync([REMOTE_ROOT], true))
		convergence.onMessages([{ tag: "ResyncProgress", inner: { progress: { tag: "Started", inner: { roots: [REMOTE_ROOT] } } } }])
		expect(convergence.isConverged(REMOTE_ROOT)).toBe(false)

		convergence.onMessages([{ tag: "ResyncProgress", inner: { progress: { tag: "Finished", inner: { converged: true } } } }])
		expect(convergence.isConverged(REMOTE_ROOT)).toBe(true)

		await host.ops.removePair({ pairId: "1" })
		expect(convergence.isConverged(REMOTE_ROOT)).toBe(false)
	})

	it("pauses the pairs main holds back before any watch starts", async () => {
		const held = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
		const { engine, host } = setup([pairInfo({ id: 1n }), pairInfo({ id: 2n, localRoot: "/b", remoteRoot: held })])

		await host.watchAll([held.toUpperCase()], () => undefined)

		expect(engine.pausePair).toHaveBeenCalledExactlyOnceWith(2n, undefined)
		expect(engine.watchPair).toHaveBeenCalledExactlyOnceWith(1n, undefined)
	})

	it("asks for no pass of a paused pair, and retries every failed path of a running one with a pass", async () => {
		const { engine, host } = setup([pairInfo({ id: 1n }), pairInfo({ id: 2n, localRoot: "/b", paused: true })])

		await host.watchAll([], () => undefined)
		await expect(host.ops.requestPass({ pairId: "2" })).resolves.toBeNull()
		expect(engine.requestPass).not.toHaveBeenCalled()

		await host.ops.retryAll({ pairId: "1" })
		await host.ops.retryAll({ pairId: "2" })
		expect(engine.retryAll.mock.calls).toEqual([[1n], [2n]])
		expect(engine.requestPass.mock.calls).toEqual([[1n]])
	})

	it("says a retry runs from before it is asked for, then waits for the pass the engine names", async () => {
		const { engine, host, feed, state } = setup()
		const asked = vi.spyOn(feed, "retryAsked")
		const passed = vi.spyOn(feed, "retryPass")

		await host.watchAll([], () => undefined)
		state.nextPass = 7n
		engine.retryAll.mockImplementationOnce(() => {
			expect(asked.mock.calls).toEqual([["1"]])

			return Promise.resolve()
		})
		await host.ops.retryAll({ pairId: "1" })

		const first = asked.mock.results[0]?.value as number

		expect(passed.mock.calls).toEqual([["1", first, 7n]])

		engine.requestPass.mockRejectedValueOnce(new Error("stopped"))
		await expect(host.ops.retryAll({ pairId: "1" })).rejects.toThrow("stopped")
		expect(passed).toHaveBeenLastCalledWith("1", asked.mock.results[1]?.value, null)
	})

	it("joins a Retry all asked for while one runs on the pair, so the two never wait over each other", async () => {
		const { engine, host, feed, state } = setup()
		const asked = vi.spyOn(feed, "retryAsked")
		let cleared: () => void = () => undefined

		await host.watchAll([], () => undefined)
		state.nextPass = 7n
		engine.retryAll.mockImplementationOnce(
			() =>
				new Promise<void>(resolve => {
					cleared = resolve
				})
		)

		const first = host.ops.retryAll({ pairId: "1" })
		const second = host.ops.retryAll({ pairId: "1" })

		cleared()
		await expect(Promise.all([first, second])).resolves.toEqual([null, null])
		expect(engine.retryAll).toHaveBeenCalledOnce()
		expect(engine.requestPass).toHaveBeenCalledOnce()
		expect(asked).toHaveBeenCalledOnce()

		// Once it answered, the next is a retry of its own.
		await host.ops.retryAll({ pairId: "1" })
		expect(engine.retryAll).toHaveBeenCalledTimes(2)
	})

	it("fails a joined Retry all with the one it joined, and leaves no retry waiting", async () => {
		const { engine, host, feed, posted } = setup()
		let refuse: (error: Error) => void = () => undefined

		await host.watchAll([], () => undefined)
		engine.retryAll.mockImplementationOnce(
			() =>
				new Promise<void>((_resolve, reject) => {
					refuse = reject
				})
		)

		const first = host.ops.retryAll({ pairId: "1" })
		const second = host.ops.retryAll({ pairId: "1" })

		refuse(new Error("store"))
		await expect(first).rejects.toThrow("store")
		await expect(second).rejects.toThrow("store")
		expect(await retryShown(feed, posted)).toEqual({ retrying: false, outcome: null })
	})

	it("has the problems counted again after what changes them with no event", async () => {
		const { host, feed } = setup()
		const changed = vi.spyOn(feed, "problemsChanged")

		await host.watchAll([], () => undefined)
		await host.ops.retryPath({ pairId: "1", relPath: "a" })
		expect(changed.mock.calls).toEqual([["1"]])
		await host.ops.retryAll({ pairId: "1" })
		expect(changed.mock.calls).toEqual([["1"], ["1"]])
		await host.ops.setMode({ pairId: "1", mode: "localToRemote", backlog: "propagate" })
		expect(changed.mock.calls).toEqual([["1"], ["1"], ["1"]])
	})

	// What the overview last said of the pair's retry.
	async function retryShown(
		feed: ReturnType<typeof setup>["feed"],
		posted: FromNative[]
	): Promise<{ retrying: boolean | undefined; outcome: string | null | undefined }> {
		feed.subscribe(true)
		await vi.advanceTimersByTimeAsync(1000)

		const last = posted.filter(message => message.t === "overview").at(-1)
		const pair = last?.t === "overview" ? last.pairs[0] : undefined

		return { retrying: pair?.retrying, outcome: pair?.retryOutcome }
	}

	const STARTED = { tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } } as const
	const DONE = { tag: "PassCompleted", inner: { report: report() } } as const

	it("ends a retry whose pass ended before requestPass answered, and tells what the pass left", async () => {
		const { engine, host, feed, posted, state } = setup()

		await host.watchAll([], () => undefined)
		state.nextPass = 5n
		state.problems = [knownProblem("a", fakeSdk.SyncProblemCause.AccessDenied, "denied")]
		// The engine delivers the pass's events before the request answers.
		engine.requestPass.mockImplementationOnce(() => {
			feed.events([passEvent(STARTED, 1n, 1000n, 5n), passEvent(DONE, 1n, 1000n, 5n)])

			return Promise.resolve(5n)
		})
		await host.ops.retryAll({ pairId: "1" })

		expect(await retryShown(feed, posted)).toEqual({ retrying: false, outcome: "remaining" })
	})

	it("is not ended by a pass that ended while the failures were cleared, before the request", async () => {
		const { engine, host, feed, posted, state } = setup()

		await host.watchAll([], () => undefined)
		state.nextPass = 6n
		engine.retryAll.mockImplementationOnce(() => {
			feed.events([passEvent(STARTED, 1n, 1000n, 5n), passEvent(DONE, 1n, 1000n, 5n)])

			return Promise.resolve()
		})
		await host.ops.retryAll({ pairId: "1" })
		expect(await retryShown(feed, posted)).toEqual({ retrying: true, outcome: null })

		feed.events([passEvent(STARTED, 1n, 1000n, 6n), passEvent(DONE, 1n, 1000n, 6n)])
		expect(await retryShown(feed, posted)).toEqual({ retrying: false, outcome: "resolved" })
	})

	it("leaves no retry waiting when clearing the failures failed", async () => {
		const { engine, host, feed, posted } = setup()

		await host.watchAll([], () => undefined)
		engine.retryAll.mockRejectedValueOnce(new Error("stopped"))
		await expect(host.ops.retryAll({ pairId: "1" })).rejects.toThrow("stopped")

		expect(engine.requestPass).not.toHaveBeenCalled()
		expect(await retryShown(feed, posted)).toEqual({ retrying: false, outcome: null })
	})

	it("asks no pass of a pair a pause stopped while its failures were cleared, and leaves no retry waiting", async () => {
		const { engine, host, feed, posted } = setup()
		let cleared: () => void = () => undefined

		await host.watchAll([], () => undefined)
		engine.retryAll.mockImplementationOnce(
			() =>
				new Promise<void>(resolve => {
					cleared = resolve
				})
		)

		const retry = host.ops.retryAll({ pairId: "1" })

		await host.ops.pause({ pairId: "1" })
		cleared()

		await expect(retry).resolves.toBeNull()
		expect(engine.requestPass).not.toHaveBeenCalled()
		expect(await retryShown(feed, posted)).toEqual({ retrying: false, outcome: null })
	})

	it("waits for the pass it asks for once a pause and a resume came while its failures were cleared", async () => {
		const { engine, host, feed, posted, state } = setup()
		let cleared: () => void = () => undefined

		await host.watchAll([], () => undefined)
		state.nextPass = 6n
		engine.retryAll.mockImplementationOnce(
			() =>
				new Promise<void>(resolve => {
					cleared = resolve
				})
		)

		const retry = host.ops.retryAll({ pairId: "1" })

		await host.ops.pause({ pairId: "1" })
		await host.ops.resume({ pairId: "1" })
		cleared()

		await expect(retry).resolves.toBeNull()
		expect(engine.requestPass).toHaveBeenCalledOnce()
		expect(await retryShown(feed, posted)).toEqual({ retrying: true, outcome: null })

		feed.events([passEvent(STARTED, 1n, 1000n, 6n), passEvent(DONE, 1n, 1000n, 6n)])
		expect(await retryShown(feed, posted)).toEqual({ retrying: false, outcome: "resolved" })
	})

	it("still fails a retry whose failures could not be cleared on a pair the engine holds paused", async () => {
		const { engine, host, feed, posted } = setup()

		await host.watchAll([], () => undefined)
		// The pause reaches the engine, not yet the feed's pair list.
		await engine.pausePair(1n)
		engine.retryAll.mockRejectedValueOnce(new Error("store"))

		await expect(host.ops.retryAll({ pairId: "1" })).rejects.toThrow("store")
		expect(await retryShown(feed, posted)).toEqual({ retrying: false, outcome: null })
	})

	it("ends a retry without error when the engine refuses its pass for a pause the pair list did not show yet", async () => {
		const { engine, host, feed, posted } = setup()

		await host.watchAll([], () => undefined)
		// The pause lands in the engine while the failures are cleared, before any pair list read shows it.
		engine.retryAll.mockImplementationOnce(() => engine.pausePair(1n))

		await expect(host.ops.retryAll({ pairId: "1" })).resolves.toBeNull()
		expect(engine.requestPass).toHaveBeenCalledOnce()
		expect(await retryShown(feed, posted)).toEqual({ retrying: false, outcome: null })
	})

	it("says no retry waits for a pass of a paused or unwatched pair, which none runs", async () => {
		const { host, feed } = setup([pairInfo({ id: 1n }), pairInfo({ id: 2n, localRoot: "/b", paused: true })])
		const asked = vi.spyOn(feed, "retryAsked")
		const passed = vi.spyOn(feed, "retryPass")

		await host.refreshPairs()
		await host.ops.retryAll({ pairId: "1" })
		await host.watchAll([], () => undefined)
		await host.ops.retryAll({ pairId: "2" })
		expect(asked).not.toHaveBeenCalled()
		expect(passed).not.toHaveBeenCalled()
	})

	it("lists what the engine remembers is wrong with a pair, a page at a time", async () => {
		const { engine, host, state } = setup()

		await host.refreshPairs()
		await expect(host.ops.problems({ pairId: "1", offset: 0, limit: 10 })).resolves.toEqual({
			total: 0,
			more: false,
			revision: "1",
			entries: []
		})

		state.problems = [
			knownProblem("", fakeSdk.SyncProblemCause.ServerUnreachable, "connect: timed out"),
			knownProblem("a/b.txt", fakeSdk.SyncProblemCause.AccessDenied, "a/b.txt: denied", { retryPending: true })
		]
		state.revision = 4n
		await expect(host.ops.problems({ pairId: "1", offset: 1, limit: 10 })).resolves.toEqual({
			total: 2,
			more: false,
			revision: "4",
			entries: [
				{
					key: `problem:a/b.txt:${String(fakeSdk.SyncProblemCause.AccessDenied)}`,
					relPath: "a/b.txt",
					cause: "accessDenied",
					detail: "a/b.txt: denied",
					retryPending: true
				}
			]
		})
		expect(engine.listProblems).toHaveBeenLastCalledWith(1n, undefined, 1n, 10n)
	})

	it("names a cause an addon newer than its typings sends unknown", async () => {
		const { host, state } = setup()

		await host.refreshPairs()
		state.problems = [knownProblem("a", 99 as SyncProblemCause, "new")]

		const page = await host.ops.problems({ pairId: "1", offset: 0, limit: 10 })

		expect(page.entries[0]?.cause).toBe("unknown")
	})

	it("asks for a pass after a path's retry of a running pair only", async () => {
		const { engine, host } = setup([pairInfo({ id: 1n }), pairInfo({ id: 2n, localRoot: "/b", paused: true })])

		await host.watchAll([], () => undefined)
		await expect(host.ops.retryPath({ pairId: "1", relPath: "a.bin" })).resolves.toBeNull()
		await expect(host.ops.retryPath({ pairId: "2", relPath: "b.bin" })).resolves.toBeNull()
		expect(engine.retryPath.mock.calls).toEqual([
			[1n, "a.bin"],
			[2n, "b.bin"]
		])
		expect(engine.requestPass.mock.calls).toEqual([[1n]])
	})

	it("asks for a pass after an approval of a running pair only, starting its watch when it has none", async () => {
		const { engine, host } = setup([pairInfo({ id: 1n }), pairInfo({ id: 2n, localRoot: "/b", paused: true })])

		await host.refreshPairs()
		await expect(host.ops.approveDeletions({ pairId: "2", passToken: "t2" })).resolves.toBeNull()
		await expect(host.ops.approveDeletions({ pairId: "1", passToken: "t1" })).resolves.toBeNull()
		expect(engine.approveDeletions.mock.calls).toEqual([
			[2n, "t2"],
			[1n, "t1"]
		])
		expect(engine.watchPair).toHaveBeenCalledExactlyOnceWith(1n, undefined)

		await host.ops.approveDeletions({ pairId: "1", passToken: "t3" })
		expect(engine.requestPass.mock.calls).toEqual([[1n]])
	})

	it("asks for a pass after a restore of a running pair only, starting its watch when it has none", async () => {
		const { engine, host } = setup([pairInfo({ id: 1n }), pairInfo({ id: 2n, localRoot: "/b", paused: true })])

		await host.refreshPairs()
		await expect(host.ops.restoreDeletions({ pairId: "2", passToken: "t2" })).resolves.toBeNull()
		await expect(host.ops.restoreDeletions({ pairId: "1", passToken: "t1" })).resolves.toBeNull()
		expect(engine.restoreDeletions.mock.calls).toEqual([
			[2n, "t2"],
			[1n, "t1"]
		])
		expect(engine.approveDeletions).not.toHaveBeenCalled()
		expect(engine.watchPair).toHaveBeenCalledExactlyOnceWith(1n, undefined)

		await host.ops.restoreDeletions({ pairId: "1", passToken: "t3" })
		expect(engine.requestPass.mock.calls).toEqual([[1n]])
	})

	it.each(["approveDeletions", "restoreDeletions"] as const)("drops what became of the last decision with %s", async op => {
		const { feed, host, posted } = setup()
		const shown = async () => {
			await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

			return posted.findLast(message => message.t === "overview")?.pairs[0]
		}

		await host.refreshPairs()
		feed.subscribe(true)
		feed.events([
			passEvent({
				tag: "PassCompleted",
				inner: {
					report: report({
						heldDeletions: 1n,
						heldTotal: 1n,
						guard: { tag: "ScanIncomplete" },
						deletionToken: "t1",
						deletionDecision: { tag: "ApprovalPartial", inner: { reason: { tag: "ScanIncomplete" } } }
					})
				}
			})
		])
		expect(await shown()).toHaveProperty("deletionDecision", "approvalPartial")

		await host.ops[op]({ pairId: "1", passToken: "t1" })
		expect(await shown()).not.toHaveProperty("deletionDecision")
	})

	it("returns where a resolution put the copy that lost", async () => {
		const { engine, host } = setup()

		await host.refreshPairs()
		engine.resolveConflict
			.mockResolvedValueOnce({ keptAs: "docs/report.old.docx" })
			.mockResolvedValueOnce({ quarantined: ".filen/bin/2026-11-03/report.docx" })
			.mockResolvedValueOnce({})

		await expect(host.ops.resolveConflict({ pairId: "1", relPath: "docs/report.docx", resolution: "keepBoth" })).resolves.toEqual({
			quarantined: null,
			keptAs: "docs/report.old.docx"
		})
		await expect(host.ops.resolveConflict({ pairId: "1", relPath: "docs/report.docx", resolution: "keepRemote" })).resolves.toEqual({
			quarantined: ".filen/bin/2026-11-03/report.docx",
			keptAs: null
		})
		await expect(host.ops.resolveConflict({ pairId: "1", relPath: "docs/report.docx", resolution: "keepLocal" })).resolves.toEqual({
			quarantined: null,
			keptAs: null
		})
	})

	it("lists each held conflict with the resolutions the engine allows for its reason, asking once per reason", async () => {
		const { engine, host } = setup()
		// ConflictReason.RemoteKeepsDir: a backup's kind mismatch the engine refuses keepLocal for.
		const remoteKeepsDir = 1 as typeof DIVERGED

		await host.refreshPairs()
		engine.conflictResolutions.mockImplementation(reason =>
			reason === remoteKeepsDir ? [fakeSdk.ConflictResolution.KeepRemote, fakeSdk.ConflictResolution.KeepBoth] : [0, 1, 2]
		)
		engine.listConflicts.mockResolvedValue({
			conflicts: [
				{ relPath: "a", local: fakeSdk.PlannedNodeKind.File, remote: fakeSdk.PlannedNodeKind.Dir, reason: remoteKeepsDir },
				{ relPath: "b", local: fakeSdk.PlannedNodeKind.File, remote: fakeSdk.PlannedNodeKind.File, reason: DIVERGED },
				{ relPath: "c", local: fakeSdk.PlannedNodeKind.File, remote: fakeSdk.PlannedNodeKind.Dir, reason: remoteKeepsDir }
			],
			total: 3n
		})

		await expect(host.ops.conflicts({ pairId: "1", offset: 0, limit: 10 })).resolves.toEqual({
			total: 3,
			entries: [
				{ relPath: "a", local: "file", remote: "directory", resolutions: ["keepRemote", "keepBoth"] },
				{ relPath: "b", local: "file", remote: "file", resolutions: ["keepLocal", "keepRemote", "keepBoth"] },
				{ relPath: "c", local: "file", remote: "directory", resolutions: ["keepRemote", "keepBoth"] }
			]
		})
		await host.ops.conflicts({ pairId: "1", offset: 0, limit: 10 })
		expect(engine.conflictResolutions.mock.calls).toEqual([[remoteKeepsDir], [DIVERGED]])
	})

	it("reports a resolution the engine refuses as refused, not unknown", async () => {
		const { engine, host } = setup()

		await host.refreshPairs()
		engine.resolveConflict.mockRejectedValueOnce(
			sdkError(fakeSdk.ErrorKind.InvalidState, "refused", {
				tag: "ResolutionRefused",
				inner: { relPath: "a", resolution: fakeSdk.ConflictResolution.KeepLocal, reason: 1 as typeof DIVERGED }
			})
		)

		await expect(failure(host.ops.resolveConflict({ pairId: "1", relPath: "a", resolution: "keepLocal" }))).resolves.toEqual({
			code: "resolutionRefused"
		})
	})

	it("resolves a batch of conflicts one after another, counting them once", async () => {
		const { engine, host } = setup()

		await host.refreshPairs()
		engine.listConflicts.mockClear()
		engine.listConflicts.mockResolvedValueOnce({ conflicts: [], total: 1n })
		engine.resolveConflict.mockResolvedValueOnce({}).mockRejectedValueOnce(sdkError(fakeSdk.ErrorKind.Io, "busy"))

		await expect(
			host.ops.resolveConflicts({ pairId: "1", resolution: "keepRemote", relPaths: ["a.txt", "b.txt", "c.txt"] })
		).resolves.toEqual({ resolved: 2, failed: 1 })
		expect(engine.listConflicts.mock.calls).toEqual([[1n, 0n, 0n]])
		expect(engine.resolveConflict.mock.calls).toEqual([
			[1n, "a.txt", fakeSdk.ConflictResolution.KeepRemote],
			[1n, "b.txt", fakeSdk.ConflictResolution.KeepRemote],
			[1n, "c.txt", fakeSdk.ConflictResolution.KeepRemote]
		])
	})

	it("stops a batch of conflicts at a lost session, still counting what it resolved", async () => {
		const { engine, host } = setup()

		await host.refreshPairs()
		engine.listConflicts.mockClear()
		engine.listConflicts.mockResolvedValueOnce({ conflicts: [], total: 2n })
		engine.resolveConflict.mockRejectedValueOnce(sdkError(fakeSdk.ErrorKind.Unauthenticated))

		await expect(host.ops.resolveConflicts({ pairId: "1", resolution: "keepLocal", relPaths: ["a.txt", "b.txt"] })).rejects.toThrow()
		expect(engine.resolveConflict).toHaveBeenCalledOnce()
		expect(engine.listConflicts).toHaveBeenCalledOnce()
	})

	it("keeps directory symlinks out of the last report's unsyncable paths, listing them as skipped", async () => {
		const { engine, host } = setup()

		await host.refreshPairs()
		await expect(host.ops.skippedSymlinks({ pairId: "1", offset: 0, limit: 10 })).resolves.toBeNull()

		engine.lastReport.mockResolvedValue(
			report({
				unsyncable: [
					{ relPath: "link", reason: { tag: "LocalAlias", inner: { target: "real" } } },
					{ relPath: "a", reason: { tag: "LocalNameCollision" } },
					{ relPath: "b/loop", reason: { tag: "LocalAlias", inner: { target: "b" } } },
					{ relPath: "c", reason: { tag: "RemoteNameCollision" } }
				],
				unsyncableTotal: 4n
			})
		)

		await expect(host.ops.unsyncablePaths({ pairId: "1", offset: 0, limit: 10 })).resolves.toEqual({
			total: 2,
			entries: [
				{ relPath: "a", reason: "localNameCollision", detail: null },
				{ relPath: "c", reason: "remoteNameCollision", detail: null }
			]
		})
		await expect(host.ops.unsyncablePaths({ pairId: "1", offset: 1, limit: 1 })).resolves.toEqual({
			total: 2,
			entries: [{ relPath: "c", reason: "remoteNameCollision", detail: null }]
		})
		await expect(host.ops.skippedSymlinks({ pairId: "1", offset: 0, limit: 10 })).resolves.toEqual({
			total: 2,
			entries: [
				{ relPath: "link", target: "real" },
				{ relPath: "b/loop", target: "b" }
			]
		})
		await expect(host.ops.skippedSymlinks({ pairId: "1", offset: 1, limit: 1 })).resolves.toEqual({
			total: 2,
			entries: [{ relPath: "b/loop", target: "b" }]
		})
		// A report that lists every path needs no dry run.
		await host.passEnded(1n, (await engine.lastReport(1n)) ?? null)
		expect(engine.planPair).not.toHaveBeenCalled()
	})

	it("reports a remote name holding a NUL with U+FFFD, so main's validation takes the reply", async () => {
		const { engine, host } = setup()

		await host.refreshPairs()

		engine.lastReport.mockResolvedValue(
			report({
				unsyncable: [{ relPath: `dir/a\0b${"x".repeat(5000)}`, reason: { tag: "RemoteInvalidName", inner: { name: "a\0b" } } }],
				unsyncableTotal: 1n
			})
		)

		const page = await host.ops.unsyncablePaths({ pairId: "1", offset: 0, limit: 10 })
		const relPath = page?.entries[0]?.relPath

		expect(relPath?.startsWith("dir/a\uFFFDb")).toBe(true)
		expect(relPath).toHaveLength(4096)
		expect(opResult("unsyncablePaths")(page)).not.toBeInstanceOf(type.errors)
	})

	it("counts a pass's unsyncable paths from its report, and pages past its list from one dry run", async () => {
		// 2500 paths, the report listing the first 1000: issues at 0-4 and 1500-1504, directory symlinks elsewhere.
		const full: UnsyncablePath[] = Array.from({ length: 2500 }, (_, index) =>
			index < 5 || (index >= 1500 && index < 1505)
				? { relPath: `i${String(index)}`, reason: { tag: "LocalNameCollision" } }
				: { relPath: `s${String(index)}`, reason: { tag: "LocalAlias", inner: { target: "real" } } }
		)
		const passReport = report({ unsyncable: full.slice(0, 1000), unsyncableTotal: 2500n, unsyncableLocalAliasTotal: 2490n })
		const pager = fakePlan([], {}, full)
		const { engine, host, feed, posted } = setup()

		engine.planPair.mockResolvedValueOnce(pager.handle)
		engine.lastReport.mockResolvedValue(passReport)
		await host.refreshPairs()
		feed.subscribe(true)
		feed.events([passEvent({ tag: "PassCompleted", inner: { report: passReport } })])
		await host.passEnded(1n, passReport)
		await vi.advanceTimersByTimeAsync(250)

		// The report counts them all: a pass runs no dry run.
		expect(engine.planPair).not.toHaveBeenCalled()
		expect(posted.filter(message => message.t === "overview").at(-1)).toMatchObject({
			pairs: [{ issues: { unsyncable: 10, unsyncableUnlisted: 0, skippedSymlinks: 2490 } }]
		})

		const issue = (index: number) => ({ relPath: `i${String(index)}`, reason: "localNameCollision", detail: null })
		const symlink = (index: number) => ({ relPath: `s${String(index)}`, target: "real" })

		// A page the report lists is read from it.
		await expect(host.ops.unsyncablePaths({ pairId: "1", offset: 0, limit: 5 })).resolves.toEqual({
			total: 10,
			entries: [0, 1, 2, 3, 4].map(issue)
		})
		await expect(host.ops.skippedSymlinks({ pairId: "1", offset: 0, limit: 3 })).resolves.toEqual({
			total: 2490,
			entries: [5, 6, 7].map(symlink)
		})
		expect(engine.planPair).not.toHaveBeenCalled()

		// Past it, from one dry run the pages share.
		await expect(host.ops.unsyncablePaths({ pairId: "1", offset: 0, limit: 10 })).resolves.toEqual({
			total: 10,
			entries: [0, 1, 2, 3, 4, 1500, 1501, 1502, 1503, 1504].map(issue)
		})
		await expect(host.ops.unsyncablePaths({ pairId: "1", offset: 8, limit: 10 })).resolves.toEqual({
			total: 10,
			entries: [1503, 1504].map(issue)
		})
		await expect(host.ops.skippedSymlinks({ pairId: "1", offset: 2488, limit: 10 })).resolves.toEqual({
			total: 2490,
			entries: [2498, 2499].map(symlink)
		})
		expect(engine.planPair).toHaveBeenCalledOnce()
		expect(pager.plan.release).not.toHaveBeenCalled()

		// The next pass lets it go; one whose report lists every path reads nothing more.
		const listed = report({ unsyncable: full.slice(0, 3), unsyncableTotal: 3n })

		engine.lastReport.mockResolvedValue(listed)
		await host.passEnded(1n, listed)
		await vi.advanceTimersByTimeAsync(0)
		expect(pager.plan.release).toHaveBeenCalledOnce()
		await expect(host.ops.unsyncablePaths({ pairId: "1", offset: 0, limit: 10 })).resolves.toEqual({
			total: 3,
			entries: [0, 1, 2].map(issue)
		})
		expect(engine.planPair).toHaveBeenCalledOnce()
	})

	it("pages past a report's list from the report when the dry run fails, keeping its counts", async () => {
		const passReport = report({
			unsyncable: [
				{ relPath: "link", reason: { tag: "LocalAlias", inner: { target: "real" } } },
				{ relPath: "a", reason: { tag: "LocalNameCollision" } }
			],
			unsyncableTotal: 5n,
			unsyncableLocalAliasTotal: 3n
		})
		const { engine, host, log } = setup()

		engine.planPair.mockRejectedValue(sdkError(fakeSdk.ErrorKind.StaleState))
		engine.lastReport.mockResolvedValue(passReport)
		await host.refreshPairs()
		await host.passEnded(1n, passReport)
		expect(engine.planPair).not.toHaveBeenCalled()

		await expect(host.ops.unsyncablePaths({ pairId: "1", offset: 0, limit: 10 })).resolves.toEqual({
			total: 2,
			entries: [{ relPath: "a", reason: "localNameCollision", detail: null }]
		})
		await expect(host.ops.skippedSymlinks({ pairId: "1", offset: 0, limit: 10 })).resolves.toEqual({
			total: 3,
			entries: [{ relPath: "link", target: "real" }]
		})
		expect(log.warn).toHaveBeenCalledTimes(2)
	})

	it("lists unsyncable paths and scan gaps from the last report", async () => {
		const { engine, host } = setup()

		await host.refreshPairs()
		await expect(host.ops.unsyncablePaths({ pairId: "1", offset: 0, limit: 10 })).resolves.toBeNull()

		engine.lastReport.mockResolvedValue(
			report({
				unsyncable: [
					{ relPath: "a", reason: { tag: "LocalNameCollision" } },
					{ relPath: "b", reason: { tag: "RemoteNameCollision" } },
					{
						relPath: "CON.txt",
						reason: { tag: "RemoteNameNotStorable", inner: { name: "CON.txt", detail: "a reserved device name" } }
					},
					{ relPath: "damaged.bin", reason: { tag: "RemoteContentHashMismatch", inner: { lastError: "hash mismatch" } } }
				],
				unsyncableTotal: 4n,
				guard: { tag: "RestoreUnfinished", inner: { deletions: 2n } },
				scanGaps: [
					{ relPath: "locked", cause: { tag: "Unreadable", inner: { kind: "PermissionDenied", cause: 0 } } },
					{ relPath: "busy", cause: { tag: "ChangedDuringScan" } }
				],
				scanGapsTotal: 140n
			})
		)

		await expect(host.ops.unsyncablePaths({ pairId: "1", offset: 1, limit: 10 })).resolves.toEqual({
			total: 4,
			entries: [
				{ relPath: "b", reason: "remoteNameCollision", detail: null },
				{ relPath: "CON.txt", reason: "remoteNameNotStorable", detail: "a reserved device name" },
				{ relPath: "damaged.bin", reason: "remoteContentHashMismatch", detail: "hash mismatch" }
			]
		})
		await expect(host.ops.heldDeletions({ pairId: "1" })).resolves.toMatchObject({
			reason: "restoreUnfinished",
			gaps: [
				{ relPath: "locked", cause: "unreadable", kind: "PermissionDenied" },
				{ relPath: "busy", cause: "changedDuringScan", kind: null }
			],
			gapsTotal: 140
		})
	})

	it("counts a pair's held conflicts once, before any pass of it", async () => {
		const { engine, host, feed, posted } = setup()

		engine.listConflicts.mockResolvedValue({ conflicts: [], total: 3n })
		await host.refreshPairs()
		await host.refreshPairs()
		expect(engine.listConflicts).toHaveBeenCalledExactlyOnceWith(1n, 0n, 0n)

		feed.subscribe(true)
		await vi.advanceTimersByTimeAsync(300)
		expect(posted).toContainEqual(expect.objectContaining({ t: "aggregate", state: "attention" }))
		expect(posted.findLast(message => message.t === "overview")).toMatchObject({ pairs: [{ issues: { conflicts: 3 } }] })
	})

	it("counts the conflicts a previous process held, whatever pass reports first", async () => {
		const { engine, host, feed, posted } = setup()
		let listed: (page: { conflicts: []; total: bigint }) => void = () => undefined

		engine.listConflicts.mockReturnValueOnce(
			new Promise(resolve => {
				listed = resolve
			})
		)

		const refreshed = host.refreshPairs()

		feed.subscribe(true)
		await vi.advanceTimersByTimeAsync(0)
		// The pair is held paused at launch: its pass read nothing, and its report carries no conflict.
		feed.events([passEvent({ tag: "PassCompleted", inner: { report: report({ paused: true }) } })])
		await host.passEnded(1n, report({ paused: true }))
		listed({ conflicts: [], total: 1n })
		await refreshed
		await vi.advanceTimersByTimeAsync(300)
		expect(engine.listConflicts).toHaveBeenCalledExactlyOnceWith(1n, 0n, 0n)
		expect(posted.findLast(message => message.t === "overview")).toMatchObject({ pairs: [{ issues: { conflicts: 1 } }] })
	})

	it("recounts conflicts after a pass that reported one and after a resolution", async () => {
		const { engine, host, feed, posted } = setup()
		const conflicts = () => posted.findLast(message => message.t === "overview")

		engine.listConflicts.mockResolvedValue({ conflicts: [], total: 1n })
		await host.refreshPairs()
		feed.subscribe(true)

		// A pass reports the held conflict again plus a new one; the engine holds two, not three.
		engine.listConflicts.mockResolvedValue({ conflicts: [], total: 2n })
		feed.events([
			passEvent({ tag: "Conflict", inner: { relPath: "docs/notes.txt", reason: DIVERGED } }),
			passEvent({ tag: "Conflict", inner: { relPath: "b.txt", reason: DIVERGED } }),
			passEvent({ tag: "PassCompleted", inner: { report: report({ conflictsTotal: 2n }) } })
		])
		await host.passEnded(1n, report({ conflictsTotal: 2n }))
		await vi.advanceTimersByTimeAsync(300)
		expect(conflicts()).toMatchObject({ pairs: [{ issues: { conflicts: 2 } }] })

		// A paused pass reports none while the engine still holds both.
		await host.passEnded(1n, report({ paused: true }))
		await vi.advanceTimersByTimeAsync(300)
		expect(engine.listConflicts).toHaveBeenCalledTimes(3)
		expect(conflicts()).toMatchObject({ pairs: [{ issues: { conflicts: 2 } }] })

		engine.listConflicts.mockResolvedValue({ conflicts: [], total: 0n })
		await host.ops.resolveConflict({ pairId: "1", relPath: "docs/notes.txt", resolution: "keepLocal" })
		expect(engine.listConflicts).toHaveBeenCalledTimes(4)
		await vi.advanceTimersByTimeAsync(300)
		expect(conflicts()).toMatchObject({ pairs: [{ issues: { conflicts: 0 } }] })
		expect(posted.findLast(message => message.t === "aggregate")).toEqual({ t: "aggregate", state: "idle", syncing: false })
	})

	it("drops a held conflict that a pass reporting none ended", async () => {
		const { engine, host, feed, posted } = setup()
		const aggregate = () => posted.findLast(message => message.t === "aggregate")

		engine.listConflicts.mockResolvedValue({ conflicts: [], total: 1n })
		await host.refreshPairs()
		feed.subscribe(true)
		await vi.advanceTimersByTimeAsync(300)
		expect(aggregate()).toMatchObject({ state: "attention" })

		// The conflict's path is ignored now: the pass untracked it and has nothing to report.
		engine.listConflicts.mockResolvedValue({ conflicts: [], total: 0n })
		feed.events([passEvent({ tag: "PassCompleted", inner: { report: report() } })])
		await host.passEnded(1n, report())
		await vi.advanceTimersByTimeAsync(300)
		expect(engine.listConflicts).toHaveBeenCalledTimes(2)
		expect(posted.findLast(message => message.t === "overview")).toMatchObject({ pairs: [{ issues: { conflicts: 0 } }] })
		expect(aggregate()).toEqual({ t: "aggregate", state: "idle", syncing: false })

		// Nothing held any more: no read.
		await host.passEnded(1n, report())
		expect(engine.listConflicts).toHaveBeenCalledTimes(2)
	})

	it("reads no conflicts after a pass that reported none while none is held", async () => {
		const { engine, host } = setup()

		engine.listConflicts.mockResolvedValue({ conflicts: [], total: 0n })
		await host.refreshPairs()
		await host.passEnded(1n, report())
		expect(engine.listConflicts).toHaveBeenCalledOnce()
	})

	it("keeps the latest conflict count when an earlier read resolves after it", async () => {
		const { engine, host, feed, posted } = setup()
		let listed: (page: { conflicts: []; total: bigint }) => void = () => undefined

		engine.listConflicts.mockReturnValueOnce(
			new Promise(resolve => {
				listed = resolve
			})
		)
		engine.listConflicts.mockResolvedValueOnce({ conflicts: [], total: 2n })

		const refreshed = host.refreshPairs()

		feed.subscribe(true)
		await vi.advanceTimersByTimeAsync(0)
		await host.passEnded(1n, report({ conflictsTotal: 2n }))
		listed({ conflicts: [], total: 1n })
		await refreshed
		await vi.advanceTimersByTimeAsync(300)
		expect(posted.findLast(message => message.t === "overview")).toMatchObject({ pairs: [{ issues: { conflicts: 2 } }] })
	})

	it("holds every deletion of a migrated pair until a clean pass held none", async () => {
		const { engine, host, state } = setup([pairInfo({ firstPassCompleted: false })])

		await host.refreshPairs()
		await host.ops.setMigratedGuard({ pairId: "1" })
		expect(engine.setDeleteGuard).toHaveBeenCalledExactlyOnceWith(1n, 0n, 0)

		// The first clean pass held deletions: the next one must hold them too.
		state.pairs = state.pairs.map(pair => ({ ...pair, firstPassCompleted: true }))
		await host.passEnded(1n, report({ heldDeletions: 3n }))
		await host.passEnded(1n, null)
		await host.passEnded(1n, report({ passFailure: syncFailure(fakeSdk.ErrorKind.Server, "x") }))
		expect(engine.setDeleteGuard).toHaveBeenCalledOnce()

		await host.passEnded(1n, report())
		expect(engine.setDeleteGuard).toHaveBeenLastCalledWith(1n, 10n, 0.5)

		// Lifted once.
		await host.passEnded(1n, report())
		expect(engine.setDeleteGuard).toHaveBeenCalledTimes(2)
	})

	it("keeps the guard of a migrated pair whose passes never completed cleanly", async () => {
		const { engine, host } = setup([pairInfo({ firstPassCompleted: false })])

		await host.refreshPairs()
		await host.ops.setMigratedGuard({ pairId: "1" })
		await host.passEnded(1n, report())
		expect(engine.setDeleteGuard).toHaveBeenCalledOnce()
	})

	it("plans expire and release", async () => {
		const plans = createPlanRegistry(1000)
		const first = fakePlan([])
		const second = fakePlan([])
		const firstId = plans.put(first.handle)
		const secondId = plans.put(second.handle)

		await vi.advanceTimersByTimeAsync(900)
		// Reading a plan keeps it another TTL.
		expect(plans.get(firstId)).toBe(first.handle)
		await vi.advanceTimersByTimeAsync(900)
		expect(second.plan.release).toHaveBeenCalledOnce()
		expect(plans.get(secondId)).toBeNull()
		expect(plans.get(firstId)).toBe(first.handle)

		plans.release(firstId)
		plans.release(firstId)
		expect(first.plan.release).toHaveBeenCalledOnce()

		const { host } = setup()

		await expect(failure(host.ops.planPage({ planId: firstId, list: "actions", offset: 0, limit: 10 }))).resolves.toEqual({
			code: "planExpired"
		})
	})

	it("refuses pairs the engine does not list", async () => {
		const { engine, host } = setup()

		await host.refreshPairs()
		await expect(failure(host.ops.pause({ pairId: "9" }))).resolves.toEqual({ code: "pairNotFound", pairId: "9" })
		expect(engine.pausePair).not.toHaveBeenCalled()
	})

	it("names the line of a refused user ignore text", async () => {
		const { engine, host } = setup()

		engine.setUserIgnore.mockRejectedValue(
			sdkError(fakeSdk.ErrorKind.InvalidState, "refusing the user ignore patterns: user ignore patterns:3: unclosed character class")
		)
		await expect(failure(host.ops.setUserIgnore({ text: "a\nb\n[" }))).resolves.toMatchObject({ code: "invalidIgnore", line: 3 })
	})
})

describe("classify", () => {
	it("reads unauthenticated off the error kind only", () => {
		expect(classify(fakeSdk, sdkError(fakeSdk.ErrorKind.Unauthenticated))).toBe("unauthenticated")
		expect(classify(fakeSdk, sdkError(fakeSdk.ErrorKind.Server, "HTTP 401"))).toEqual({ code: "unknown", message: "HTTP 401" })
	})

	it("maps the engine's refusals", () => {
		const nested = sdkError(fakeSdk.ErrorKind.InvalidState, "nested", { tag: "LocalRootNested", inner: { pair: 1n, existing: "/a" } })

		expect(classify(fakeSdk, nested)).toEqual({ code: "localRootNested" })
		expect(classify(fakeSdk, sdkError(fakeSdk.ErrorKind.InvalidState, "unknown sync pair"))).toEqual({ code: "pairNotFound" })
		expect(classify(fakeSdk, sdkError(fakeSdk.ErrorKind.FolderNotFound))).toEqual({ code: "remoteRootMissing" })
		expect(classify(fakeSdk, new Error("x".repeat(5000)))).toEqual({ code: "unknown", message: "x".repeat(4096) })
	})
})
