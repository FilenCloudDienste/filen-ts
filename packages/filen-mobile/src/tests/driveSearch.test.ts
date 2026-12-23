import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const mocks = vi.hoisted(() => {
	const configureCache = vi.fn()
	const createSearch = vi.fn()
	const getSdkClients = vi.fn(async () => ({
		authedSdkClient: { configureCache, createSearch, root: () => ({ uuid: "root-uuid" }) }
	}))
	const createFn = vi.fn()

	return {
		configureCache,
		createSearch,
		getSdkClients,
		createFn,
		deleteDirFn: vi.fn(),
		dirHolder: { exists: false },
		listHolder: { items: [] as { name: string; delete: () => void }[] },
		errorHolder: { inner: null as { kind: () => string } | null }
	}
})

vi.mock("@filen/sdk-rs", () => ({
	CacheStatusMessage_Tags: { Errors: "Errors", SyncRootsDeleted: "SyncRootsDeleted", ResyncProgress: "ResyncProgress" },
	ResyncProgressMessage_Tags: { Started: "Started", Listing: "Listing", Applying: "Applying", Finished: "Finished" },
	CacheSearchItemType: { All: 0, File: 1, Dir: 2 },
	ErrorKind: { InvalidState: "InvalidState" },
	FilenSdkError: {
		hasInner: () => mocks.errorHolder.inner !== null,
		getInner: () => mocks.errorHolder.inner
	}
}))
vi.mock("@/lib/auth", () => ({ default: { getSdkClients: mocks.getSdkClients } }))
vi.mock("@/lib/paths", () => ({ normalizeFilePathForSdk: (p: string) => p }))
vi.mock("@/lib/storageRoots", () => ({
	SDK_CACHE_DIRECTORY: {
		get exists() {
			return mocks.dirHolder.exists
		},
		create: mocks.createFn,
		delete: mocks.deleteDirFn
	},
	SDK_CACHE_PARENT_DIRECTORY: { uri: "file:///sdkCache", exists: true, list: () => mocks.listHolder.items },
	SDK_CACHE_DB_FILE: { uri: "file:///sdkCache/v1/cache.db" },
	SDK_CACHE_VERSION: 1
}))

import { DriveSearch } from "@/features/drive/driveSearch"
import { useDriveSearchStore } from "@/features/drive/store/useDriveSearch.store"

function makeFakeSearch() {
	const uniffiDestroy = vi.fn()
	const snapshot = { results: [], total: 0n, totalIsLowerBound: false, live: true }
	const close = vi.fn(async () => {})
	const setConfig = vi.fn(async () => {})
	const getRange = vi.fn(async (_start: bigint, _end: bigint, _listener: unknown) => ({ snapshot, handle: { uniffiDestroy } }))

	return {
		search: { close, setConfig, getRange, isLive: vi.fn(async () => true), rootUuid: () => "x", total: vi.fn(async () => 0n) },
		close,
		setConfig,
		getRange,
		uniffiDestroy,
		snapshot
	}
}

const signal = () => new AbortController().signal

beforeEach(() => {
	mocks.configureCache.mockReset()
	mocks.createSearch.mockReset()
	mocks.getSdkClients.mockClear()
	mocks.createFn.mockReset()
	mocks.deleteDirFn.mockReset()
	mocks.dirHolder.exists = false
	mocks.listHolder.items = []
	mocks.errorHolder.inner = null
	useDriveSearchStore.setState({ resyncing: false, rootDeleted: false, cacheUnavailable: false, resyncProgress: 0 })
})

describe("driveSearch.init", () => {
	it("configures the cache once across repeated init", async () => {
		const ds = new DriveSearch()

		await ds.init()
		await ds.init()

		expect(mocks.configureCache).toHaveBeenCalledTimes(1)
		expect(mocks.configureCache).toHaveBeenCalledWith("file:///sdkCache/v1/cache.db", expect.anything())
	})

	it("creates the cache directory when missing", async () => {
		await new DriveSearch().init()

		expect(mocks.createFn).toHaveBeenCalledWith({ idempotent: true, intermediates: true })
	})

	it("swallows InvalidState (a worker is already live)", async () => {
		mocks.configureCache.mockRejectedValueOnce(new Error("boom"))
		mocks.errorHolder.inner = { kind: () => "InvalidState" }

		await expect(new DriveSearch().init()).resolves.toBeUndefined()
		expect(useDriveSearchStore.getState().cacheUnavailable).toBe(false)
	})

	it("marks the cache unavailable on a non-InvalidState failure", async () => {
		mocks.configureCache.mockRejectedValueOnce(new Error("io"))
		mocks.errorHolder.inner = { kind: () => "Io" }

		await new DriveSearch().init()

		expect(useDriveSearchStore.getState().cacheUnavailable).toBe(true)
	})

	it("sweeps stale cache versions, keeping the current one", async () => {
		const staleDelete = vi.fn()
		const currentDelete = vi.fn()
		mocks.listHolder.items = [
			{ name: "v0", delete: staleDelete },
			{ name: "v1", delete: currentDelete }
		]

		await new DriveSearch().init()

		expect(staleDelete).toHaveBeenCalledTimes(1)
		expect(currentDelete).not.toHaveBeenCalled()
	})
})

