import { afterEach, describe, expect, it, vi } from "vitest"
import type { Client, CacheSearchSnapshot, CacheStatusMessage, Dir, File, UuidStr } from "@filen/sdk-rs"
import { createSearchEngine, SearchSupersededError, CEILING, type SearchPush } from "@/workers/searchEngine"
import { testUuid } from "@/tests/support/uuid"

function snapshot(overrides: Partial<CacheSearchSnapshot> = {}): CacheSearchSnapshot {
	return { results: [], total: 0n, totalIsLowerBound: false, live: true, ...overrides }
}

type SnapshotListener = (s: CacheSearchSnapshot) => void

// initialSnapshot() is consume-once on the real handle (see sdk-rs.d.ts) — the fake mirrors that so
// the undefined-fallback path is exercised the same way it would be live.
function makeFakeWindow(initial: CacheSearchSnapshot | undefined) {
	let consumed = false

	return {
		free: vi.fn(),
		initialSnapshot: vi.fn(() => {
			if (consumed) {
				return undefined
			}

			consumed = true

			return initial
		})
	}
}

function makeFakeSearch(
	getRangeImpl: (start: bigint, end: bigint, listener: SnapshotListener) => Promise<ReturnType<typeof makeFakeWindow>>
) {
	return {
		close: vi.fn(() => Promise.resolve(undefined)),
		free: vi.fn(),
		setConfig: vi.fn(() => Promise.resolve(undefined)),
		total: vi.fn(() => Promise.resolve(0n)),
		getRange: vi.fn(getRangeImpl)
	}
}

// Resolves getRange immediately with `fakeWindow`, capturing the listener into `onListener` so a
// test can drive further pushes by hand.
function fakeSearchResolving(fakeWindow: ReturnType<typeof makeFakeWindow>, onListener?: (listener: SnapshotListener) => void) {
	return makeFakeSearch((_start, _end, listener) => {
		onListener?.(listener)

		return Promise.resolve(fakeWindow)
	})
}

function makeFakeClient(
	createSearch: ReturnType<typeof vi.fn>,
	rootUuid = "root-uuid",
	configureCacheResult: () => Promise<undefined> = () => Promise.resolve(undefined)
) {
	let capturedStatusListener: ((messages: CacheStatusMessage[]) => void) | undefined

	const configureCache = vi.fn((_path: string, listener: (messages: CacheStatusMessage[]) => void) => {
		capturedStatusListener = listener

		return configureCacheResult()
	})

	const fakeClient = {
		configureCache,
		createSearch,
		root: vi.fn(() => ({ uuid: rootUuid }))
	}

	return {
		client: fakeClient as unknown as Client,
		configureCache,
		statusListener: () => capturedStatusListener
	}
}

function collectPushes(): { push: (p: SearchPush) => void; pushes: SearchPush[] } {
	const pushes: SearchPush[] = []

	return { push: p => pushes.push(p), pushes }
}

