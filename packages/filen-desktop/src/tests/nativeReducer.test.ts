import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SyncFailure, SyncPassEvent, TransferNetState, UnsyncablePath } from "@filen/sdk-rs"
import { type FromNative, SYNC_TRANSFERS_KEPT } from "../shared/nativeProtocol.ts"
import {
	createPairRuntime,
	createRuntimeFeed,
	FEED_INTERVAL_MS,
	reduceEvents,
	reduceWatchStatus,
	type PairRuntime,
	type ProblemCount
} from "../native/reducer.ts"
import { unlistedUnsyncable } from "../native/plans.ts"
import { DIVERGED, fakeSdk, pairInfo, passEvent, passFailed, REMOTE_ROOT, report, sdkErrorValue, syncFailure } from "./nativeFakes.ts"

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

function feed(checkRootGone?: (remoteRoot: string) => Promise<boolean | null>, countProblems?: (pairId: bigint) => Promise<ProblemCount>) {
	const posted: FromNative[] = []
	const onAuthFailed = vi.fn()
	const onPassEnded = vi.fn()
	const onReachable = vi.fn()
	const onUnreachable = vi.fn()
	const log = { info: vi.fn(), warn: vi.fn() }
	const runtime = createRuntimeFeed(fakeSdk, {
		post: message => posted.push(message),
		log,
		onAuthFailed,
		onPassEnded,
		onReachable,
		onUnreachable,
		...(checkRootGone === undefined ? {} : { checkRootGone }),
		...(countProblems === undefined ? {} : { countProblems })
	})

	return {
		runtime,
		posted,
		onAuthFailed,
		onPassEnded,
		onReachable,
		onUnreachable,
		log,
		of: <T extends FromNative["t"]>(t: T) => posted.filter(message => message.t === t)
	}
}