describe("driveSearch lifecycle", () => {
	it("opens a search and delivers the initial snapshot via one getRange(0, CEILING)", async () => {
		const fake = makeFakeSearch()
		mocks.createSearch.mockResolvedValueOnce(fake.search)
		const onSnapshot = vi.fn()

		await new DriveSearch().open({ rootUuid: "dir-uuid", name: "report", onSnapshot, signal: signal() })

		expect(mocks.createSearch).toHaveBeenCalledWith(
			"dir-uuid",
			{ name: "report", itemType: 0, recursive: true, caseSensitive: false },
			{ signal: expect.anything() }
		)
		expect(fake.getRange).toHaveBeenCalledWith(0n, 1000n, expect.anything(), { signal: expect.anything() })
		expect(onSnapshot).toHaveBeenCalledWith(fake.snapshot)
	})

	it("resolves the account root when rootUuid is null", async () => {
		const fake = makeFakeSearch()
		mocks.createSearch.mockResolvedValueOnce(fake.search)

		await new DriveSearch().open({ rootUuid: null, name: "x", onSnapshot: vi.fn(), signal: signal() })

		expect(mocks.createSearch).toHaveBeenCalledWith("root-uuid", expect.anything(), expect.anything())
	})

	it("forwards Listing/Applying resync progress as a liveness heartbeat while a search is active", async () => {
		const fake = makeFakeSearch()
		mocks.createSearch.mockResolvedValueOnce(fake.search)
		const ds = new DriveSearch()

		// open() triggers init() -> configureCache(dbPath, statusListener); grab the listener.
		await ds.open({ rootUuid: "dir", name: "x", onSnapshot: vi.fn(), signal: signal() })

		const status = mocks.configureCache.mock.calls[0]?.[1] as { onMessages: (m: unknown[]) => void }
		const before = useDriveSearchStore.getState().resyncProgress

		status.onMessages([{ tag: "ResyncProgress", inner: { progress: { tag: "Listing" } } }])
		status.onMessages([{ tag: "ResyncProgress", inner: { progress: { tag: "Applying" } } }])

		// Both ticks bump the heartbeat the hook's watchdog + stall timers re-arm on.
		expect(useDriveSearchStore.getState().resyncProgress).toBe(before + 2)
	})

	it("re-filters via setConfig", async () => {
		const fake = makeFakeSearch()
		mocks.createSearch.mockResolvedValueOnce(fake.search)
		const ds = new DriveSearch()

		await ds.open({ rootUuid: "dir", name: "a", onSnapshot: vi.fn(), signal: signal() })
		await ds.setName("ab")

		expect(fake.setConfig).toHaveBeenCalledWith({ name: "ab", itemType: 0, recursive: true, caseSensitive: false })
	})

	it("closeActive closes the search and destroys the window handle", async () => {
		const fake = makeFakeSearch()
		mocks.createSearch.mockResolvedValueOnce(fake.search)
		const ds = new DriveSearch()

		await ds.open({ rootUuid: "dir", name: "a", onSnapshot: vi.fn(), signal: signal() })
		await ds.closeActive()

		expect(fake.close).toHaveBeenCalledTimes(1)
		expect(fake.uniffiDestroy).toHaveBeenCalledTimes(1)
	})

	it("teardownOnLogout closes the active search, destroys the handle, and deletes the cache dir", async () => {
		const fake = makeFakeSearch()
		mocks.createSearch.mockResolvedValueOnce(fake.search)
		mocks.dirHolder.exists = true
		const ds = new DriveSearch()

		await ds.open({ rootUuid: "dir", name: "a", onSnapshot: vi.fn(), signal: signal() })
		await ds.teardownOnLogout()

		// MUST close the live search (releasing the worker's socket listener) BEFORE the authed
		// client is destroyed by the logout flow, then wipe the decrypted-at-rest cache DB.
		expect(fake.close).toHaveBeenCalledTimes(1)
		expect(fake.uniffiDestroy).toHaveBeenCalledTimes(1)
		expect(mocks.deleteDirFn).toHaveBeenCalledTimes(1)
	})

	it("closes the orphan when superseded during createSearch (no install, no snapshot)", async () => {
		let resolveCreate: ((s: unknown) => void) | undefined
		mocks.createSearch.mockReturnValueOnce(
			new Promise(resolve => {
				resolveCreate = resolve
			})
		)
		const fake = makeFakeSearch()
		const onSnapshot = vi.fn()
		const ds = new DriveSearch()

		const openPromise = ds.open({ rootUuid: "dir", name: "x", onSnapshot, signal: signal() })

		// Let doOpen advance past getSdkClients into the (still-pending) createSearch await.
		await new Promise(resolve => setTimeout(resolve, 0))

		await ds.closeActive()

		resolveCreate?.(fake.search)
		await openPromise

		expect(mocks.createSearch).toHaveBeenCalledTimes(1)
		expect(fake.getRange).not.toHaveBeenCalled()
		expect(onSnapshot).not.toHaveBeenCalled()
		expect(fake.close).toHaveBeenCalledTimes(1)
	})

	it.each([true, false])("closes the search when its first window fails to load (aborted: %s)", async aborted => {
		const fake = makeFakeSearch()
		const controller = new AbortController()
		const ds = new DriveSearch()

		mocks.createSearch.mockResolvedValueOnce(fake.search)
		fake.getRange.mockImplementation(
			() =>
				new Promise((_, reject) => {
					if (aborted) {
						controller.signal.addEventListener("abort", () => reject(new Error("AbortError")))
					} else {
						reject(new Error("window query failed"))
					}
				})
		)
		// The engine finishes a running scan before it closes: the open must not wait for that.
		fake.close.mockReturnValue(new Promise(() => {}))

		const open = ds.open({ rootUuid: "dir", name: "x", onSnapshot: vi.fn(), signal: controller.signal })

		void open.catch(() => {})
		await vi.waitFor(() => {
			expect(fake.getRange).toHaveBeenCalledTimes(1)
		})
		controller.abort()

		await expect(open).rejects.toThrow()
		expect(fake.close).toHaveBeenCalledTimes(1)
	})

	it("starts over instead of joining an open of the same root that was aborted", async () => {
		const fake = makeFakeSearch()
		const ds = new DriveSearch()
		const controller = new AbortController()
		const onSnapshot = vi.fn()
		let configure = () => {}

		mocks.configureCache.mockReturnValueOnce(
			new Promise<void>(resolve => {
				configure = resolve
			})
		)
		mocks.createSearch.mockImplementation(async (_root: string, _config: unknown, options: { signal: AbortSignal }) => {
			options.signal.throwIfAborted()

			return fake.search
		})

		const aborted = ds.open({ rootUuid: "dir", name: "a", onSnapshot: vi.fn(), signal: controller.signal })

		controller.abort()

		const reopened = ds.open({ rootUuid: "dir", name: "a", onSnapshot, signal: signal() })

		configure()

		await Promise.allSettled([aborted, reopened])
		await expect(reopened).resolves.toBeUndefined()
		expect(onSnapshot).toHaveBeenCalledTimes(1)
	})
})