describe("createSearchEngine — open", () => {
	it("resolves the drive root when rootUuid is null and passes the trimmed name + fixed config", async () => {
		const fakeWindow = makeFakeWindow(snapshot())
		const search = fakeSearchResolving(fakeWindow)
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch, "the-root")
		const engine = createSearchEngine()
		const { push } = collectPushes()

		await engine.open(client, { rootUuid: null, name: "  doc  " }, push)

		expect(createSearch).toHaveBeenCalledWith("the-root", { name: "doc", itemType: "all", recursive: true, caseSensitive: false })
	})

	it("passes an explicit rootUuid straight through and an all-whitespace name as undefined", async () => {
		const fakeWindow = makeFakeWindow(snapshot())
		const search = fakeSearchResolving(fakeWindow)
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		await engine.open(client, { rootUuid: "explicit-root", name: "   " }, push)

		expect(createSearch).toHaveBeenCalledWith("explicit-root", {
			name: undefined,
			itemType: "all",
			recursive: true,
			caseSensitive: false
		})
	})

	it("requests the whole-set window in one getRange call at the fixed ceiling", async () => {
		const fakeWindow = makeFakeWindow(snapshot())
		const search = fakeSearchResolving(fakeWindow)
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		await engine.open(client, { rootUuid: null, name: "" }, push)

		expect(search.getRange).toHaveBeenCalledWith(0n, CEILING, expect.any(Function))
	})

	it("resolves with the consumed initialSnapshot when the window already has one", async () => {
		const hit = { parentPath: "sub", result: { type: "dir" as const, dir: { uuid: "d1" } as unknown as Dir } }
		const fakeWindow = makeFakeWindow(snapshot({ results: [hit], total: 1n }))
		const search = fakeSearchResolving(fakeWindow)
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		const result = await engine.open(client, { rootUuid: null, name: "" }, push)

		expect(result).toEqual({
			hits: [{ parentPath: "sub", item: hit.result.dir }],
			total: 1n,
			totalIsLowerBound: false,
			live: true,
			seq: 0
		})
	})

	it("maps a file hit's result arm the same way a directory hit's is mapped", async () => {
		const hit = { parentPath: "", result: { type: "file" as const, file: { uuid: "f1" } as unknown as File } }
		const fakeWindow = makeFakeWindow(snapshot({ results: [hit], total: 1n }))
		const search = fakeSearchResolving(fakeWindow)
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		const result = await engine.open(client, { rootUuid: null, name: "" }, push)

		expect(result.hits).toEqual([{ parentPath: "", item: hit.result.file }])
	})

	it("carries a lower-bound total through as one", async () => {
		const fakeWindow = makeFakeWindow(snapshot({ total: 10_001n, totalIsLowerBound: true }))
		const search = fakeSearchResolving(fakeWindow)
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		const result = await engine.open(client, { rootUuid: null, name: "" }, push)

		expect(result).toEqual({ hits: [], total: 10_001n, totalIsLowerBound: true, live: true, seq: 0 })
	})

	it("falls back to the first listener delivery when initialSnapshot is undefined", async () => {
		const fakeWindow = makeFakeWindow(undefined)
		let capturedListener: SnapshotListener | undefined
		const search = fakeSearchResolving(fakeWindow, listener => {
			capturedListener = listener
		})
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		const openPromise = engine.open(client, { rootUuid: null, name: "" }, push)

		await vi.waitFor(() => {
			expect(capturedListener).toBeDefined()
		})

		capturedListener?.(snapshot({ total: 2n }))

		await expect(openPromise).resolves.toEqual({ hits: [], total: 2n, totalIsLowerBound: false, live: true, seq: 1 })
	})

	it("does not re-push the delivery that resolved the fallback — only later deliveries reach push", async () => {
		const fakeWindow = makeFakeWindow(undefined)
		let capturedListener: SnapshotListener | undefined
		const search = fakeSearchResolving(fakeWindow, listener => {
			capturedListener = listener
		})
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push, pushes } = collectPushes()

		const openPromise = engine.open(client, { rootUuid: null, name: "" }, push)

		await vi.waitFor(() => {
			expect(capturedListener).toBeDefined()
		})

		capturedListener?.(snapshot({ total: 1n }))
		await openPromise

		expect(pushes).toHaveLength(0)

		capturedListener?.(snapshot({ total: 2n }))

		expect(pushes).toEqual([{ type: "snapshot", hits: [], total: 2n, totalIsLowerBound: false, live: true, seq: 2 }])
	})

	it("configures the cache exactly once across two sequential opens", async () => {
		const createSearch = vi
			.fn()
			.mockResolvedValueOnce(fakeSearchResolving(makeFakeWindow(snapshot())))
			.mockResolvedValueOnce(fakeSearchResolving(makeFakeWindow(snapshot())))
		const { client, configureCache } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		await engine.open(client, { rootUuid: null, name: "a" }, push)
		await engine.open(client, { rootUuid: null, name: "b" }, push)

		expect(configureCache).toHaveBeenCalledTimes(1)
	})

	it("closes and frees the previous active search+window when a later open installs", async () => {
		const windowA = makeFakeWindow(snapshot())
		const searchA = fakeSearchResolving(windowA)
		const windowB = makeFakeWindow(snapshot())
		const searchB = fakeSearchResolving(windowB)
		const createSearch = vi.fn().mockResolvedValueOnce(searchA).mockResolvedValueOnce(searchB)
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		await engine.open(client, { rootUuid: null, name: "a" }, push)
		await engine.open(client, { rootUuid: null, name: "b" }, push)

		// void safeClose is fire-and-forget on install — let its microtasks settle.
		await vi.waitFor(() => {
			expect(searchA.close).toHaveBeenCalledTimes(1)
		})

		expect(windowA.free).toHaveBeenCalledTimes(1)
		expect(searchA.free).toHaveBeenCalledTimes(1)
		expect(searchB.close).not.toHaveBeenCalled()
		expect(searchB.free).not.toHaveBeenCalled()
	})

	it("tears a superseded orphan down in the verified window-then-search order, without installing it", async () => {
		const order: string[] = []
		const deferredRange = Promise.withResolvers<ReturnType<typeof makeFakeWindow>>()
		const windowA = makeFakeWindow(snapshot())

		windowA.free.mockImplementation(() => {
			order.push("windowA.free")
		})

		const searchA = makeFakeSearch(() => deferredRange.promise)

		searchA.close.mockImplementation(() => {
			order.push("searchA.close")

			return Promise.resolve(undefined)
		})
		searchA.free.mockImplementation(() => {
			order.push("searchA.free")
		})

		const windowB = makeFakeWindow(snapshot())
		const searchB = fakeSearchResolving(windowB)
		const createSearch = vi.fn().mockResolvedValueOnce(searchA).mockResolvedValueOnce(searchB)
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push: pushA } = collectPushes()
		const { push: pushB } = collectPushes()

		const openA = engine.open(client, { rootUuid: null, name: "a" }, pushA)

		await vi.waitFor(() => {
			expect(searchA.getRange).toHaveBeenCalledTimes(1)
		})

		const openB = engine.open(client, { rootUuid: null, name: "b" }, pushB)

		await expect(openB).resolves.toEqual({ hits: [], total: 0n, totalIsLowerBound: false, live: true, seq: 0 })

		deferredRange.resolve(windowA)

		await expect(openA).rejects.toThrow(SearchSupersededError)
		expect(order).toEqual(["windowA.free", "searchA.close", "searchA.free"])
		expect(searchB.close).not.toHaveBeenCalled()
	})

	it("closes+frees an orphan created before getRange was ever reached (superseded during createSearch)", async () => {
		const deferredCreate = Promise.withResolvers<ReturnType<typeof fakeSearchResolving>>()
		const createSearch = vi.fn().mockReturnValueOnce(deferredCreate.promise)
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push: pushA } = collectPushes()

		const openA = engine.open(client, { rootUuid: null, name: "a" }, pushA)

		await vi.waitFor(() => {
			expect(createSearch).toHaveBeenCalledTimes(1)
		})

		const windowB = makeFakeWindow(snapshot())
		const searchB = fakeSearchResolving(windowB)

		createSearch.mockResolvedValueOnce(searchB)

		const { push: pushB } = collectPushes()
		const openB = engine.open(client, { rootUuid: null, name: "b" }, pushB)

		await expect(openB).resolves.toEqual({ hits: [], total: 0n, totalIsLowerBound: false, live: true, seq: 0 })

		const searchA = fakeSearchResolving(makeFakeWindow(snapshot()))

		deferredCreate.resolve(searchA)

		await expect(openA).rejects.toThrow(SearchSupersededError)
		expect(searchA.close).toHaveBeenCalledTimes(1)
		expect(searchA.free).toHaveBeenCalledTimes(1)
		expect(searchA.getRange).not.toHaveBeenCalled()
	})

	it("frees a search whose getRange genuinely rejects (not a supersede) and rethrows the same error", async () => {
		const boom = new Error("getRange boom")
		const search = makeFakeSearch(() => Promise.reject(boom))
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		await expect(engine.open(client, { rootUuid: null, name: "" }, push)).rejects.toBe(boom)
		expect(search.close).toHaveBeenCalledTimes(1)
		expect(search.free).toHaveBeenCalledTimes(1)
	})

	// Regression coverage for a real bug: a genuine configureCache rejection used to leave
	// activeRootUuid/activePush/currentToken all set (no catch existed around that await at all), so
	// the module-level statusListener kept routing later, unrelated status events to this dead open's
	// push. Reusing the SAME root for both the failed open and the injected status event is the
	// strongest version of this test — even a same-root event must not reach the dead push once the
	// routing state is properly cleared.
	it("clears routing state on a genuine configureCache rejection so a later status event never reaches the dead push", async () => {
		const boom = new Error("configureCache boom")
		const deadRoot = testUuid("dead-root-configure")
		const createSearch = vi.fn()
		const { client, statusListener } = makeFakeClient(createSearch, deadRoot, () => Promise.reject(boom))
		const engine = createSearchEngine()
		const { push, pushes } = collectPushes()

		await expect(engine.open(client, { rootUuid: deadRoot, name: "" }, push)).rejects.toBe(boom)
		expect(createSearch).not.toHaveBeenCalled()

		const listener = statusListener()

		if (listener === undefined) {
			throw new Error("test setup: configureCache never captured a status listener")
		}

		listener([{ type: "resyncProgress", progress: { type: "started", roots: [deadRoot] } }])

		expect(pushes).toEqual([])

		// "finished" carries no roots and isn't gated on activeRootUuid at all (see statusListener's own
		// branch) — activePush being cleared is the ONLY thing that stops it reaching this dead open's
		// push, so this is the branch that actually pins the activePush half of the clear.
		listener([{ type: "resyncProgress", progress: { type: "finished", converged: true } }])

		expect(pushes).toEqual([])
	})

	// Companion coverage for the EXISTING createSearch catch (unchanged by this task) — pins that it
	// already clears activeRootUuid on a genuine rejection, so a same-root status event correctly never
	// reaches the dead open's push either.
	it("clears routing state on a genuine createSearch rejection so a later status event never reaches the dead push", async () => {
		const boom = new Error("createSearch boom")
		const deadRoot = testUuid("dead-root-create")
		const createSearch = vi.fn(() => Promise.reject(boom))
		const { client, statusListener } = makeFakeClient(createSearch, deadRoot)
		const engine = createSearchEngine()
		const { push, pushes } = collectPushes()

		await expect(engine.open(client, { rootUuid: deadRoot, name: "" }, push)).rejects.toBe(boom)

		const listener = statusListener()

		if (listener === undefined) {
			throw new Error("test setup: configureCache never captured a status listener")
		}

		listener([{ type: "resyncProgress", progress: { type: "started", roots: [deadRoot] } }])

		expect(pushes).toEqual([])
	})

	it("a failed reopen also sweeps the previously-installed search so setName reports nothing to retune", async () => {
		// The wedge this pins: open A succeeds (a live search installs), a reopen genuinely fails —
		// without the rollback closing A, a later setName would succeed against the STALE search, whose
		// listener routes to a push the caller has already abandoned: live refiltering nobody sees.
		const fakeWindow = makeFakeWindow(snapshot())
		const searchA = fakeSearchResolving(fakeWindow)
		const boom = new Error("reopen boom")
		const createSearch = vi
			.fn()
			.mockImplementationOnce(() => Promise.resolve(searchA))
			.mockImplementationOnce(() => Promise.reject(boom))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		await engine.open(client, { rootUuid: null, name: "" }, push)
		await expect(engine.open(client, { rootUuid: null, name: "x" }, push)).rejects.toBe(boom)

		expect(fakeWindow.free).toHaveBeenCalledTimes(1)
		expect(searchA.close).toHaveBeenCalledTimes(1)
		expect(searchA.free).toHaveBeenCalledTimes(1)
		await expect(engine.setName("y")).resolves.toBe(false)
		expect(searchA.setConfig).not.toHaveBeenCalled()
	})

	it("pushes every snapshot delivered after the first, tagged as type snapshot", async () => {
		const fakeWindow = makeFakeWindow(snapshot({ total: 1n }))
		let capturedListener: SnapshotListener | undefined
		const search = fakeSearchResolving(fakeWindow, listener => {
			capturedListener = listener
		})
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push, pushes } = collectPushes()

		await engine.open(client, { rootUuid: null, name: "" }, push)

		capturedListener?.(snapshot({ total: 4n }))

		expect(pushes).toEqual([{ type: "snapshot", hits: [], total: 4n, totalIsLowerBound: false, live: true, seq: 1 }])
	})

	it("silences the installed window's listener as soon as a reopen starts, before that reopen installs", async () => {
		let listenerA: SnapshotListener | undefined
		const searchA = fakeSearchResolving(makeFakeWindow(snapshot()), listener => {
			listenerA = listener
		})
		const pendingSearchB = Promise.withResolvers<ReturnType<typeof fakeSearchResolving>>()
		const createSearch = vi.fn().mockResolvedValueOnce(searchA).mockReturnValueOnce(pendingSearchB.promise)
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push, pushes } = collectPushes()

		await engine.open(client, { rootUuid: null, name: "a" }, push)

		const reopen = engine.open(client, { rootUuid: null, name: "b" }, push)

		listenerA?.(snapshot({ total: 9n }))

		expect(pushes).toEqual([])

		pendingSearchB.resolve(fakeSearchResolving(makeFakeWindow(snapshot())))
		await reopen
	})

	it("rejects an open still waiting on its first delivery once a newer open supersedes it", async () => {
		const searchA = fakeSearchResolving(makeFakeWindow(undefined))
		const createSearch = vi
			.fn()
			.mockResolvedValueOnce(searchA)
			.mockResolvedValueOnce(fakeSearchResolving(makeFakeWindow(snapshot())))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		const first = engine.open(client, { rootUuid: null, name: "a" }, push)

		await vi.waitFor(() => {
			expect(searchA.getRange).toHaveBeenCalled()
		})

		const second = engine.open(client, { rootUuid: null, name: "b" }, push)

		await expect(first).rejects.toBeInstanceOf(SearchSupersededError)
		await expect(second).resolves.toEqual({ hits: [], total: 0n, totalIsLowerBound: false, live: true, seq: 0 })
	})

	it("rejects an open still waiting on its first delivery once the engine is closed", async () => {
		const searchA = fakeSearchResolving(makeFakeWindow(undefined))
		const createSearch = vi.fn(() => Promise.resolve(searchA))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		const first = engine.open(client, { rootUuid: null, name: "a" }, push)

		await vi.waitFor(() => {
			expect(searchA.getRange).toHaveBeenCalled()
		})

		await engine.close()

		await expect(first).rejects.toBeInstanceOf(SearchSupersededError)
	})
})