describe("reduceEvents", () => {
	it("coalesces progress", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview")).toHaveLength(1)

		runtime.events([
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			passEvent({ tag: "Planned", inner: { actions: 3n } })
		])

		for (let chunk = 0; chunk < 50; chunk++) {
			runtime.events(
				Array.from({ length: 10 }, (_, i) =>
					passEvent({
						tag: "Progress",
						inner: {
							relPath: "big.bin",
							direction: fakeSdk.TransferDirection.Upload,
							bytes: BigInt(chunk * 10 + i + 1),
							total: 1000n
						}
					})
				)
			)
			await vi.advanceTimersByTimeAsync(1)
		}

		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		const overviews = of("overview")

		// One push for the whole burst, carrying where it ended.
		expect(overviews).toHaveLength(2)
		expect(overviews[1]).toMatchObject({
			pairs: [
				{ id: "1", syncing: true, progress: { done: 0, total: 3 }, transfers: [{ relPath: "big.bin", bytes: 500, total: 1000 }] }
			]
		})
		// The upload is reported once it landed, not per progress step.
		expect(of("activity")).toHaveLength(0)
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "syncing", syncing: true }])
	})

	it("keeps every transfer in flight and only those", () => {
		const state = new Map<string, PairRuntime>()
		const progress = (relPath: string, bytes: bigint, total: bigint, direction = fakeSdk.TransferDirection.Upload) =>
			passEvent({ tag: "Progress", inner: { relPath, direction, bytes, total } })

		reduceEvents(fakeSdk, state, [
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			...Array.from({ length: SYNC_TRANSFERS_KEPT }, (_, index) => progress(`f${String(index)}`, 1n, 20n)),
			progress("late.bin", 1n, 5n, fakeSdk.TransferDirection.Download)
		])

		const transfers = () => state.get("1")?.transfers.map(transfer => transfer.relPath)

		// Newest first, at most what a pass runs at once.
		expect(transfers()).toHaveLength(SYNC_TRANSFERS_KEPT)
		expect(transfers()?.[0]).toBe("late.bin")
		expect(transfers()).not.toContain("f0")

		reduceEvents(fakeSdk, state, [
			progress("f15", 10n, 20n),
			progress("f14", 20n, 20n),
			progress("late.bin", 5n, 5n, fakeSdk.TransferDirection.Download),
			passEvent({ tag: "ActionFailed", inner: { failure: syncFailure(fakeSdk.ErrorKind.Io, "denied", "f13") } }),
			// Landed short of the size it was planned with.
			passEvent({ tag: "Uploading", inner: { relPath: "f12" } }),
			// The other direction's: not this row's.
			passEvent({ tag: "Downloading", inner: { relPath: "f11" } })
		])

		expect(transfers()?.slice(0, 2)).toEqual(["f15", "f11"])

		for (const ended of ["f14", "f13", "f12", "late.bin"]) {
			expect(transfers()).not.toContain(ended)
		}

		expect(state.get("1")?.transfers[0]).toEqual({ relPath: "f15", direction: "upload", bytes: 10, total: 20 })

		reduceEvents(fakeSdk, state, [progress("new.bin", 1n, 4n)])
		expect(transfers()?.[0]).toBe("new.bin")

		reduceEvents(fakeSdk, state, [passEvent({ tag: "Interrupted", inner: { actions: 3n } })])
		expect(transfers()).toEqual([])
	})

	it("reports a transfer the moment it landed, and lists only what still moves", () => {
		const state = new Map<string, PairRuntime>()
		const progress = (relPath: string, bytes: bigint, total: bigint) =>
			passEvent({ tag: "Progress", inner: { relPath, direction: fakeSdk.TransferDirection.Upload, bytes, total } })
		const big = { relPath: "big.bin", direction: "upload", bytes: 5, total: 100 }

		const landed = reduceEvents(fakeSdk, state, [
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			passEvent({ tag: "Planned", inner: { actions: BigInt(SYNC_TRANSFERS_KEPT + 3) } }),
			passEvent({ tag: "CreatingRemoteDir", inner: { relPath: "dir" } }),
			progress("big.bin", 5n, 100n),
			...Array.from({ length: SYNC_TRANSFERS_KEPT + 1 }, (_, index) => `dir/f${String(index)}`).flatMap(relPath => [
				progress(relPath, 10n, 10n),
				passEvent({ tag: "Uploading", inner: { relPath } })
			])
		])

		expect(state.get("1")?.transfers).toEqual([big])
		expect(state.get("1")?.done).toBe(SYNC_TRANSFERS_KEPT + 2)
		// The directory made before them first.
		expect(landed.activity.map(({ kind, relPath }) => ({ kind, relPath }))).toEqual([
			{ kind: "createdRemoteDirectory", relPath: "dir" },
			...Array.from({ length: SYNC_TRANSFERS_KEPT + 1 }, (_, index) => ({ kind: "uploaded", relPath: `dir/f${String(index)}` }))
		])

		// Cut short right after a landing: that file is told all the same, and nothing twice.
		const cut = reduceEvents(fakeSdk, state, [
			passEvent({ tag: "Downloading", inner: { relPath: "last.txt" } }),
			passEvent({ tag: "Interrupted", inner: { actions: 1n } }),
			passEvent({ tag: "PassCompleted", inner: { report: report({ uploaded: 17n, downloaded: 1n, interrupted: 1n }) } })
		])

		expect(cut.activity).toEqual([
			{ pairId: "1", at: 1000, kind: "downloaded", relPath: "last.txt" },
			{ pairId: "1", at: 1000, kind: "passCompleted" }
		])
	})

	it("reports the action announced last however its pass goes on, unless it failed", () => {
		const { Io } = fakeSdk.ErrorKind
		const interrupted = passEvent({ tag: "Interrupted", inner: { actions: 1n } })
		const completed = passEvent({ tag: "PassCompleted", inner: { report: report() } })
		const landed = passEvent({ tag: "Uploading", inner: { relPath: "z.txt" } })
		const moving = passEvent({
			tag: "Progress",
			inner: { relPath: "z.txt", direction: fakeSdk.TransferDirection.Upload, bytes: 1n, total: 9n }
		})
		const next = passEvent({ tag: "DeletingLocal", inner: { relPath: "z.txt" } })
		const from = { from: "a.txt", to: "b.txt" }

		// A failed move is named by where it was going.
		for (const { event, failedPath, entry } of [
			{
				event: passEvent({ tag: "CreatingLocalDir", inner: { relPath: "dir" } }),
				failedPath: "dir",
				entry: { kind: "createdLocalDirectory", relPath: "dir" }
			},
			{
				event: passEvent({ tag: "MovingRemote", inner: from }),
				failedPath: "b.txt",
				entry: { kind: "movedRemote", relPath: "a.txt", to: "b.txt" }
			},
			{
				event: passEvent({ tag: "MovingLocal", inner: from }),
				failedPath: "b.txt",
				entry: { kind: "movedLocal", relPath: "a.txt", to: "b.txt" }
			}
		]) {
			const failure = passEvent({ tag: "ActionFailed", inner: { failure: syncFailure(Io, "denied", failedPath) } })

			for (const then of [interrupted, completed, landed, moving, next]) {
				const activityOf = (events: SyncPassEvent[]) =>
					reduceEvents(fakeSdk, new Map(), events).activity.filter(({ relPath }) => relPath !== "z.txt")

				expect(activityOf([event, then])).toEqual([{ pairId: "1", at: 1000, ...entry }])
				expect(activityOf([event, failure, then])).toEqual([
					{ pairId: "1", at: 1000, kind: "failed", relPath: failedPath, detail: "denied" }
				])
			}
		}
	})

	it("keeps a move whose destination then fails to transfer", () => {
		const { Upload, Download } = fakeSdk.SyncFailureStep

		// A file moved and edited: its new content follows at the new path.
		for (const { tag, kind, step } of [
			{ tag: "MovingLocal", kind: "movedLocal", step: Download },
			{ tag: "MovingRemote", kind: "movedRemote", step: Upload }
		] as const) {
			const { activity } = reduceEvents(fakeSdk, new Map(), [
				passEvent({ tag, inner: { from: "a.txt", to: "b.txt" } }),
				passEvent({ tag: "ActionFailed", inner: { failure: syncFailure(fakeSdk.ErrorKind.Io, "denied", "b.txt", step) } }),
				passEvent({ tag: "Interrupted", inner: { actions: 1n } })
			])

			expect(activity).toEqual([
				{ pairId: "1", at: 1000, kind, relPath: "a.txt", to: "b.txt" },
				{ pairId: "1", at: 1000, kind: "failed", relPath: "b.txt", detail: "denied" }
			])
		}
	})

	it("reports the remote directories made and items trashed with one request once its failures are in", () => {
		const { Io } = fakeSdk.ErrorKind
		const run = (tag: "CreatingRemoteDir" | "TrashingRemote", relPaths: string[], failed: string[]) =>
			reduceEvents(fakeSdk, new Map(), [
				...relPaths.map(relPath => passEvent({ tag, inner: { relPath } })),
				...failed.map(relPath => passEvent({ tag: "ActionFailed", inner: { failure: syncFailure(Io, "denied", relPath) } })),
				passEvent({ tag: "Interrupted", inner: { actions: 1n } })
			]).activity.map(({ kind, relPath }) => `${kind} ${String(relPath)}`)

		expect(run("TrashingRemote", ["x", "y", "z"], ["x", "z"])).toEqual(["failed x", "failed z", "trashedRemote y"])
		// Children first: one trashed on its own is, whatever became of its directory.
		expect(run("TrashingRemote", ["x/y", "x"], ["x"])).toEqual(["failed x", "trashedRemote x/y"])
		// The engine says nothing of what it held under a directory it could not make.
		expect(run("CreatingRemoteDir", ["a", "a/b", "a/b/c", "ab"], ["a"])).toEqual(["failed a", "createdRemoteDirectory ab"])
	})

	it("reports a long run of remote directories as it goes, all of it once transfers begin", () => {
		const state = new Map<string, PairRuntime>()
		const created = Array.from({ length: 120 }, (_, index) =>
			passEvent({ tag: "CreatingRemoteDir", inner: { relPath: `d${String(index)}` } })
		)
		const first = reduceEvents(fakeSdk, state, created).activity
		const rest = reduceEvents(fakeSdk, state, [
			passEvent({
				tag: "Progress",
				inner: { relPath: "d0/big.bin", direction: fakeSdk.TransferDirection.Upload, bytes: 1n, total: 9n }
			})
		]).activity

		// All but the last request's worth.
		expect(first).toHaveLength(70)
		expect([...first, ...rest].map(({ relPath }) => relPath)).toEqual(Array.from({ length: 120 }, (_, index) => `d${String(index)}`))
	})

	it("shows where the SDK holds a listed transfer on the network until it resumes, moving or not", () => {
		const state = new Map<string, PairRuntime>()
		const upload = fakeSdk.TransferDirection.Upload
		const network = (relPath: string, netState: TransferNetState) =>
			passEvent({ tag: "NetworkState", inner: { relPath, direction: upload, state: netState } })
		const progress = (bytes: bigint) =>
			passEvent({ tag: "Progress", inner: { relPath: "a.bin", direction: upload, bytes, total: 100n } })
		const retrying: TransferNetState = {
			tag: "Retrying",
			inner: { attempt: 1, nextInMs: 1000n, errorKind: fakeSdk.ErrorKind.Reqwest }
		} as TransferNetState
		const transfer = () => state.get("1")?.transfers.find(entry => entry.relPath === "a.bin")

		reduceEvents(fakeSdk, state, [
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			progress(10n),
			network("a.bin", retrying),
			// Not listed: nothing to show it on.
			network("gone.bin", { tag: "WaitingForNetwork" })
		])
		expect(transfer()?.retry).toBe("retrying")
		expect(state.get("1")?.transfers.some(entry => entry.relPath === "gone.bin")).toBe(false)

		reduceEvents(fakeSdk, state, [network("a.bin", { tag: "WaitingForNetwork" })])
		expect(transfer()?.retry).toBe("waitingForNetwork")

		// Other chunks move while one waits: still held until the SDK says it resumed.
		reduceEvents(fakeSdk, state, [progress(20n)])
		expect(transfer()).toEqual({ relPath: "a.bin", direction: "upload", bytes: 20, total: 100, retry: "waitingForNetwork" })

		reduceEvents(fakeSdk, state, [network("a.bin", retrying), network("a.bin", { tag: "Resumed" })])
		expect(transfer()?.retry).toBeUndefined()
	})

	it("pushes no overview while main is not subscribed, but always activity and the aggregate", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.events([
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			passEvent({ tag: "Conflict", inner: { relPath: "a.txt", reason: DIVERGED } })
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(of("overview")).toHaveLength(0)
		expect(of("activity")).toEqual([{ t: "activity", entries: [{ pairId: "1", at: 1000, kind: "conflict", relPath: "a.txt" }] }])
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "syncing", syncing: true }])
	})

	it("PassFailed Unauthenticated sets authFailed", async () => {
		const state = new Map<string, PairRuntime>()
		const failed = reduceEvents(fakeSdk, state, [
			passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.Unauthenticated, "401"), cause: 0 } })
		])

		expect(failed.authFailed).toBe(true)
		expect(failed.activity).toEqual([{ pairId: "1", at: 1000, kind: "passFailed", detail: "401" }])
		expect(state.get("1")?.lastError).toBe("401")
		expect(
			reduceEvents(fakeSdk, state, [
				passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.Server, "offline"), cause: 0 } })
			]).authFailed
		).toBe(false)

		const { runtime, onAuthFailed } = feed()

		runtime.watchStatus(1n, { consecutiveFailures: 1, lastFailure: syncFailure(fakeSdk.ErrorKind.Unauthenticated, "401"), state: 0 })
		expect(onAuthFailed).toHaveBeenCalledOnce()
	})

	it("keeps the held conflict count over a report of a pass that read nothing", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report({ paused: true }) } })])
		runtime.conflicts("1", 1)
		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report({ paused: true }) } }, 1n, 2000n)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ issues: { conflicts: 1 } }] })
		expect(of("aggregate").at(-1)).toEqual({ t: "aggregate", state: "attention", syncing: false })

		runtime.conflicts("1", 0)
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ issues: { conflicts: 0 } }] })
		expect(of("aggregate").at(-1)).toEqual({ t: "aggregate", state: "idle", syncing: false })
	})

	it("keeps what became of a decision on held deletions while the same batch stays held", async () => {
		const { runtime, posted } = feed()
		const guard = { tag: "ScanIncomplete" } as const
		const partial = { tag: "ApprovalPartial", inner: { reason: guard } } as const
		const completes = (overrides: Parameters<typeof report>[0]) => {
			runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report(overrides) } })])
		}
		const heldAs = (deletionToken: string, overrides: Parameters<typeof report>[0] = {}) => {
			completes({ heldDeletions: 3n, heldTotal: 3n, guard, deletionToken, ...overrides })
		}
		const shown = async () => {
			await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

			return posted.findLast(message => message.t === "overview")?.pairs[0]
		}

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		heldAs("t1")
		expect(await shown()).not.toHaveProperty("deletionDecision")

		heldAs("t1", { deletionDecision: partial })
		expect(await shown()).toHaveProperty("deletionDecision", "approvalPartial")

		// Later passes hold the same batch without a word on the decision, and one that found the pair paused read nothing.
		heldAs("t1")
		completes({ paused: true })
		runtime.events([passEvent(passFailed(fakeSdk.ErrorKind.Reqwest, "offline"))])
		expect(await shown()).toHaveProperty("deletionDecision", "approvalPartial")
		heldAs("t1")
		expect(await shown()).toHaveProperty("deletionDecision", "approvalPartial")

		// Another batch.
		heldAs("t2")
		expect(await shown()).not.toHaveProperty("deletionDecision")

		heldAs("t2", {
			deletionDecision: { tag: "ApprovalRefused", inner: { reason: { tag: "RemoteUnconverged", inner: { deletions: 3n } } } }
		})
		expect(await shown()).toHaveProperty("deletionDecision", "approvalRefused")

		// A decision of a later pass replaces it.
		heldAs("t2", { deletionDecision: { tag: "RestoreRefused", inner: { refusal: { tag: "Untrusted", inner: { absence: 0 } } } } })
		expect(await shown()).toHaveProperty("deletionDecision", "restoreRefused")

		// Nothing is held any more.
		completes({})
		expect(await shown()).not.toHaveProperty("deletionDecision")
		heldAs("t2")
		expect(await shown()).not.toHaveProperty("deletionDecision")
	})

	it("says a pass runs while another pair needs attention", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo(), pairInfo({ id: 2n })])
		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report({ paused: true }) } })])
		runtime.conflicts("1", 1)
		runtime.events([passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }, 2n)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate").at(-1)).toEqual({ t: "aggregate", state: "attention", syncing: true })

		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report() } }, 2n, 2000n)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate").at(-1)).toEqual({ t: "aggregate", state: "attention", syncing: false })
	})

	it("PassCompleted sets issue counts", async () => {
		const { runtime, of } = feed(undefined, () => Promise.resolve({ total: 1n, revision: 1n, groups: [] }))

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			passEvent({ tag: "Planned", inner: { actions: 2n } }),
			passEvent({ tag: "Uploading", inner: { relPath: "a.txt" } }),
			passEvent({ tag: "ActionFailed", inner: { failure: syncFailure(fakeSdk.ErrorKind.Io, "denied", "b.txt") } }),
			passEvent(
				{
					tag: "PassCompleted",
					inner: {
						report: report({
							uploaded: 1n,
							conflictsTotal: 2n,
							heldDeletions: 3n,
							unsyncable: [
								{ relPath: "link", reason: { tag: "LocalAlias", inner: { target: "real" } } },
								{ relPath: "a", reason: { tag: "LocalNameCollision" } }
							],
							unsyncableTotal: 5n,
							unsyncableLocalAliasTotal: 2n,
							failuresTotal: 1n
						})
					}
				},
				1n,
				2000n
			)
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS * 2)

		expect(of("overview").at(-1)).toMatchObject({
			pairs: [
				{
					syncing: false,
					progress: null,
					transfers: [],
					lastSyncedAt: 2000,
					lastError: null,
					// The report's conflicts are its pass's; the held count and the problems come from the host. A directory
					// symlink is no unsyncable path, counted over all of them, its list or not.
					issues: { conflicts: 0, heldDeletions: 3, unsyncable: 3, unsyncableUnlisted: 0, skippedSymlinks: 2, failed: 1 }
				}
			]
		})
		expect(of("activity")[0]).toEqual({
			t: "activity",
			entries: [
				{ pairId: "1", at: 1000, kind: "uploaded", relPath: "a.txt" },
				{ pairId: "1", at: 1000, kind: "failed", relPath: "b.txt", detail: "denied" },
				{ pairId: "1", at: 2000, kind: "passCompleted" }
			]
		})
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "attention", syncing: false }])
	})

	it("a pass that changed nothing is no activity", () => {
		const state = new Map([["1", createPairRuntime()]])
		const quiet = reduceEvents(fakeSdk, state, [passEvent({ tag: "PassCompleted", inner: { report: report() } })])

		expect(quiet.activity).toEqual([])
		expect(state.get("1")?.lastSyncedAt).toBe(1000)
	})

	it("shows a wait for the cloud listing and the local read until the pass starts", () => {
		const state = new Map([["1", createPairRuntime()]])
		const progress = { entries: 10n, filesToHash: 4n, bytesToHash: 400n, filesHashed: 1n, bytesHashed: 100n }

		expect(reduceEvents(fakeSdk, state, [passEvent({ tag: "AwaitingRemote" })]).changed).toBe(true)
		expect(state.get("1")?.stage).toEqual({ kind: "waitingForCloud" })

		reduceEvents(fakeSdk, state, [passEvent({ tag: "Scanning", inner: { progress } })])
		expect(state.get("1")).toMatchObject({
			syncing: false,
			stage: { kind: "indexing", entries: 10, filesToHash: 4, bytesToHash: 400, filesHashed: 1, bytesHashed: 100 }
		})

		reduceEvents(fakeSdk, state, [passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } })])
		expect(state.get("1")).toMatchObject({ syncing: true, stage: null })
	})

	it("reads a listing that took too long as not ready, not as an error", () => {
		const state = new Map([["1", createPairRuntime()]])

		reduceEvents(fakeSdk, state, [passEvent({ tag: "AwaitingRemote" })])

		const reduced = reduceEvents(fakeSdk, state, [
			passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.StaleState, "stale"), cause: 0 } })
		])

		expect(reduced.activity).toEqual([])
		expect(reduced.ended).toEqual([{ pairId: 1n, report: null, reached: null }])
		expect(state.get("1")).toMatchObject({ lastError: null, syncing: false, stage: { kind: "waitingForCloud" } })

		// The watch's status after it, and the engine's next tries, keep it waiting.
		const runtime = state.get("1") ?? createPairRuntime()

		reduceWatchStatus(fakeSdk, runtime, {
			consecutiveFailures: 3,
			lastFailure: syncFailure(fakeSdk.ErrorKind.StaleState, "stale"),
			state: 0
		})
		reduceEvents(fakeSdk, state, [
			passEvent({ tag: "AwaitingRemote" }),
			passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.StaleState, "stale"), cause: 0 } })
		])
		expect(state.get("1")).toMatchObject({ lastError: null, stage: { kind: "waitingForCloud" } })

		// Only a pass that ran, another end or a stopped watch ends the wait.
		reduceEvents(fakeSdk, state, [passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } })])
		expect(state.get("1")?.stage).toBeNull()

		reduceEvents(fakeSdk, state, [
			passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.StaleState, "stale"), cause: 0 } })
		])
		reduceEvents(fakeSdk, state, [
			passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.Io, "denied"), cause: 0 } })
		])
		expect(state.get("1")).toMatchObject({ stage: null, lastError: "denied" })

		reduceEvents(fakeSdk, state, [
			passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.StaleState, "stale"), cause: 0 } })
		])
		reduceWatchStatus(fakeSdk, runtime, { consecutiveFailures: 0, state: fakeSdk.WatchState.Stopped })
		expect(runtime.stage).toBeNull()
	})

	it("waiting for the cloud listing is neither attention nor syncing, but quit and restart ask", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([
			passEvent({ tag: "AwaitingRemote" }),
			passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.StaleState, "stale"), cause: 0 } })
		])
		runtime.watchStatus(1n, { consecutiveFailures: 1, lastFailure: syncFailure(fakeSdk.ErrorKind.StaleState, "stale"), state: 0 })
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ stage: { kind: "waitingForCloud" }, lastError: null, syncing: false }] })
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "idle", syncing: true }])
	})

	it("a pass waiting for the cloud or reading the local tree before it starts counts for quit and restart", async () => {
		const { runtime, of } = feed()
		const progress = { entries: 10n, filesToHash: 4n, bytesToHash: 400n, filesHashed: 1n, bytesHashed: 100n }

		runtime.setPairs([pairInfo()])
		runtime.events([passEvent({ tag: "AwaitingRemote" })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate").at(-1)).toEqual({ t: "aggregate", state: "idle", syncing: true })

		runtime.events([passEvent({ tag: "Scanning", inner: { progress } })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate").at(-1)).toEqual({ t: "aggregate", state: "idle", syncing: true })

		runtime.events([
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			passEvent({ tag: "PassCompleted", inner: { report: report() } })
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate").at(-1)).toEqual({ t: "aggregate", state: "idle", syncing: false })
	})

	it("a paused pair's leftover stage does not count for quit and restart", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo({ paused: true })])
		runtime.events([passEvent({ tag: "AwaitingRemote" })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate")).toEqual([])
	})

	it("a first pass after opening that cannot reach the server is offline, not attention", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.Reqwest, "registering sync root"), cause: 0 } })
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "offline", syncing: false }] })
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "offline", syncing: false }])
	})

	it("shows why a pass held its work back, an unreachable server without asking for attention", async () => {
		const { runtime, of, onAuthFailed, onPassEnded } = feed()
		const completed = (halted: number | undefined) =>
			passEvent({
				tag: "PassCompleted",
				inner: {
					report: report(halted === undefined ? {} : { halted, passFailure: syncFailure(fakeSdk.ErrorKind.Server, "halted") })
				}
			})

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([completed(fakeSdk.HaltReason.RemoteUnavailable)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "offline" }] })
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "offline", syncing: false }])
		expect(of("passEnded")).toEqual([{ t: "passEnded", pairId: "1" }])
		expect(onPassEnded).toHaveBeenCalledWith(1n, expect.objectContaining({ halted: fakeSdk.HaltReason.RemoteUnavailable }))

		runtime.events([passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.Reqwest, "connect"), cause: 0 } })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "offline", lastError: "connect" }] })
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "offline", syncing: false }])

		runtime.events([completed(fakeSdk.HaltReason.LocalStorageFull)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "localStorageFull" }] })
		expect(of("aggregate")).toEqual([
			{ t: "aggregate", state: "offline", syncing: false },
			{ t: "aggregate", state: "attention", syncing: false }
		])

		runtime.events([completed(fakeSdk.HaltReason.Unauthenticated)])
		expect(onAuthFailed).toHaveBeenCalledOnce()
	})

	it("asks for attention for a refusal and for paths that failed or cannot be synced", async () => {
		for (const fields of [
			{ refused: fakeSdk.RefuseReason.LocalCollision },
			{ unsyncable: [{ relPath: "a", reason: { tag: "LocalNameCollision" as const } }], unsyncableTotal: 1n }
		]) {
			const { runtime, of } = feed()

			runtime.setPairs([pairInfo()])
			runtime.subscribe(true)
			runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report(fields) } })])
			await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

			expect(of("aggregate")).toEqual([{ t: "aggregate", state: "attention", syncing: false }])
		}

		// A problem the engine remembers, counted once the host asked.
		const problems = feed(undefined, () => Promise.resolve({ total: 1n, revision: 1n, groups: [] }))

		problems.runtime.setPairs([pairInfo()])
		problems.runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report() } })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS * 2)
		expect(problems.of("aggregate")).toEqual([{ t: "aggregate", state: "attention", syncing: false }])

		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report({ refused: fakeSdk.RefuseReason.RemoteCollision }) } })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ refused: "remoteCollision" }] })
	})

	it("raises no attention for directory symlinks the pass skipped", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([
			passEvent({
				tag: "PassCompleted",
				inner: {
					report: report({
						unsyncable: [{ relPath: "link", reason: { tag: "LocalAlias", inner: { target: "real" } } }],
						unsyncableTotal: 1n
					})
				}
			})
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ issues: { unsyncable: 0, unsyncableUnlisted: 0, skippedSymlinks: 1 } }] })
		expect(of("aggregate")).toEqual([])
	})

	it("counts directory symlinks over all a pass's unsyncable paths, its list or not", async () => {
		const { runtime, of } = feed()
		const symlink = { relPath: "link", reason: { tag: "LocalAlias" as const, inner: { target: "real" } } }

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([
			passEvent({
				tag: "PassCompleted",
				inner: { report: report({ unsyncable: [symlink], unsyncableTotal: 2500n, unsyncableLocalAliasTotal: 2500n }) }
			})
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({
			pairs: [{ issues: { unsyncable: 0, unsyncableUnlisted: 0, skippedSymlinks: 2500 } }]
		})
		expect(of("aggregate")).toEqual([])

		runtime.events([
			passEvent({
				tag: "PassCompleted",
				inner: { report: report({ unsyncable: [symlink], unsyncableTotal: 2500n, unsyncableLocalAliasTotal: 2497n }) }
			})
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({
			pairs: [{ issues: { unsyncable: 3, unsyncableUnlisted: 0, skippedSymlinks: 2497 } }]
		})
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "attention", syncing: false }])
	})

	it("an offline pass, halted or failing to lock, raises no attention for the failures it reports", async () => {
		for (const fields of [
			{ halted: fakeSdk.HaltReason.RemoteUnavailable, passFailure: syncFailure(fakeSdk.ErrorKind.Server, "offline") },
			{ passFailure: syncFailure(fakeSdk.ErrorKind.Reqwest, "lock") }
		]) {
			const { runtime, of } = feed(undefined, () => Promise.resolve({ total: 2n, revision: 1n, groups: [] }))

			runtime.setPairs([pairInfo()])
			runtime.subscribe(true)
			runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report(fields) } })])
			await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS * 2)

			expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "offline", issues: { failed: 2 } }] })
			expect(of("aggregate")).toEqual([{ t: "aggregate", state: "offline", syncing: false }])
		}
	})

	it("an unverified certificate is its own halt, not offline, and asks for attention", async () => {
		const { runtime, of } = feed()
		const tls = fakeSdk.ErrorKind.TlsVerification

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		// The engine halts it as unreachable; the kind says why.
		runtime.events([
			passEvent({
				tag: "PassCompleted",
				inner: { report: report({ halted: fakeSdk.HaltReason.RemoteUnavailable, passFailure: syncFailure(tls, "certificate") }) }
			})
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "certificateUnverified", lastError: "certificate" }] })
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "attention", syncing: false }])

		const state = new Map([["1", createPairRuntime()]])

		reduceEvents(fakeSdk, state, [passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(tls, "certificate"), cause: 0 } })])
		expect(state.get("1")).toMatchObject({ halted: "certificateUnverified", lastError: "certificate" })

		const watched = createPairRuntime()

		reduceWatchStatus(fakeSdk, watched, { consecutiveFailures: 1, lastFailure: syncFailure(tls, "certificate"), state: 0 })
		expect(watched).toMatchObject({ halted: "certificateUnverified", lastError: "certificate" })
		expect(createPairRuntime(pairInfo({ lastPassFailure: syncFailure(tls, "certificate") }), fakeSdk).halted).toBe(
			"certificateUnverified"
		)
	})

	it("the pass that tries the server again is no longer offline", () => {
		const state = new Map([["1", createPairRuntime()]])

		reduceEvents(fakeSdk, state, [
			passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.Reqwest, "connect"), cause: 0 } })
		])
		expect(state.get("1")).toMatchObject({ halted: "offline", lastError: "connect" })

		reduceEvents(fakeSdk, state, [passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } })])
		expect(state.get("1")).toMatchObject({ syncing: true, halted: null, lastError: null })
	})

	it("a pass back online that waits for the cloud listing is neither offline, an error nor attention", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([
			passEvent({
				tag: "PassCompleted",
				inner: { report: report({ passFailure: syncFailure(fakeSdk.ErrorKind.Reqwest, "lock"), failuresTotal: 2n }) }
			})
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "offline", lastError: "lock" }] })

		// The engine emits AwaitingRemote before PassStarted, and the wait can last while another device holds the lock.
		runtime.events([passEvent({ tag: "AwaitingRemote" })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(of("overview").at(-1)).toMatchObject({
			pairs: [{ halted: null, lastError: null, syncing: false, stage: { kind: "waitingForCloud" }, issues: { failed: 0 } }]
		})
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "offline", syncing: false }])

		// Still unreachable: offline again.
		runtime.events([passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.Reqwest, "connect"), cause: 0 } })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "offline", lastError: "connect" }] })
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "offline", syncing: false }])
	})

	it("a wait for the cloud listing keeps a halt or error that is not offline", () => {
		const state = new Map([["1", createPairRuntime()]])

		reduceEvents(fakeSdk, state, [
			passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.Server, "boom"), cause: 0 } })
		])
		reduceEvents(fakeSdk, state, [passEvent({ tag: "AwaitingRemote" })])
		expect(state.get("1")).toMatchObject({ halted: null, lastError: "boom", stage: { kind: "waitingForCloud" } })
	})

	it("a watch reporting an unfinished cloud listing is no error, an unreachable server is offline", () => {
		const runtime = createPairRuntime()
		const status = { consecutiveFailures: 1, lastFailure: syncFailure(fakeSdk.ErrorKind.StaleState, "stale"), state: 0 }

		reduceWatchStatus(fakeSdk, runtime, status)
		expect(runtime).toMatchObject({ lastError: null, halted: null })

		reduceWatchStatus(fakeSdk, runtime, { ...status, lastFailure: syncFailure(fakeSdk.ErrorKind.Reqwest, "connect") })
		expect(runtime).toMatchObject({ lastError: "connect", halted: "offline" })

		expect(
			createPairRuntime(pairInfo({ lastPassFailure: syncFailure(fakeSdk.ErrorKind.StaleState, "stale") }), fakeSdk).lastError
		).toBeNull()
	})

	it("a clean status after a stale one that still carries the outage is no longer offline", () => {
		const state = new Map([
			["1", createPairRuntime(pairInfo({ lastPassFailure: syncFailure(fakeSdk.ErrorKind.Reqwest, "connect") }), fakeSdk)]
		])
		const runtime = state.get("1") ?? createPairRuntime()

		reduceEvents(fakeSdk, state, [
			passEvent({ tag: "AwaitingRemote" }),
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			passEvent({ tag: "PassCompleted", inner: { report: report() } })
		])
		// The engine publishes the subscription grant before the pass's health, so one status still carries the outage.
		reduceWatchStatus(fakeSdk, runtime, {
			consecutiveFailures: 4,
			lastFailure: syncFailure(fakeSdk.ErrorKind.Reqwest, "connect"),
			state: fakeSdk.WatchState.Running
		})
		reduceWatchStatus(fakeSdk, runtime, { consecutiveFailures: 0, state: fakeSdk.WatchState.Running })

		expect(runtime).toMatchObject({ halted: null, lastError: null })
	})

	it("a watch's clean status at its start keeps the error carried from before", () => {
		const runtime = createPairRuntime(pairInfo({ lastPassFailure: syncFailure(fakeSdk.ErrorKind.Reqwest, "connect") }), fakeSdk)

		reduceWatchStatus(fakeSdk, runtime, { consecutiveFailures: 0, state: fakeSdk.WatchState.Running })

		expect(runtime).toMatchObject({ halted: "offline", lastError: "connect" })
	})

	it("a pass halted by an expired session shows no halt, and signs out", () => {
		const state = new Map([["1", createPairRuntime()]])
		const reduced = reduceEvents(fakeSdk, state, [
			passEvent({ tag: "PassCompleted", inner: { report: report({ halted: fakeSdk.HaltReason.Unauthenticated }) } })
		])

		expect(reduced.authFailed).toBe(true)
		expect(state.get("1")?.halted).toBeNull()
	})

	it("a pair last failing offline at open shows as offline", () => {
		expect(createPairRuntime(pairInfo({ lastPassFailure: syncFailure(fakeSdk.ErrorKind.Reqwest, "x") }), fakeSdk).halted).toBe(
			"offline"
		)
	})
})

