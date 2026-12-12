import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TransferNetState } from "@filen/sdk-rs"
import { type FromNative, SYNC_TRANSFERS_KEPT } from "../shared/nativeProtocol.ts"
import {
	createPairRuntime,
	createRuntimeFeed,
	FEED_INTERVAL_MS,
	reduceEvents,
	reduceWatchStatus,
	type PairRuntime
} from "../native/reducer.ts"
import { DIVERGED, fakeSdk, pairInfo, passEvent, REMOTE_ROOT, report, sdkErrorValue, syncFailure } from "./nativeFakes.ts"

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

function feed(checkRootGone?: (remoteRoot: string) => Promise<boolean | null>) {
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
		...(checkRootGone === undefined ? {} : { checkRootGone })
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
			passEvent({ tag: "Planned", inner: { actions: 3n } }),
			passEvent({ tag: "Uploading", inner: { relPath: "big.bin" } })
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
				{ id: "1", syncing: true, progress: { done: 1, total: 3 }, transfers: [{ relPath: "big.bin", bytes: 500, total: 1000 }] }
			]
		})
		// The upload is reported once it is done, not per progress step.
		expect(of("activity")).toHaveLength(0)
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "syncing", syncing: true }])
	})

	it("keeps every transfer in flight and only those", () => {
		const state = new Map<string, PairRuntime>()
		const progress = (relPath: string, bytes: bigint, total: bigint, direction = fakeSdk.TransferDirection.Upload) =>
			passEvent({ tag: "Progress", inner: { relPath, direction, bytes, total } })

		reduceEvents(fakeSdk, state, [
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			...Array.from({ length: SYNC_TRANSFERS_KEPT }, (_, index) =>
				passEvent({ tag: "Uploading", inner: { relPath: `f${String(index)}` } })
			),
			passEvent({ tag: "Downloading", inner: { relPath: "late.bin" } })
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
			// Begun again: one entry, in front.
			passEvent({ tag: "Uploading", inner: { relPath: "f12" } })
		])

		expect(transfers()?.slice(0, 2)).toEqual(["f12", "f15"])
		expect(transfers()).not.toContain("f14")
		expect(transfers()).not.toContain("f13")
		expect(transfers()).not.toContain("late.bin")
		expect(transfers()?.filter(relPath => relPath === "f12")).toHaveLength(1)
		expect(state.get("1")?.transfers[1]).toEqual({ relPath: "f15", direction: "upload", bytes: 10, total: 20 })

		// Progress past its start that was never seen begins one; its last step ends it.
		reduceEvents(fakeSdk, state, [progress("new.bin", 1n, 4n)])
		expect(transfers()?.[0]).toBe("new.bin")

		reduceEvents(fakeSdk, state, [passEvent({ tag: "Interrupted", inner: { actions: 3n } })])
		expect(transfers()).toEqual([])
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
			passEvent({ tag: "Uploading", inner: { relPath: "a.bin" } }),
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
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.subscribe(true)
		runtime.events([
			passEvent({ tag: "PassStarted", inner: { mode: fakeSdk.SyncMode.TwoWay } }),
			passEvent({ tag: "Planned", inner: { actions: 2n } }),
			passEvent({ tag: "Uploading", inner: { relPath: "a.txt" } }),
			passEvent({ tag: "Downloading", inner: { relPath: "b.txt" } }),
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
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

		expect(of("overview").at(-1)).toMatchObject({
			pairs: [
				{
					syncing: false,
					progress: null,
					transfers: [],
					lastSyncedAt: 2000,
					lastError: null,
					// The report's conflicts are its pass's; the held count comes from the host. A directory symlink is no
					// unsyncable path, counted over all of them, its list or not.
					issues: { conflicts: 0, heldDeletions: 3, unsyncable: 3, skippedSymlinks: 2, failed: 1 }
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
			{ unsyncable: [{ relPath: "a", reason: { tag: "LocalNameCollision" as const } }], unsyncableTotal: 1n },
			{ failuresTotal: 1n }
		]) {
			const { runtime, of } = feed()

			runtime.setPairs([pairInfo()])
			runtime.subscribe(true)
			runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report(fields) } })])
			await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

			expect(of("aggregate")).toEqual([{ t: "aggregate", state: "attention", syncing: false }])
		}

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

		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ issues: { unsyncable: 0, skippedSymlinks: 1 } }] })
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
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ issues: { unsyncable: 0, skippedSymlinks: 2500 } }] })
		expect(of("aggregate")).toEqual([])

		runtime.events([
			passEvent({
				tag: "PassCompleted",
				inner: { report: report({ unsyncable: [symlink], unsyncableTotal: 2500n, unsyncableLocalAliasTotal: 2497n }) }
			})
		])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		expect(of("overview").at(-1)).toMatchObject({ pairs: [{ issues: { unsyncable: 3, skippedSymlinks: 2497 } }] })
		expect(of("aggregate")).toEqual([{ t: "aggregate", state: "attention", syncing: false }])
	})

	it("an offline pass, halted or failing to lock, raises no attention for the failures it reports", async () => {
		for (const fields of [
			{
				halted: fakeSdk.HaltReason.RemoteUnavailable,
				passFailure: syncFailure(fakeSdk.ErrorKind.Server, "offline"),
				failuresTotal: 2n
			},
			{ passFailure: syncFailure(fakeSdk.ErrorKind.Reqwest, "lock"), failuresTotal: 1n }
		]) {
			const { runtime, of } = feed()

			runtime.setPairs([pairInfo()])
			runtime.subscribe(true)
			runtime.events([passEvent({ tag: "PassCompleted", inner: { report: report(fields) } })])
			await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

			expect(of("overview").at(-1)).toMatchObject({
				pairs: [{ halted: "offline", issues: { failed: Number(fields.failuresTotal) } }]
			})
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

	it("leaves offline as soon as a retry pass plans work", async () => {
		const { runtime, of } = feed()

		runtime.setPairs([pairInfo()])
		runtime.events([offline()])
		await vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)
		runtime.events([...retry(), passEvent({ tag: "Planned", inner: { actions: 3n } })])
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