describe("createSearchEngine — status listener routing", () => {
	const rootA = testUuid("root-a")
	const rootB = testUuid("root-b")

	async function openAndCaptureStatus(rootUuid: UuidStr) {
		const fakeWindow = makeFakeWindow(snapshot())
		const search = fakeSearchResolving(fakeWindow)
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client, statusListener } = makeFakeClient(createSearch, rootUuid)
		const engine = createSearchEngine()
		const { push, pushes } = collectPushes()

		await engine.open(client, { rootUuid, name: "" }, push)

		const listener = statusListener()

		if (listener === undefined) {
			throw new Error("test setup: configureCache never captured a status listener")
		}

		return { engine, listener, pushes }
	}

	it("pushes resync:true on a started resync covering the active root", async () => {
		const { listener, pushes } = await openAndCaptureStatus(rootA)

		listener([{ type: "resyncProgress", progress: { type: "started", roots: [rootA] } }])

		expect(pushes).toEqual([{ type: "resync", resyncing: true }])
	})

	it("ignores a started resync for an unrelated root", async () => {
		const { listener, pushes } = await openAndCaptureStatus(rootA)

		listener([{ type: "resyncProgress", progress: { type: "started", roots: [rootB] } }])

		expect(pushes).toEqual([])
	})

	it("ignores a finished resync it never saw start for the active root (warm cache)", async () => {
		const { listener, pushes } = await openAndCaptureStatus(rootA)

		listener([{ type: "resyncProgress", progress: { type: "finished", converged: true } }])

		expect(pushes).toEqual([])
	})

	it("pushes a heartbeat on a listing tick regardless of which root it names", async () => {
		const { listener, pushes } = await openAndCaptureStatus(rootA)

		listener([
			{
				type: "resyncProgress",
				progress: { type: "listing", root: rootB, root_index: 0n, root_count: 1n, bytes_downloaded: 0n, total_bytes: undefined }
			}
		])

		expect(pushes).toEqual([{ type: "heartbeat" }])
	})

	it("pushes a heartbeat on an applying tick", async () => {
		const { listener, pushes } = await openAndCaptureStatus(rootA)

		listener([{ type: "resyncProgress", progress: { type: "applying" } }])

		expect(pushes).toEqual([{ type: "heartbeat" }])
	})

	it("pushes rootDeleted when syncRootsDeleted names the active root", async () => {
		const { listener, pushes } = await openAndCaptureStatus(rootA)

		listener([{ type: "syncRootsDeleted", roots: [rootA] }])

		expect(pushes).toEqual([{ type: "rootDeleted" }])
	})

	it("ignores syncRootsDeleted for an unrelated root", async () => {
		const { listener, pushes } = await openAndCaptureStatus(rootA)

		listener([{ type: "syncRootsDeleted", roots: [rootB] }])

		expect(pushes).toEqual([])
	})

	it("never pushes for a bare errors message", async () => {
		const { listener, pushes } = await openAndCaptureStatus(rootA)

		listener([{ type: "errors", errors: ["boom"] }])

		expect(pushes).toEqual([])
	})

	it("stops routing to a closed session's push", async () => {
		const { engine, listener, pushes } = await openAndCaptureStatus(rootA)

		await engine.close()

		listener([{ type: "resyncProgress", progress: { type: "started", roots: [rootA] } }])

		expect(pushes).toEqual([])
	})
})