describe("offline aggregate", () => {
	const offline = () => passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.Reqwest, "connect"), cause: 0 } })
	const retry = () => [passEvent({ tag: "AwaitingRemote" }), passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } })]

	it("is offline while every running pair is, through the retry passes of the outage", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo(), pairInfo({ id: 2n, paused: true })])
		runtime.events([offline()])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "offline", syncing: false }])

		runtime.events(retry())
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		runtime.events([offline()])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "offline", syncing: false }])
	})

	it("stays offline through a retry pass that plans from the cache and fails to reach the server", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.events([offline()])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		runtime.events([
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			passEvent({ tag: "Planned", inner: { actions: 1n } })
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		runtime.events([offline()])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "offline", syncing: false }])
	})

	it("stays offline through what a retry pass does without the server", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.events([
			offline(),
			...retry(),
			passEvent({ tag: "Planned", inner: { actions: 5n } }),
			passEvent({ tag: "Conflict", inner: { relPath: "c.txt", reason: DIVERGED } }),
			passEvent({ tag: "CreatingLocalDir", inner: { relPath: "dir" } }),
			passEvent({ tag: "MovingLocal", inner: { from: "a", to: "dir/a" } }),
			passEvent({ tag: "DeletingLocal", inner: { relPath: "b" } }),
			passEvent({ tag: "AdoptedBaseline", inner: { relPath: "same.txt" } }),
			passEvent({
				tag: "NetworkState",
				inner: { relPath: "d.bin", direction: fakeSdk.TransferDirection.Download, state: { tag: "WaitingForNetwork" } }
			}),
			passEvent({ tag: "ActionFailed", inner: { failure: syncFailure(fakeSdk.ErrorKind.Reqwest, "connect", "e.txt") } })
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "offline", syncing: false }])
	})

	it.each<SyncPassEvent["event"]>([
		{ tag: "Progress", inner: { relPath: "a", direction: fakeSdk.TransferDirection.Upload, bytes: 1n, total: 2n } },
		{ tag: "Uploading", inner: { relPath: "a" } },
		{ tag: "Downloading", inner: { relPath: "a" } },
		{ tag: "CreatingRemoteDir", inner: { relPath: "a" } },
		{ tag: "MovingRemote", inner: { from: "a", to: "b" } },
		{ tag: "TrashingRemote", inner: { relPath: "a" } }
	])("leaves offline as soon as a retry pass shows the server answered: $tag", async evidence => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.events([offline()])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		runtime.events([...retry(), passEvent({ tag: "Planned", inner: { actions: 3n } }), passEvent(evidence)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate").at(-1)).toEqual({ t: "aggregate", state: "syncing", syncing: true })

		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report() } })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate").at(-1)).toEqual({ t: "aggregate", state: "idle", syncing: false })
	})

	it("is not offline while another running pair reaches the server, nor with only paused pairs", async () => {
		const both = feed()

		both.runtime.setPairs([pairInfo(), pairInfo({ id: 2n })])
		both.runtime.events([offline()])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		both.runtime.events(retry())
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(both.of("aggregate")).not.toContainEqual({ t: "aggregate", state: "offline", syncing: false })

		const paused = feed()

		paused.runtime.setPairs([pairInfo({ paused: true })])
		paused.runtime.events([offline()])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(paused.of("aggregate")).toEqual([])
	})

	it("a clean watch status after the outage ends a retry's offline", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.events([offline(), passEvent({ tag: "AwaitingRemote" })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "offline", syncing: false }])

		// The pass still waits for the cloud listing, now as one that reached the server: quit and restart ask.
		runtime.watchStatus(1n, { consecutiveFailures: 0, state: 0 })
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("aggregate").at(-1)).toEqual({ t: "aggregate", state: "idle", syncing: true })
	})
})