describe("driveSearch.setName while an open is under way", () => {
	const nameOf = (config: unknown) => (config as { name?: string }).name

	// Each window holds one hit named after the filter the engine had when it was read.
	function namedSearch() {
		const fake = makeFakeSearch()
		const destroys: ReturnType<typeof vi.fn>[] = []
		const listeners: { onSnapshot: (snapshot: unknown) => void }[] = []
		const holder = { filter: undefined as string | undefined, gate: Promise.resolve() }
		const read = () => ({ results: [holder.filter], total: 1n, totalIsLowerBound: false, live: true })

		mocks.createSearch.mockImplementation(async (_root: string, config: unknown) => {
			holder.filter = nameOf(config)
			await holder.gate

			return fake.search
		})
		fake.setConfig.mockImplementation((async (config: unknown) => {
			holder.filter = nameOf(config)
		}) as never)
		fake.getRange.mockImplementation((async (_s: bigint, _e: bigint, listener: unknown) => {
			const snapshot = read()
			const uniffiDestroy = vi.fn()

			listeners.push(listener as (typeof listeners)[number])
			destroys.push(uniffiDestroy)
			await holder.gate

			return { snapshot, handle: { uniffiDestroy } }
		}) as never)

		return {
			fake,
			destroys,
			listeners,
			read,
			block: () => {
				let release = () => {}

				holder.gate = new Promise(resolve => {
					release = () => resolve()
				})

				return release
			}
		}
	}

	const delivered = (onSnapshot: ReturnType<typeof vi.fn>) =>
		onSnapshot.mock.calls.map(call => (call[0] as { results: unknown[] }).results[0])

	it("applies the latest name before the first window instead of asking for a reopen", async () => {
		const s = namedSearch()
		const release = s.block()
		const onSnapshot = vi.fn()
		const ds = new DriveSearch()
		const open = ds.open({ rootUuid: "dir", name: "r", onSnapshot, signal: signal() })

		await vi.waitFor(() => {
			expect(mocks.createSearch).toHaveBeenCalledTimes(1)
		})

		const names = [ds.setName("re"), ds.setName("rep")]

		release()
		await open

		expect(await Promise.all(names)).toEqual([true, true])
		expect(mocks.createSearch).toHaveBeenCalledTimes(1)
		expect(s.fake.setConfig.mock.calls.map(call => nameOf((call as unknown[])[0]))).toEqual(["rep"])
		expect(s.fake.getRange).toHaveBeenCalledTimes(1)
		expect(delivered(onSnapshot)).toEqual(["rep"])
	})

	it("delivers a window of the new name when it changes while the first window loads", async () => {
		const s = namedSearch()
		const onSnapshot = vi.fn()
		const ds = new DriveSearch()
		let release = () => {}

		mocks.createSearch.mockImplementationOnce(async () => {
			release = s.block()

			return s.fake.search
		})

		const open = ds.open({ rootUuid: "dir", name: "r", onSnapshot, signal: signal() })

		await vi.waitFor(() => {
			expect(s.fake.getRange).toHaveBeenCalledTimes(1)
		})

		const name = ds.setName("rep")

		// A live update of the old name's window must not reach the caller either.
		s.listeners[0]?.onSnapshot({ results: ["r"], total: 1n, totalIsLowerBound: false, live: true })
		release()
		await open

		expect(await name).toBe(true)
		expect(delivered(onSnapshot)).toEqual(["rep"])
		expect(s.destroys[0]).toHaveBeenCalledTimes(1)
		expect(s.destroys[1]).not.toHaveBeenCalled()
		expect(s.fake.close).not.toHaveBeenCalled()

		s.listeners[1]?.onSnapshot({ results: ["later"], total: 1n, totalIsLowerBound: false, live: true })
		expect(delivered(onSnapshot)).toEqual(["rep", "later"])
	})

	it("delivers the newest snapshot of the first window when an update lands before it is installed", async () => {
		const s = namedSearch()
		const release = s.block()
		const onSnapshot = vi.fn()
		const ds = new DriveSearch()

		mocks.createSearch.mockResolvedValueOnce(s.fake.search)

		const open = ds.open({ rootUuid: "dir", name: "r", onSnapshot, signal: signal() })

		await vi.waitFor(() => {
			expect(s.fake.getRange).toHaveBeenCalledTimes(1)
		})
		s.listeners[0]?.onSnapshot({ results: ["newer"], total: 1n, totalIsLowerBound: false, live: true })
		release()
		await open

		expect(delivered(onSnapshot).at(-1)).toBe("newer")
	})

	it("does not refilter with the name the search already has", async () => {
		const s = namedSearch()
		const ds = new DriveSearch()

		await ds.open({ rootUuid: "dir", name: "r", onSnapshot: vi.fn(), signal: signal() })

		expect(await ds.setName("r ")).toBe(true)
		expect(s.fake.setConfig).not.toHaveBeenCalled()
	})

	it("reads a window the caller did not show again, and drops it when the search closes meanwhile", async () => {
		const s = namedSearch()
		const onSnapshot = vi.fn(() => false)
		const ds = new DriveSearch()

		await ds.open({ rootUuid: "dir", name: "r", onSnapshot, signal: signal() })
		expect(await ds.setName("re")).toBe(true)

		expect(delivered(onSnapshot)).toEqual(["r", "re"])
		expect(s.destroys[0]).toHaveBeenCalledTimes(1)
		expect(s.destroys[1]).not.toHaveBeenCalled()

		const release = s.block()
		const refilter = ds.setName("rep")

		await vi.waitFor(() => {
			expect(s.fake.getRange).toHaveBeenCalledTimes(3)
		})
		await ds.closeActive()
		release()
		await refilter

		expect(delivered(onSnapshot)).toEqual(["r", "re"])
		expect(s.destroys[1]).toHaveBeenCalledTimes(1)
		expect(s.destroys[2]).toHaveBeenCalledTimes(1)
	})

	it("reports false when the open under way fails or is closed", async () => {
		const ds = new DriveSearch()

		mocks.createSearch.mockRejectedValueOnce(new Error("no root"))

		const failing = ds.open({ rootUuid: "dir", name: "r", onSnapshot: vi.fn(), signal: signal() })
		const failed = ds.setName("re")

		await expect(failing).rejects.toThrow()
		expect(await failed).toBe(false)

		const s = namedSearch()
		const release = s.block()
		const open = ds.open({ rootUuid: "dir", name: "r", onSnapshot: vi.fn(), signal: signal() })
		const closed = ds.setName("re")

		await ds.closeActive()
		release()
		await open

		expect(await closed).toBe(false)
	})
})