describe("createSearchEngine — setName", () => {
	it("returns false with no live search to refilter", async () => {
		const engine = createSearchEngine()

		await expect(engine.setName("doc")).resolves.toBe(false)
	})

	it("calls setConfig on the live handle with the same fixed shape open uses, and returns true", async () => {
		const search = fakeSearchResolving(makeFakeWindow(snapshot()))
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		await engine.open(client, { rootUuid: null, name: "" }, push)

		await expect(engine.setName("  report  ")).resolves.toBe(true)
		expect(search.setConfig).toHaveBeenCalledWith({ name: "report", itemType: "all", recursive: true, caseSensitive: false })
	})

	it("returns false and swallows a setConfig rejection", async () => {
		const search = fakeSearchResolving(makeFakeWindow(snapshot()))

		search.setConfig.mockRejectedValueOnce(new Error("setConfig boom"))

		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		await engine.open(client, { rootUuid: null, name: "" }, push)

		await expect(engine.setName("x")).resolves.toBe(false)
	})

	it("returns false once the installed search has ended, and the reopen creates a new one", async () => {
		let listenerA: SnapshotListener | undefined
		const searchA = fakeSearchResolving(makeFakeWindow(snapshot()), listener => {
			listenerA = listener
		})
		const searchB = fakeSearchResolving(makeFakeWindow(snapshot()))
		const createSearch = vi.fn().mockResolvedValueOnce(searchA).mockResolvedValueOnce(searchB)
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push, pushes } = collectPushes()

		await engine.open(client, { rootUuid: null, name: "a" }, push)

		// The registration ended: the engine still accepts a refilter, but it never turns live again.
		listenerA?.(snapshot({ live: false }))
		expect(pushes).toMatchObject([{ type: "snapshot", live: false }])

		await expect(engine.setName("ab")).resolves.toBe(false)
		expect(searchA.setConfig).not.toHaveBeenCalled()

		await expect(engine.open(client, { rootUuid: null, name: "ab" }, push)).resolves.toMatchObject({ live: true })
		expect(createSearch).toHaveBeenCalledTimes(2)
		expect(searchA.close).toHaveBeenCalledTimes(1)
		await expect(engine.setName("abc")).resolves.toBe(true)
		expect(searchB.setConfig).toHaveBeenCalledTimes(1)
	})

	it("returns false for a search that had already ended when its window opened", async () => {
		const search = fakeSearchResolving(makeFakeWindow(snapshot({ live: false })))
		const { client } = makeFakeClient(vi.fn(() => Promise.resolve(search)))
		const engine = createSearchEngine()
		const { push } = collectPushes()

		await expect(engine.open(client, { rootUuid: null, name: "a" }, push)).resolves.toMatchObject({ live: false })
		await expect(engine.setName("ab")).resolves.toBe(false)
	})
})