describe("reaching the server again", () => {
	const offline = (pairId = 1n) =>
		passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.Reqwest, "connect"), cause: 0 } }, pairId)
	const online = (pairId = 1n) => passEvent({ tag: "PassCompleted", inner: { report: report() } }, pairId)

	it("reports an offline pair reaching the server once", () => {
		const { runtime, onReachable } = feed()

		runtime.setPairs([pairInfo()])
		runtime.events([online()])
		expect(onReachable).not.toHaveBeenCalled()

		runtime.events([offline(), offline()])
		runtime.watchStatus(1n, { consecutiveFailures: 2, lastFailure: syncFailure(fakeSdk.ErrorKind.Reqwest, "connect"), state: 0 })
		expect(onReachable).not.toHaveBeenCalled()

		runtime.events([online()])
		runtime.watchStatus(1n, { consecutiveFailures: 0, state: 0 })
		runtime.events([online()])
		expect(onReachable).toHaveBeenCalledOnce()

		// A retry is no verdict; a pass that cannot tell (the cloud listing not ready) is none either.
		runtime.events([offline(), passEvent({ tag: "AwaitingRemote" })])
		runtime.events([passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.StaleState, "stale"), cause: 0 } })])
		expect(onReachable).toHaveBeenCalledOnce()

		runtime.events([online()])
		expect(onReachable).toHaveBeenCalledTimes(2)
	})

	it("reports one outage across pairs once", () => {
		const { runtime, onReachable } = feed()

		runtime.setPairs([pairInfo(), pairInfo({ id: 2n }), pairInfo({ id: 3n })])
		runtime.events([offline(1n), offline(2n), offline(3n)])
		runtime.events([online(2n), online(1n)])
		runtime.events([online(3n)])
		expect(onReachable).toHaveBeenCalledOnce()

		// Another outage while one pair still had not reached the server again.
		runtime.events([offline(1n), offline(2n)])
		runtime.events([online(1n), online(2n)])
		expect(onReachable).toHaveBeenCalledTimes(2)
	})

	it("tells once when an outage starts", () => {
		const { runtime, onReachable, onUnreachable } = feed()

		runtime.setPairs([pairInfo(), pairInfo({ id: 2n })])
		runtime.events([offline(1n), offline(2n)])
		expect(onUnreachable).toHaveBeenCalledOnce()

		runtime.events([online(1n), online(2n)])
		expect(onReachable).toHaveBeenCalledOnce()

		runtime.events([offline(1n)])
		expect(onUnreachable).toHaveBeenCalledTimes(2)

		const stored = feed()

		stored.runtime.setPairs([pairInfo({ lastPassFailure: syncFailure(fakeSdk.ErrorKind.Reqwest, "connect") })])
		expect(stored.onUnreachable).toHaveBeenCalledOnce()
	})

	it("counts a pair stored offline, and not a pair removed while offline", () => {
		const { runtime, onReachable } = feed()

		runtime.setPairs([pairInfo({ lastPassFailure: syncFailure(fakeSdk.ErrorKind.Reqwest, "connect") })])
		runtime.setPairs([pairInfo()])
		runtime.events([online()])
		expect(onReachable).toHaveBeenCalledOnce()

		runtime.events([offline()])
		runtime.setPairs([])
		runtime.setPairs([pairInfo()])
		runtime.events([online()])
		expect(onReachable).toHaveBeenCalledOnce()
	})

	it("an unverified certificate is no way back", () => {
		const { runtime, onReachable } = feed()
		const tls = passEvent({
			tag: "PassFailed",
			inner: { error: sdkErrorValue(fakeSdk.ErrorKind.TlsVerification, "certificate"), cause: 0 }
		})

		runtime.setPairs([pairInfo()])
		runtime.events([offline(), tls])
		expect(onReachable).not.toHaveBeenCalled()

		runtime.events([online()])
		expect(onReachable).toHaveBeenCalledOnce()
	})
})