// The SDK commits a resync's last batch before `Finished`, then re-reads the window only after its
// own debounce + the query, and fires the window only on a change. `engineTotal` is what a refilter
// re-read reports; `pushAfter` delivers the late post-Finished snapshot.
describe("driveSearch resync finalize (post-Finished ordering)", () => {
	type Listener = { onSnapshot: (s: { results: unknown[]; total: bigint; live: boolean }) => void }

	async function openCold(engineTotal: bigint) {
		const fake = makeFakeSearch()
		let listener: Listener | null = null

		fake.getRange.mockImplementation(async (_s: bigint, _e: bigint, l: unknown) => {
			listener = l as Listener

			return { snapshot: fake.snapshot, handle: { uniffiDestroy: fake.uniffiDestroy } }
		})
		fake.search.total.mockImplementation(async () => engineTotal)
		mocks.createSearch.mockResolvedValueOnce(fake.search)

		const ds = new DriveSearch()

		await ds.open({ rootUuid: "dir", name: "avif", onSnapshot: vi.fn(), signal: signal() })

		const status = mocks.configureCache.mock.calls[0]?.[1] as { onMessages: (m: unknown[]) => void }
		const progress = (inner: unknown) => {
			status.onMessages([{ tag: "ResyncProgress", inner: { progress: inner } }])
		}

		return {
			ds,
			fake,
			started: () => progress({ tag: "Started", inner: { roots: ["dir"] } }),
			finished: () => progress({ tag: "Finished", inner: { converged: true } }),
			progress,
			push: (total: bigint) => {
				listener?.onSnapshot({ results: [], total, live: true })
			}
		}
	}

	const resyncing = () => useDriveSearchStore.getState().resyncing

	afterEach(() => {
		vi.useRealTimers()
	})

	it("warm cache: an unrelated Finished neither refilters nor flips resyncing", async () => {
		const s = await openCold(0n)

		s.finished()
		await Promise.resolve()

		expect(resyncing()).toBe(false)
		expect(s.fake.setConfig).not.toHaveBeenCalled()
	})

	it.each([300, 900])("keeps resyncing after Finished until the results snapshot lands %ims later", async delay => {
		vi.useFakeTimers()

		const s = await openCold(4n)

		s.started()
		expect(resyncing()).toBe(true)

		s.finished()
		await vi.advanceTimersByTimeAsync(delay - 1)

		// Engine total (4) disagrees with the delivered window (0): not final yet.
		expect(resyncing()).toBe(true)

		await vi.advanceTimersByTimeAsync(1)
		s.push(4n)

		expect(resyncing()).toBe(false)
	})

	it("genuine empty: a same-config refilter re-read agreeing on 0 settles at once", async () => {
		const s = await openCold(0n)

		s.started()
		s.finished()
		await vi.waitFor(() => {
			expect(resyncing()).toBe(false)
		})

		expect(s.fake.setConfig).toHaveBeenCalledWith({ name: "avif", itemType: 0, recursive: true, caseSensitive: false })
	})

	it("refilters with the latest name the engine was given", async () => {
		const s = await openCold(0n)

		await s.ds.setName("IMG_1900")
		s.fake.setConfig.mockClear()
		s.started()
		s.finished()
		await vi.waitFor(() => {
			expect(resyncing()).toBe(false)
		})

		expect(s.fake.setConfig).toHaveBeenCalledWith({ name: "IMG_1900", itemType: 0, recursive: true, caseSensitive: false })
	})

	it("settles an unconverged (offline) resync through the engine-local re-read", async () => {
		const s = await openCold(0n)

		s.started()
		s.progress({ tag: "Finished", inner: { converged: false } })
		await vi.waitFor(() => {
			expect(resyncing()).toBe(false)
		})
	})

	it("closeActive drops an in-flight finalize", async () => {
		const s = await openCold(4n)

		s.started()
		s.finished()
		await s.ds.closeActive()
		s.push(4n)

		expect(resyncing()).toBe(false)
	})
})