describe("createSearchEngine — close", () => {
	it("resolves cleanly with nothing ever opened", async () => {
		const engine = createSearchEngine()

		await expect(engine.close()).resolves.toBeUndefined()
	})

	it("frees the window, then closes, then frees the search, in that order", async () => {
		const order: string[] = []
		const fakeWindow = makeFakeWindow(snapshot())

		fakeWindow.free.mockImplementation(() => {
			order.push("window.free")
		})

		const search = fakeSearchResolving(fakeWindow)

		search.close.mockImplementation(() => {
			order.push("search.close")

			return Promise.resolve(undefined)
		})
		search.free.mockImplementation(() => {
			order.push("search.free")
		})

		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		await engine.open(client, { rootUuid: null, name: "" }, push)
		await engine.close()

		expect(order).toEqual(["window.free", "search.close", "search.free"])
	})

	it("is a no-op the second time (nothing left to close)", async () => {
		const search = fakeSearchResolving(makeFakeWindow(snapshot()))
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		await engine.open(client, { rootUuid: null, name: "" }, push)
		await engine.close()

		search.close.mockClear()
		search.free.mockClear()

		await engine.close()

		expect(search.close).not.toHaveBeenCalled()
		expect(search.free).not.toHaveBeenCalled()
	})
})

describe("createSearchEngine — shutdown", () => {
	const TIMING = { settleMs: 0, stallMs: 10, capMs: 10, keepMs: 10 }

	it("closes the open search and runs nothing on the client again, though a new sign-in's client searches", async () => {
		const search = fakeSearchResolving(makeFakeWindow(snapshot()))
		const createSearch = vi.fn(() => Promise.resolve(search))
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()
		const { push } = collectPushes()

		await engine.open(client, { rootUuid: null, name: "" }, push)
		await engine.shutdown(client)

		expect(search.close).toHaveBeenCalledTimes(1)
		await expect(engine.open(client, { rootUuid: null, name: "a" }, push)).rejects.toBeInstanceOf(SearchSupersededError)
		await expect(engine.query(client, { rootUuid: null, names: ["a"] }, TIMING)).resolves.toMatchObject({ settled: false })
		expect(createSearch).toHaveBeenCalledTimes(1)

		const next = makeFakeClient(vi.fn(() => Promise.resolve(fakeSearchResolving(makeFakeWindow(snapshot())))))

		await expect(engine.open(next.client, { rootUuid: null, name: "" }, push)).resolves.toMatchObject({ live: true })
	})

	it("refuses a client that never searched", async () => {
		const createSearch = vi.fn()
		const { client } = makeFakeClient(createSearch)
		const engine = createSearchEngine()

		await engine.shutdown(client)

		await expect(engine.open(client, { rootUuid: null, name: "" }, collectPushes().push)).rejects.toBeInstanceOf(SearchSupersededError)
		expect(createSearch).not.toHaveBeenCalled()
	})
})