describe("a deleted cloud directory", () => {
	const failed = (kind: number) =>
		passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(kind, "registering sync root"), cause: 0 } })

	it("shows a pair whose cloud directory was deleted, asking for attention", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.rootsDeleted([REMOTE_ROOT.toUpperCase()])
		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "remoteRootDeleted" }] })
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "attention", syncing: false }])
	})

	it("keeps a deleted root through offline retries until a pass completes", async () => {
		const { runtime, of } = feed()
		const shows = async (halted: string | null) => {
			await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
			expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted }] })
		}

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.rootsDeleted([REMOTE_ROOT])
		runtime.events([failed(fakeSdk.ErrorKind.Reqwest)])
		await shows("remoteRootDeleted")

		runtime.events([passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } })])
		await shows("remoteRootDeleted")

		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await shows("remoteRootDeleted")

		runtime.events([
			passEvent({ tag: "PassCompleted", inner: { report: report({ passFailure: syncFailure(fakeSdk.ErrorKind.Server, "x") }) } })
		])
		await shows("remoteRootDeleted")

		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report() } })])
		await shows(null)
		expect(of("aggregate").at(-1)).toEqual({ t: "aggregate", state: "idle", syncing: false })
	})

	it("ignores deleted roots no pair syncs, and a paused pair's", async () => {
		const other = feed()

		other.runtime.setPairs([pairInfo()])
		other.runtime.subscribe(true)
		other.runtime.rootsDeleted(["11111111-2222-4333-8444-555555555555"])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(other.of("overview").at(-1)).toMatchObject({ pairs: [{ halted: null }] })

		const paused = feed()

		paused.runtime.setPairs([pairInfo({ paused: true })])
		paused.runtime.subscribe(true)
		paused.runtime.rootsDeleted([REMOTE_ROOT])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(paused.of("overview").at(-1)).toMatchObject({ pairs: [{ halted: null }] })
	})

	it("after a restart checks a root once on an InvalidState failure, and shows it deleted when it is gone", async () => {
		const checkRootGone = vi.fn(() => Promise.resolve(true))
		const { runtime, of } = feed(checkRootGone)

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(checkRootGone).toHaveBeenCalledExactlyOnceWith(REMOTE_ROOT)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "remoteRootDeleted" }] })

		// Marked, a later failure checks nothing.
		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(checkRootGone).toHaveBeenCalledOnce()
	})

	it("checks a present root once per run, and again after a check that failed", async () => {
		const present = vi.fn(() => Promise.resolve(false))
		const once = feed(present)

		once.runtime.setPairs([pairInfo()])
		once.runtime.subscribe(true)
		once.runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		once.runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(present).toHaveBeenCalledOnce()
		// The generic error stays.
		expect(once.of("overview").at(-1)).toMatchObject({ pairs: [{ halted: null, lastError: "registering sync root" }] })

		const unknownThenGone = vi.fn<(remoteRoot: string) => Promise<boolean | null>>()

		unknownThenGone.mockResolvedValueOnce(null).mockResolvedValueOnce(true)

		const retried = feed(unknownThenGone)

		retried.runtime.setPairs([pairInfo()])
		retried.runtime.subscribe(true)
		retried.runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(retried.of("overview").at(-1)).toMatchObject({ pairs: [{ halted: null }] })

		retried.runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(unknownThenGone).toHaveBeenCalledTimes(2)
		expect(retried.of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "remoteRootDeleted" }] })

		// An offline failure, or a paused pair's, never checks.
		const never = vi.fn(() => Promise.resolve(true))
		const offline = feed(never)

		offline.runtime.setPairs([pairInfo(), pairInfo({ id: 2n, paused: true })])
		offline.runtime.events([
			failed(fakeSdk.ErrorKind.Reqwest),
			passEvent({ tag: "PassFailed", inner: { error: sdkErrorValue(fakeSdk.ErrorKind.InvalidState, "x"), cause: 0 } }, 2n)
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(never).not.toHaveBeenCalled()
	})

	it("checks a pair re-added after its removal again", async () => {
		const present = vi.fn(() => Promise.resolve(false))
		const { runtime } = feed(present)

		runtime.setPairs([pairInfo()])
		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		runtime.setPairs([])
		runtime.setPairs([pairInfo()])
		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(present).toHaveBeenCalledTimes(2)
	})

	it("drops a gone answer that arrives after a pass succeeded", async () => {
		let answer: (gone: boolean | null) => void = () => undefined
		const checkRootGone = vi.fn(
			() =>
				new Promise<boolean | null>(resolve => {
					answer = resolve
				})
		)
		const { runtime, of } = feed(checkRootGone)

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		// Restored from the trash while the check is in flight.
		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report() } })])
		answer(true)
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(checkRootGone).toHaveBeenCalledOnce()
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: null }] })
	})

	it("keeps a deleted root through a paused pass that read nothing", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.rootsDeleted([REMOTE_ROOT])
		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report({ paused: true }) } })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "remoteRootDeleted" }] })
	})

	it("keeps a deleted root through a halted pass that read nothing of it", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.rootsDeleted([REMOTE_ROOT])
		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report({ halted: fakeSdk.HaltReason.RemoteUnavailable }) } })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "remoteRootDeleted" }] })
	})

	it("checks again after a pass read the root, when the deletion's cache message was lost", async () => {
		const checkRootGone = vi.fn<(remoteRoot: string) => Promise<boolean | null>>()

		checkRootGone.mockResolvedValueOnce(false).mockResolvedValue(true)

		const { runtime, of } = feed(checkRootGone)

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		// An unrelated InvalidState: the root is there.
		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report() } })])

		// Deleted; no SyncRootsDeleted arrives.
		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(checkRootGone).toHaveBeenCalledTimes(2)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "remoteRootDeleted" }] })
	})

	it("checks again when a pass already in flight cleared a deletion's mark", async () => {
		const checkRootGone = vi.fn<(remoteRoot: string) => Promise<boolean | null>>()

		checkRootGone.mockResolvedValueOnce(false).mockResolvedValue(true)

		const { runtime, of } = feed(checkRootGone)

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		runtime.events([passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } })])
		runtime.rootsDeleted([REMOTE_ROOT])
		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report() } })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: null }] })

		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(checkRootGone).toHaveBeenCalledTimes(2)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "remoteRootDeleted" }] })
	})

	it("checks a root checked earlier in the run once more after a resume", async () => {
		const checkRootGone = vi.fn<(remoteRoot: string) => Promise<boolean | null>>()

		checkRootGone.mockResolvedValueOnce(false).mockResolvedValue(true)

		const { runtime, of } = feed(checkRootGone)

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		// Paused, trashed, resumed.
		runtime.setPairs([pairInfo({ paused: true })])
		runtime.resumed("1")
		runtime.setPairs([pairInfo()])
		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(checkRootGone).toHaveBeenCalledTimes(2)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "remoteRootDeleted" }] })

		// Once per resume: a further failure checks nothing.
		runtime.events([failed(fakeSdk.ErrorKind.InvalidState)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(checkRootGone).toHaveBeenCalledTimes(2)
	})
})

