import { describe, expect, it, vi } from "vitest"
import type { DesktopSyncOverview, DesktopSyncPair } from "@filen/shared/desktop"

const sync = vi.hoisted(() => ({ onOverview: vi.fn(), overview: vi.fn() }))

vi.mock("@/lib/desktop", () => ({ desktopBridge: () => ({ sync }) }))

const { closeAddPair, loadSync, openAddPair, openReplaceRemoteRoot, useSyncStore } = await import("@/features/sync/lib/syncStore")

const PAIR: DesktopSyncPair = {
	id: "1",
	name: "Documents",
	localRoot: "/a",
	remoteRoot: "r",
	mode: "twoWay",
	paused: false,
	phase: "syncing",
	progress: { done: 1, total: 4 },
	transfers: [],
	lastSyncedAt: null,
	retrying: false,
	retryId: 0,
	retryOutcome: null,
	problemsRevision: null,
	lastError: null,
	issues: { conflicts: 0, heldDeletions: 0, unsyncable: 0, unsyncableUnlisted: 0, skippedSymlinks: 0, failed: 0 },
	degraded: { local: null, remote: null },
	review: null,
	notices: [],
	stage: null,
	halted: null,
	refused: null,
	rootProblem: null,
	holds: [],
	info: []
}

describe("sync store", () => {
	it("follows the overview once and keeps unchanged pairs' objects", async () => {
		let push: (overview: DesktopSyncOverview) => void = () => undefined

		sync.onOverview.mockImplementation((callback: (overview: DesktopSyncOverview) => void) => {
			push = callback

			return () => undefined
		})
		sync.overview.mockResolvedValue({ host: { state: "running" }, importNote: null, pairs: [] })

		loadSync()
		loadSync()
		expect(sync.onOverview).toHaveBeenCalledTimes(1)

		push({ host: { state: "running" }, importNote: null, pairs: [PAIR, { ...PAIR, id: "2", phase: "idle", progress: null }] })
		const first = useSyncStore.getState().overview

		push({
			host: { state: "running" },
			importNote: null,
			pairs: [
				{ ...PAIR, progress: { done: 2, total: 4 } },
				{ ...PAIR, id: "2", phase: "idle", progress: null }
			]
		})
		const second = useSyncStore.getState().overview

		expect(second?.pairs[0]).not.toBe(first?.pairs[0])
		expect(second?.pairs[1]).toBe(first?.pairs[1])
		expect(second?.host).toBe(first?.host)

		// The initial read does not overwrite a pushed overview.
		await Promise.resolve()
		expect(useSyncStore.getState().overview?.pairs).toHaveLength(2)
	})

	it("opening the add dialog plainly clears a replace target", () => {
		const target = { pairId: "3" }

		openReplaceRemoteRoot(target)
		expect(useSyncStore.getState()).toMatchObject({ addPairOpen: true, replaceTarget: target })

		closeAddPair()
		expect(useSyncStore.getState()).toMatchObject({ addPairOpen: false, replaceTarget: null })

		openReplaceRemoteRoot(target)
		openAddPair()
		expect(useSyncStore.getState()).toMatchObject({ addPairOpen: true, replaceTarget: null })
	})
})

describe("following a pair whose id changes", () => {
	type Pairs = readonly Pick<DesktopSyncPair, "id" | "localRoot" | "remoteRoot">[]

	// What each id leads to after these overviews came in turn.
	async function followed(...overviews: Pairs[]): Promise<Record<string, string>> {
		vi.resetModules()
		sync.onOverview.mockReset()
		sync.overview.mockReturnValue(new Promise(() => undefined))

		const store = await import("@/features/sync/lib/syncStore")

		store.loadSync()

		const push = sync.onOverview.mock.calls[0]?.[0] as (overview: DesktopSyncOverview) => void

		for (const pairs of overviews) {
			push({ host: { state: "running" }, importNote: null, pairs: pairs.map(pair => ({ ...PAIR, ...pair })) })
		}

		return Object.fromEntries(store.useSyncStore.getState().followedIds)
	}

	const at = (id: string, localRoot: string, remoteRoot = "r") => ({ id, localRoot, remoteRoot })

	it("leads every earlier id to the current one, and none back to itself", async () => {
		const held = at("1", "/a")
		const lost = at("remote:r", "/a")

		expect(await followed([held], [lost])).toEqual({ "1": "remote:r" })
		expect(await followed([held], [lost], [held])).toEqual({ "remote:r": "1" })
		expect(await followed([held], [lost], [at("4", "/a")])).toEqual({ "1": "4", "remote:r": "4" })
	})

	it("follows the pair that has a reused id now", async () => {
		const lost = at("remote:r", "/a")
		const reused = at("1", "/b", "other")

		expect(await followed([at("1", "/a")], [lost], [lost, reused], [lost, at("2", "/b", "other")])).toEqual({ "1": "2" })
	})

	it("stops following an earlier id once another pair has it", async () => {
		const lost = at("remote:r", "/a")
		const held = at("1", "/a")

		expect(await followed([at("2", "/a")], [lost], [held], [held, at("2", "/c", "other")])).toEqual({ "remote:r": "1" })
		expect(await followed([at("2", "/a")], [lost], [held], [held, at("2", "/c", "other")], [held])).toEqual({ "remote:r": "1" })
		expect(await followed([held], [lost], [lost, at("1", "/c", "other")])).toEqual({})
	})

	it("leads nowhere once the pair is gone", async () => {
		expect(await followed([at("legacy:x", "/a")], [at("3", "/a")], [])).toEqual({})
	})

	it("leads only to a pair that came as the old id went", async () => {
		expect(await followed([at("3", "/a"), at("legacy:y", "/b")], [at("3", "/a")])).toEqual({})
		expect(await followed([at("legacy:x", "/a")], [], [at("3", "/a")])).toEqual({})
		expect(await followed([at("3", "/a")], [at("4", "/a", "other")])).toEqual({})
	})

	it("tells pairs that share a cloud directory apart by their local one", async () => {
		expect(await followed([at("legacy:x", "/a"), at("legacy:y", "/b")], [at("3", "/A")])).toEqual({ "legacy:x": "3" })
		expect(await followed([at("legacy:x", "/a")], [at("legacy:y", "/b"), at("3", "/a")])).toEqual({ "legacy:x": "3" })
	})
})