// The SDK commits a resync's last batch before `finished`, then re-reads the window only after its own
// debounce + the query, and fires the window only on a change. `engineTotal` is what a refilter re-read
// reports; `push` delivers the late post-finished snapshot.
describe("createSearchEngine — resync finalize (post-finished ordering)", () => {
	const root = testUuid("root-cold")

	afterEach(() => {
		vi.useRealTimers()
	})

	async function openCold(engineTotal: bigint) {
		let windowListener: SnapshotListener | undefined
		const search = fakeSearchResolving(makeFakeWindow(snapshot()), l => {
			windowListener = l
		})

		search.total.mockImplementation(() => Promise.resolve(engineTotal))

		const { client, statusListener } = makeFakeClient(
			vi.fn(() => Promise.resolve(search)),
			root
		)
		const engine = createSearchEngine()
		const { push, pushes } = collectPushes()

		await engine.open(client, { rootUuid: root, name: "avif" }, push)

		const status = (progress: Extract<CacheStatusMessage, { type: "resyncProgress" }>["progress"]) => {
			statusListener()?.([{ type: "resyncProgress", progress }])
		}

		return {
			engine,
			search,
			pushes,
			resyncPushes: () => pushes.filter(p => p.type === "resync"),
			started: () => {
				status({ type: "started", roots: [root] })
			},
			finished: () => {
				status({ type: "finished", converged: true })
			},
			deliver: (total: bigint) => windowListener?.(snapshot({ total }))
		}
	}

	it.each([300, 900])("holds resyncing after finished until the results snapshot lands %ims later", async delay => {
		vi.useFakeTimers()

		const s = await openCold(4n)

		s.started()
		s.finished()
		await vi.advanceTimersByTimeAsync(delay)

		expect(s.resyncPushes()).toEqual([{ type: "resync", resyncing: true }])

		s.deliver(4n)

		expect(s.resyncPushes()).toEqual([
			{ type: "resync", resyncing: true },
			{ type: "resync", resyncing: false }
		])
		expect(s.pushes.findIndex(p => p.type === "snapshot")).toBeLessThan(s.pushes.findLastIndex(p => p.type === "resync"))
	})

	it("settles a genuine empty once a same-config refilter re-read agrees on 0", async () => {
		const s = await openCold(0n)

		s.started()
		s.finished()
		await vi.waitFor(() => {
			expect(s.resyncPushes()).toEqual([
				{ type: "resync", resyncing: true },
				{ type: "resync", resyncing: false }
			])
		})

		expect(s.search.setConfig).toHaveBeenCalledWith({ name: "avif", itemType: "all", recursive: true, caseSensitive: false })
	})

	it("re-reads with the latest name setName gave the engine", async () => {
		const s = await openCold(0n)

		await s.engine.setName("IMG_1900")
		s.search.setConfig.mockClear()
		s.started()
		s.finished()
		await vi.waitFor(() => {
			expect(s.search.setConfig).toHaveBeenCalledWith({ name: "IMG_1900", itemType: "all", recursive: true, caseSensitive: false })
		})
	})

	it("close drops an in-flight finalize", async () => {
		const s = await openCold(4n)

		s.started()
		s.finished()
		await s.engine.close()
		s.deliver(4n)

		expect(s.resyncPushes()).toEqual([{ type: "resync", resyncing: true }])
	})
})