describe("degraded watchers", () => {
	const LIMIT = "\\\\?\\C:\\Sync\\deep: too many watched directories"
	const status = (degraded: { local?: string; remote?: string }) => ({
		consecutiveFailures: 0,
		state: fakeSdk.WatchState.Running,
		...(degraded.local === undefined ? {} : { localEventsDegraded: degraded.local }),
		...(degraded.remote === undefined ? {} : { remoteEventsDegraded: degraded.remote })
	})

	it("carries each watcher's reason, and keeps the object while the reasons stay", () => {
		const runtime = createPairRuntime(pairInfo({ watchStatus: status({ local: "inotify limit" }) }), fakeSdk)

		expect(runtime.degraded).toEqual({ local: "inotify limit", remote: null })

		const kept = runtime.degraded

		reduceWatchStatus(fakeSdk, runtime, status({ local: "inotify limit" }))
		expect(runtime.degraded).toBe(kept)

		reduceWatchStatus(fakeSdk, runtime, status({ local: "inotify limit", remote: "socket not connected" }))
		expect(runtime.degraded).toEqual({ local: "inotify limit", remote: "socket not connected" })

		reduceWatchStatus(fakeSdk, runtime, status({ local: "inotify limit" }))
		expect(runtime.degraded).toEqual({ local: "inotify limit", remote: null })
	})

	it("sends the reasons in the overview", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.watchStatus(1n, status({ remote: "socket not connected" }))
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ degraded: { local: null, remote: "socket not connected" } }] })
	})

	it("logs a reason once when it appears or changes, and the remote one clearing", () => {
		const { runtime, log } = feed()

		runtime.setPairs([pairInfo()])
		runtime.watchStatus(1n, status({}))
		expect(log.warn).not.toHaveBeenCalled()

		runtime.watchStatus(1n, status({ local: LIMIT }))
		runtime.watchStatus(1n, status({ local: LIMIT }))
		expect(log.warn.mock.calls).toEqual([["sync: pair 1 local watching degraded: C:\\Sync\\deep: too many watched directories"]])

		runtime.watchStatus(1n, status({ local: LIMIT, remote: "socket not connected" }))
		runtime.watchStatus(1n, status({ local: LIMIT, remote: "subscription refused" }))
		runtime.watchStatus(1n, status({ local: LIMIT }))
		runtime.watchStatus(1n, status({ local: LIMIT }))

		expect(log.warn.mock.calls.slice(1)).toEqual([
			["sync: pair 1 remote watching degraded: socket not connected"],
			["sync: pair 1 remote watching degraded: subscription refused"]
		])
		expect(log.info.mock.calls).toEqual([["sync: pair 1 remote watching restored"]])
	})

	it("logs the reason a pair's stored watch status already holds", () => {
		const { runtime, log } = feed()

		runtime.setPairs([pairInfo({ watchStatus: status({ local: "inotify limit" }) })])
		runtime.setPairs([pairInfo({ watchStatus: status({ local: "inotify limit" }) })])

		expect(log.warn.mock.calls).toEqual([["sync: pair 1 local watching degraded: inotify limit"]])
	})
})

describe("a retry", () => {
	const PASS = { tag: "PassStarted", inner: { mode: 0 } } as Parameters<typeof passEvent>[0]
	const DONE: Parameters<typeof passEvent>[0] = { tag: "PassCompleted", inner: { report: report() } }
	const failed = (kind: number) => passFailed(kind, "no")

	// A feed whose pair 1 has `left` problems when counted, with pass 4 in flight.
	function retried(left = 0n, listed = pairInfo({ id: 1n })) {
		const counted = { total: left }
		const countProblems = vi.fn(() => Promise.resolve({ total: counted.total, revision: 7n, groups: [] }))
		const { runtime, of } = feed(undefined, countProblems)

		runtime.setPairs([listed])
		runtime.subscribe(true)
		runtime.events([passEvent(PASS, 1n, 1000n, 4n)])

		// The pair as posted after what came in, and the counts that settled.
		const state = async () => {
			await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

			const last = of("overview").at(-1)
			const pair = last?.t === "overview" ? last.pairs[0] : undefined

			return { retrying: pair?.retrying, outcome: pair?.retryOutcome }
		}

		// Retry all as the host runs it: asked for, then the pass requestPass named, if given (null: none could be asked
		// for). Its id.
		const retry = (pass?: bigint | null) => {
			const id = runtime.retryAsked("1") ?? 0

			if (pass !== undefined) {
				runtime.retryPass("1", id, pass)
			}

			return id
		}

		return { runtime, of, state, counted, countProblems, retry }
	}

	it("is told at once, before the engine names its pass", () => {
		const { of, retry } = retried()

		retry()
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ retrying: true, retryOutcome: null }] })
	})

	it("ends with the first pass to end whose id is the one requestPass named or later, gaps between them", async () => {
		const { runtime, state, retry } = retried()

		const id = retry()
		runtime.events([passEvent(DONE, 1n, 1000n, 4n)])
		expect(await state()).toEqual({ retrying: true, outcome: null })
		runtime.retryPass("1", id, 6n)
		runtime.events([passEvent(PASS, 1n, 1000n, 5n), passEvent(DONE, 1n, 1000n, 5n)])
		expect(await state()).toEqual({ retrying: true, outcome: null })
		runtime.events([passEvent(PASS, 1n, 1000n, 9n), passEvent(DONE, 1n, 1000n, 9n)])
		expect(await state()).toEqual({ retrying: false, outcome: "resolved" })
	})

	it("ends at once when its pass ended before requestPass answered", async () => {
		const { runtime, state, countProblems, retry } = retried(2n)

		const id = retry()
		runtime.events([passEvent(DONE, 1n, 1000n, 4n), passEvent(PASS, 1n, 1000n, 6n), passEvent(DONE, 1n, 1000n, 6n)])
		countProblems.mockClear()
		runtime.retryPass("1", id, 5n)
		expect(countProblems).toHaveBeenCalledWith(1n)
		expect(await state()).toEqual({ retrying: false, outcome: "remaining" })
	})

	it("says whether problems are left from a count made after its pass ended", async () => {
		const { runtime, state, counted, countProblems, retry } = retried(3n)

		retry(5n)
		await state()
		counted.total = 0n
		countProblems.mockClear()
		runtime.events([passEvent(PASS, 1n, 1000n, 5n), passEvent(DONE, 1n, 1000n, 5n)])
		expect(countProblems).toHaveBeenCalledTimes(1)
		expect(await state()).toEqual({ retrying: false, outcome: "resolved" })
	})

	it("says nothing of a pass whose problems could not be counted", async () => {
		const { runtime, state, countProblems, retry } = retried()

		retry(5n)
		countProblems.mockRejectedValue(new Error("closed"))
		runtime.events([passEvent(DONE, 1n, 1000n, 5n)])
		expect(await state()).toEqual({ retrying: false, outcome: null })
	})

	it("ends as failed with a failed pass, not with one whose cloud listing was not ready", async () => {
		const { runtime, state, retry } = retried()

		retry(5n)
		runtime.events([passEvent(failed(fakeSdk.ErrorKind.StaleState), 1n, 1000n, 5n)])
		expect(await state()).toEqual({ retrying: true, outcome: null })
		runtime.events([passEvent(failed(fakeSdk.ErrorKind.Io), 1n, 1000n, 6n)])
		expect(await state()).toEqual({ retrying: false, outcome: "failed" })
	})

	it("is not served by a pass whose cloud listing was not ready before requestPass answered", async () => {
		const { runtime, state, retry } = retried()

		const id = retry()
		runtime.events([passEvent(failed(fakeSdk.ErrorKind.StaleState), 1n, 1000n, 5n)])
		runtime.retryPass("1", id, 5n)
		expect(await state()).toEqual({ retrying: true, outcome: null })
	})

	it.each([
		[
			"could not take the drive lock",
			{ passFailure: syncFailure(fakeSdk.ErrorKind.Reqwest, "lock", "", fakeSdk.SyncFailureStep.DriveLock), interrupted: 3n }
		],
		["was refused", { refused: fakeSdk.RefuseReason.RemoteCollision }],
		// Cancelled by a pause while it ran, or stopped at the store: it did not get to every item.
		["gave up actions it planned", { interrupted: 2n }]
	])("ends as failed with a pass that %s", async (_name, fields) => {
		const { runtime, state, retry } = retried()

		retry(5n)
		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report(fields) } }, 1n, 1000n, 5n)])
		expect(await state()).toEqual({ retrying: false, outcome: "failed" })
	})

	it("is not served by a pass that found the pair paused", async () => {
		const { runtime, state, retry } = retried()

		retry(5n)
		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report({ paused: true }) } }, 1n, 1000n, 5n)])
		expect(await state()).toEqual({ retrying: true, outcome: null })
	})

	it("ends with a pause, without a word on it", async () => {
		const { runtime, state, retry } = retried()

		retry(5n)
		runtime.setPairs([pairInfo({ id: 1n, paused: true })])
		expect(await state()).toEqual({ retrying: false, outcome: null })
		runtime.setPairs([pairInfo({ id: 1n })])
		runtime.events([passEvent(DONE, 1n, 1000n, 5n)])
		expect(await state()).toEqual({ retrying: false, outcome: null })
	})

	it("does not start waiting for a pair the pair list shows paused", async () => {
		const { runtime, state, retry } = retried()

		runtime.setPairs([pairInfo({ id: 1n, paused: true })])
		retry()
		expect(await state()).toEqual({ retrying: false, outcome: null })
	})

	it("stops when no pass could be asked for", async () => {
		const { state, retry } = retried()

		retry(null)
		expect(await state()).toEqual({ retrying: false, outcome: null })
	})

	it("forgets the last one's outcome once another is asked for", async () => {
		const { runtime, state, retry } = retried()

		retry(5n)
		runtime.events([passEvent(failed(fakeSdk.ErrorKind.Io), 1n, 1000n, 5n)])
		expect(await state()).toEqual({ retrying: false, outcome: "failed" })
		retry()
		expect(await state()).toEqual({ retrying: true, outcome: null })
	})

	it.each([
		["stopped", fakeSdk.WatchState.Stopped],
		["whose pair was removed", fakeSdk.WatchState.PairRemoved]
	])("ends with a watch %s, which runs no pass", async (_name, watchState) => {
		const { runtime, state, retry } = retried()

		retry(5n)
		runtime.watchStatus(1n, { consecutiveFailures: 0, state: watchState })
		expect(await state()).toEqual({ retrying: false, outcome: null })
	})

	it("gives each retry an id the outcome is told with, which the overview carries", async () => {
		const { runtime, of, retry } = retried()
		const first = retry(5n)

		runtime.events([passEvent(DONE, 1n, 1000n, 5n)])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ retrying: false, retryId: first, retryOutcome: "resolved" }] })

		const second = retry(6n)

		expect(second).toBeGreaterThan(first)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ retrying: true, retryId: second, retryOutcome: null }] })
	})

	it("keeps the wait of the newest of two retries asked for over each other, whatever order they are answered in", async () => {
		const { runtime, state } = retried()
		const older = runtime.retryAsked("1") ?? 0
		const newer = runtime.retryAsked("1") ?? 0

		// The newer one names a later pass; the older one's answer, smaller, comes after it and changes nothing.
		runtime.retryPass("1", newer, 7n)
		runtime.retryPass("1", older, 5n)
		runtime.events([passEvent(PASS, 1n, 1000n, 5n), passEvent(DONE, 1n, 1000n, 5n)])
		expect(await state()).toEqual({ retrying: true, outcome: null })
		runtime.events([passEvent(PASS, 1n, 1000n, 7n), passEvent(DONE, 1n, 1000n, 7n)])
		expect(await state()).toEqual({ retrying: false, outcome: "resolved" })
	})

	it("keeps the newer retry's wait when the older one could not ask for its pass", async () => {
		const { runtime, state } = retried()
		const older = runtime.retryAsked("1") ?? 0
		const newer = runtime.retryAsked("1") ?? 0

		runtime.retryPass("1", older, null)
		expect(await state()).toEqual({ retrying: true, outcome: null })
		runtime.retryPass("1", newer, 6n)
		runtime.events([passEvent(PASS, 1n, 1000n, 6n), passEvent(DONE, 1n, 1000n, 6n)])
		expect(await state()).toEqual({ retrying: false, outcome: "resolved" })
	})

	it("asks nothing of a pair no longer listed, and makes it no state", async () => {
		const { runtime, of, retry } = retried()
		const id = retry()

		runtime.setPairs([])
		expect(runtime.retryAsked("1")).toBeNull()
		runtime.retryPass("1", id, 5n)
		runtime.setPairs([pairInfo({ id: 1n })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		// Listed again, it starts afresh: no retry runs.
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ retrying: false, retryId: 0, retryOutcome: null }] })
	})
})

describe("a pair's problems", () => {
	function counting() {
		const counted: ProblemCount = { total: 2n, revision: 3n, groups: [] }
		const countProblems = vi.fn(() => Promise.resolve({ ...counted }))
		const { runtime, of } = feed(undefined, countProblems)

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)

		return { runtime, of, counted, countProblems }
	}

	it("are counted again when the host says they changed without an event", async () => {
		const { runtime, of, counted, countProblems } = counting()

		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS * 2)
		counted.revision = 9n
		runtime.problemsChanged("1")
		runtime.problemsChanged("2")
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS * 2)
		expect(countProblems).toHaveBeenCalledTimes(2)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ problemsRevision: "9" }] })
	})

	it("are counted for a new pair, and again after what can change them, once per report", async () => {
		const { runtime, of, counted, countProblems } = counting()

		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS * 2)
		expect(countProblems).toHaveBeenCalledTimes(1)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ issues: { failed: 2 }, problemsRevision: "3" }] })

		counted.total = 5n
		counted.revision = 4n
		runtime.events([
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			passEvent({ tag: "Planned", inner: { actions: 2n } }),
			passEvent({ tag: "ActionFailed", inner: { failure: syncFailure(fakeSdk.ErrorKind.Io, "denied", "a") } }),
			passEvent({ tag: "PassCompleted", inner: { report: report() } })
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS * 2)
		expect(countProblems).toHaveBeenCalledTimes(2)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ issues: { failed: 5 }, problemsRevision: "4" }] })

		// Nothing that can change them.
		runtime.events([passEvent({ tag: "Uploading", inner: { relPath: "b" } })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(countProblems).toHaveBeenCalledTimes(2)

		runtime.events([passEvent(passFailed(fakeSdk.ErrorKind.Io, "no"))])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(countProblems).toHaveBeenCalledTimes(3)
	})

	it("keep the newest count when an older one lands after it", async () => {
		const answers: ((count: ProblemCount) => void)[] = []
		const countProblems = vi.fn(
			() =>
				new Promise<ProblemCount>(resolve => {
					answers.push(resolve)
				})
		)
		const { runtime, of } = feed(undefined, countProblems)

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		runtime.events([passEvent({ tag: "Planned", inner: { actions: 1n } })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(answers).toHaveLength(2)

		answers[1]?.({ total: 4n, revision: 9n, groups: [] })
		answers[0]?.({ total: 1n, revision: 8n, groups: [] })
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ issues: { failed: 4 }, problemsRevision: "9" }] })
	})

	it("are logged and left as they were when they could not be counted", async () => {
		const { runtime, of, countProblems } = counting()

		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		countProblems.mockRejectedValue(new Error("closed"))
		runtime.events([passEvent({ tag: "Planned", inner: { actions: 1n } })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS * 2)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ issues: { failed: 2 }, problemsRevision: "3" }] })
	})

	it("count none while an outage's pass retries, and again once it reached the server", async () => {
		const { runtime, of, counted, countProblems } = counting()

		runtime.events([passEvent(passFailed(fakeSdk.ErrorKind.Reqwest, "connect"))])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS * 2)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: "offline", issues: { failed: 2 } }] })
		expect(of("aggregate").at(-1)).toMatchObject({ state: "offline" })

		runtime.events([passEvent({ tag: "AwaitingRemote" })])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ halted: null, issues: { failed: 0 } }] })

		counted.total = 1n
		runtime.events([
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			passEvent({ tag: "Planned", inner: { actions: 1n } })
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS * 2)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ issues: { failed: 0 } }] })

		countProblems.mockClear()

		// Counted once as the server answers, not with every progress after it.
		for (const bytes of [1n, 2n, 3n]) {
			runtime.events([
				passEvent({ tag: "Progress", inner: { relPath: "a", direction: fakeSdk.TransferDirection.Upload, bytes, total: 9n } })
			])
			await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS * 2)
			expect(of("overview").at(-1)).toMatchObject({ pairs: [{ issues: { failed: 1 } }] })
		}

		expect(countProblems).toHaveBeenCalledOnce()
	})
})

describe("a connection that drops while a pair syncs", () => {
	const cause = fakeSdk.SyncProblemCause
	const unreachable = (count: bigint) => ({ cause: cause.ServerUnreachable, count })

	// A converged pair whose engine lists no problems, counted as the engine answers `counted`.
	async function converged() {
		const counted: ProblemCount = { total: 0n, revision: 1n, groups: [] }
		const countProblems = vi.fn(() => Promise.resolve({ ...counted }))
		const { runtime, of } = feed(undefined, countProblems)

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS * 2)

		// What the rail and the tray read once the feed reported: the pair's failed count and the aggregate.
		const settled = async () => {
			await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS * 2)

			const last = of("overview").at(-1)
			const aggregate = of("aggregate").at(-1)

			return {
				failed: last?.t === "overview" ? last.pairs[0]?.issues.failed : undefined,
				state: aggregate?.t === "aggregate" ? aggregate.state : undefined
			}
		}

		return { runtime, counted, settled }
	}

	it("never asks for attention: from the failed upload, through the outage, to the pass after the lift", async () => {
		const { runtime, counted, settled } = await converged()

		// The edit's pass plans from the cache, and its upload fails as the server is gone; the engine lists that.
		runtime.events([
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }, 1n, 1000n, 2n),
			passEvent({ tag: "Planned", inner: { actions: 1n } }, 1n, 1000n, 2n)
		])
		counted.total = 1n
		counted.revision = 2n
		counted.groups = [unreachable(1n)]
		runtime.events([
			passEvent(
				{ tag: "ActionFailed", inner: { failure: syncFailure(fakeSdk.ErrorKind.Reqwest, "connect", "edit.txt") } },
				1n,
				1000n,
				2n
			)
		])
		expect(await settled()).toEqual({ failed: 0, state: "syncing" })

		// The pass ends halted offline; the pair's own problem joins the item's.
		counted.total = 2n
		counted.revision = 3n
		counted.groups = [unreachable(2n)]
		runtime.events([
			passEvent(
				{
					tag: "PassCompleted",
					inner: { report: report({ halted: fakeSdk.HaltReason.RemoteUnavailable, failuresTotal: 1n }) }
				},
				1n,
				1000n,
				2n
			)
		])
		expect(await settled()).toEqual({ failed: 0, state: "offline" })

		// A retry while the block holds fails again.
		runtime.events([
			passEvent({ tag: "AwaitingRemote" }, 1n, 2000n, 3n),
			passEvent(passFailed(fakeSdk.ErrorKind.Reqwest, "connect"), 1n, 2000n, 3n)
		])
		expect(await settled()).toEqual({ failed: 0, state: "offline" })

		// The lift: the next pass plans while the engine still lists the outage's problems, until it ends.
		runtime.events([
			passEvent({ tag: "AwaitingRemote" }, 1n, 3000n, 4n),
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }, 1n, 3000n, 4n),
			passEvent({ tag: "Planned", inner: { actions: 1n } }, 1n, 3000n, 4n),
			passEvent({ tag: "Uploading", inner: { relPath: "edit.txt" } }, 1n, 3000n, 4n)
		])
		expect(await settled()).toEqual({ failed: 0, state: "syncing" })

		counted.total = 0n
		counted.revision = 4n
		counted.groups = []
		runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report({ uploaded: 1n }) } }, 1n, 3000n, 4n)])
		expect(await settled()).toEqual({ failed: 0, state: "idle" })
	})

	it("still asks for attention for a real failure among the outage's", async () => {
		const { runtime, counted, settled } = await converged()

		counted.total = 3n
		counted.revision = 2n
		counted.groups = [unreachable(2n), { cause: cause.AccessDenied, count: 1n }]
		runtime.events([
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			passEvent({ tag: "Planned", inner: { actions: 2n } }),
			passEvent({ tag: "ActionFailed", inner: { failure: syncFailure(fakeSdk.ErrorKind.Io, "denied", "a") } })
		])
		expect(await settled()).toEqual({ failed: 1, state: "attention" })
	})
})

describe("unsyncable items the problems leave out", () => {
	const step = fakeSdk.SyncFailureStep
	const cause = fakeSdk.SyncProblemCause
	const repeated = (relPath: string): UnsyncablePath => ({
		relPath,
		reason: { tag: "RepeatedFailure", inner: { attempts: 3, lastError: "denied", cause: cause.AccessDenied, retriesAtMs: 0n } }
	})
	const actionFailed = (relPath: string, failureStep: number, failureCause: number = cause.AccessDenied): SyncFailure => ({
		...syncFailure(fakeSdk.ErrorKind.Io, "denied", relPath, failureStep),
		cause: failureCause
	})

	it("are those that failed again and again under a directory that failed in the pass", () => {
		const unsyncable = [repeated("dir/a"), repeated("dir/sub/b"), repeated("dir/sub/c"), repeated("other/d")]
		const reported = report({
			unsyncable,
			unsyncableTotal: 4n,
			failures: [actionFailed("dir", step.CreateRemoteDir)],
			failuresTotal: 1n
		})

		expect(unlistedUnsyncable(fakeSdk, reported)).toBe(3)

		const state = new Map([["1", createPairRuntime()]])

		reduceEvents(fakeSdk, state, [passEvent({ tag: "PassCompleted", inner: { report: reported } })])
		expect(state.get("1")?.issues).toMatchObject({ unsyncable: 4, unsyncableUnlisted: 3 })
	})

	it("are those under a path that failed again and again itself, but not the path", () => {
		const reported = report({ unsyncable: [repeated("dir"), repeated("dir/a"), repeated("dirt")], unsyncableTotal: 3n })

		expect(unlistedUnsyncable(fakeSdk, reported)).toBe(1)
	})

	it("are none under a failure of the pass's own, of the local read or of a full side", () => {
		const reported = report({
			unsyncable: [
				repeated("a/x"),
				repeated("b/x"),
				repeated("c/x"),
				repeated("d/x"),
				{ relPath: "e/x", reason: { tag: "LocalNameCollision" } }
			],
			unsyncableTotal: 5n,
			failures: [
				actionFailed("a", step.LocalScan),
				actionFailed("b", step.CreateLocalDir, cause.DeviceFull),
				actionFailed("c", step.CreateRemoteDir, cause.AccountFull),
				actionFailed("", step.DriveLock),
				actionFailed("e", step.CreateLocalDir)
			],
			failuresTotal: 5n,
			halted: fakeSdk.HaltReason.LocalStorageFull
		})

		expect(unlistedUnsyncable(fakeSdk, reported)).toBe(0)
	})

	it("are counted under a full disk's failure in a pass that did not halt on it, which the engine's database met", () => {
		const under = [repeated("dir/a"), repeated("dir/b"), repeated("dir/sub/c"), repeated("base/x")]

		for (const halted of [undefined, fakeSdk.HaltReason.RemoteUnavailable]) {
			const reported = report({
				unsyncable: under,
				unsyncableTotal: 4n,
				failures: [actionFailed("dir", step.CreateLocalDir, cause.DeviceFull)],
				failuresTotal: 1n,
				...(halted === undefined ? {} : { halted })
			})

			expect(unlistedUnsyncable(fakeSdk, reported)).toBe(3)
		}

		const adopted = report({
			unsyncable: under,
			unsyncableTotal: 4n,
			failures: [actionFailed("base", step.AdoptBaseline, cause.DeviceFull)],
			failuresTotal: 1n
		})

		expect(unlistedUnsyncable(fakeSdk, adopted)).toBe(1)
	})

	it("are counted under an outage's failure too", () => {
		const reported = report({
			unsyncable: [repeated("dir/a")],
			unsyncableTotal: 1n,
			failures: [actionFailed("dir", step.MoveRemote, cause.ServerUnreachable)],
			failuresTotal: 1n
		})

		expect(unlistedUnsyncable(fakeSdk, reported)).toBe(1)
	})
})
