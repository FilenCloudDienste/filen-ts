// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import type { CacheSearchSnapshot, Client } from "@filen/sdk-rs"

// Deferred-promise engine fakes: searchOpen resolves only when the test releases it, which is the
// whole point — the regression under pin lives in what happens to keystrokes typed while the FIRST
// open's round-trip is still in flight.
const { searchOpen, searchSetName, searchClose } = vi.hoisted(() => ({
	searchOpen: vi.fn<(params: { rootUuid: string | null; name: string }, onPush: unknown) => Promise<unknown>>(),
	searchSetName: vi.fn<(name: string) => Promise<boolean>>(),
	searchClose: vi.fn<() => Promise<void>>(() => Promise.resolve())
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { searchOpen, searchSetName, searchClose } }))

import { useDriveSearch } from "@/features/drive/hooks/useDriveSearch"
import { createSearchEngine, type SearchPush } from "@/workers/searchEngine"

const EMPTY_SNAPSHOT = { hits: [], total: 0n, live: true, seq: 0 }

beforeEach(() => {
	vi.useFakeTimers()
	searchOpen.mockReset()
	searchSetName.mockReset()
	searchClose.mockReset()
	searchClose.mockImplementation(() => Promise.resolve())
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

describe("useDriveSearch — one serialized engine open per engagement", () => {
	it("keystrokes typed while the first open is in flight park and retune, never a second open", async () => {
		const firstOpen = Promise.withResolvers<typeof EMPTY_SNAPSHOT>()

		searchOpen.mockImplementation(() => firstOpen.promise)
		searchSetName.mockImplementation(() => Promise.resolve(true))

		const { result } = renderHook(() => useDriveSearch(null, true))

		// A human types a query one keystroke at a time; the engine's first open (which may be running
		// a whole convergence resync) is still in flight for all of them. Before the serialization fix,
		// every one of these fired a fresh searchOpen — each superseding the previous one inside the
		// worker and killing the resync its just-created search handle had started.
		act(() => {
			result.current.setInput(".")
		})
		act(() => {
			result.current.setInput(".f")
		})
		act(() => {
			result.current.setInput(".fi")
		})
		act(() => {
			result.current.setInput(".filen")
		})

		expect(searchOpen).toHaveBeenCalledTimes(1)
		expect(searchOpen.mock.calls[0]?.[0]).toMatchObject({ name: "." })

		// The open settles; the parked (latest) query drains as a debounced retune of the installed
		// handle — the cheap refilter path, never a reopen.
		await act(async () => {
			firstOpen.resolve(EMPTY_SNAPSHOT)
			await firstOpen.promise
		})

		expect(searchOpen).toHaveBeenCalledTimes(1)

		await act(async () => {
			await vi.runAllTimersAsync()
		})

		expect(searchSetName).toHaveBeenCalledWith(".filen")
		expect(searchOpen).toHaveBeenCalledTimes(1)
	})

	it("a query blanked mid-open drops the parked keystrokes instead of resurrecting them", async () => {
		const firstOpen = Promise.withResolvers<typeof EMPTY_SNAPSHOT>()

		searchOpen.mockImplementation(() => firstOpen.promise)
		searchSetName.mockImplementation(() => Promise.resolve(true))

		const { result } = renderHook(() => useDriveSearch(null, true))

		act(() => {
			result.current.setInput("report")
		})
		act(() => {
			result.current.setInput("")
		})

		await act(async () => {
			firstOpen.resolve(EMPTY_SNAPSHOT)
			await firstOpen.promise
			await vi.runAllTimersAsync()
		})

		// Nothing drains: the engine stays warm on its opened (now-idle) state, no retune fires for
		// the deleted query, and no second open ever happened.
		expect(searchOpen).toHaveBeenCalledTimes(1)
		expect(searchSetName).not.toHaveBeenCalled()
	})

	it("the no-live-handle retune fallback reopens once, not concurrently with an in-flight open", async () => {
		// First open resolves immediately (engaged), then the engine loses its handle (setName -> false)
		// while a SECOND open (from the fallback) is deliberately held in flight.
		searchOpen.mockImplementation(() => Promise.resolve(EMPTY_SNAPSHOT))
		searchSetName.mockImplementation(() => Promise.resolve(false))

		const { result } = renderHook(() => useDriveSearch(null, true))

		await act(async () => {
			result.current.setInput("a")
			await Promise.resolve()
		})

		expect(searchOpen).toHaveBeenCalledTimes(1)

		const secondOpen = Promise.withResolvers<typeof EMPTY_SNAPSHOT>()

		searchOpen.mockImplementation(() => secondOpen.promise)

		// Retune path: engaged now, so this schedules setName; the fake returns false (handle lost),
		// which routes into the reopen fallback.
		act(() => {
			result.current.setInput("ab")
		})

		await act(async () => {
			await vi.runAllTimersAsync()
		})

		expect(searchOpen).toHaveBeenCalledTimes(2)

		// More typing while the fallback's reopen is in flight: parked, no third open.
		act(() => {
			result.current.setInput("abc")
		})

		expect(searchOpen).toHaveBeenCalledTimes(2)

		// The reopened handle is live again from here on, so the drained retune sticks.
		searchSetName.mockImplementation(() => Promise.resolve(true))

		await act(async () => {
			secondOpen.resolve(EMPTY_SNAPSHOT)
			await secondOpen.promise
			await vi.runAllTimersAsync()
		})

		// The parked query drained as a retune against the reopened handle.
		expect(searchSetName).toHaveBeenLastCalledWith("abc")
		expect(searchOpen).toHaveBeenCalledTimes(2)
	})
})

describe("useDriveSearch — navigating while a worker round trip is in flight", () => {
	const SUPERSEDED = { kind: "SearchSupersededError", message: "superseded" }

	it("a query typed on the new root opens there, and the superseded open drains nothing onto the old root", async () => {
		let rejectA!: (e: unknown) => void

		searchOpen.mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					rejectA = reject
				})
		)
		searchOpen.mockImplementation(() => Promise.resolve(EMPTY_SNAPSHOT))
		searchSetName.mockImplementation(() => Promise.resolve(false))

		const { result, rerender } = renderHook(({ root }: { root: string }) => useDriveSearch(root, true), {
			initialProps: { root: "A" }
		})

		act(() => {
			result.current.setInput("report")
		})

		// Navigating tears the engine down while A's cold open is still awaiting the worker.
		rerender({ root: "B" })

		// Same query as A's: it must neither park behind A's open nor be dropped as a duplicate of it.
		act(() => {
			result.current.setInput("report")
		})

		expect(searchOpen.mock.calls.map(call => call[0].rootUuid)).toEqual(["A", "B"])

		await act(async () => {
			rejectA(SUPERSEDED)
			await vi.runAllTimersAsync()
		})

		expect(searchOpen.mock.calls.map(call => call[0].rootUuid)).toEqual(["A", "B"])
		expect(searchSetName).not.toHaveBeenCalled()
	})

	it("a different query typed on the new root is not retuned through the superseded open's closure", async () => {
		let rejectA!: (e: unknown) => void
		const openB = Promise.withResolvers<typeof EMPTY_SNAPSHOT>()

		searchOpen.mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					rejectA = reject
				})
		)
		searchOpen.mockImplementationOnce(() => openB.promise)
		searchSetName.mockImplementation(() => Promise.resolve(false))

		const { result, rerender } = renderHook(({ root }: { root: string }) => useDriveSearch(root, true), {
			initialProps: { root: "A" }
		})

		act(() => {
			result.current.setInput("a")
		})
		rerender({ root: "B" })
		act(() => {
			result.current.setInput("b")
		})
		// Typed while B's own open is in flight: parked behind B's open, not A's.
		act(() => {
			result.current.setInput("bc")
		})

		await act(async () => {
			rejectA(SUPERSEDED)
			await vi.runAllTimersAsync()
		})

		// A's settle drained nothing: no retune, no reopen rooted at A.
		expect(searchSetName).not.toHaveBeenCalled()
		expect(searchOpen.mock.calls.map(call => call[0].rootUuid)).toEqual(["A", "B"])

		searchSetName.mockImplementation(() => Promise.resolve(true))

		await act(async () => {
			openB.resolve(EMPTY_SNAPSHOT)
			await openB.promise
			await vi.runAllTimersAsync()
		})

		expect(searchSetName).toHaveBeenLastCalledWith("bc")
		expect(searchOpen.mock.calls.map(call => call[0].rootUuid)).toEqual(["A", "B"])
	})

	it("a retune still in flight when the root changes neither reopens on the old root nor displaces the new root's query", async () => {
		const setNameA = Promise.withResolvers<boolean>()
		const openB = Promise.withResolvers<typeof EMPTY_SNAPSHOT>()

		searchOpen.mockImplementationOnce(() => Promise.resolve(EMPTY_SNAPSHOT))
		searchOpen.mockImplementationOnce(() => openB.promise)
		searchSetName.mockImplementationOnce(() => setNameA.promise)
		searchSetName.mockImplementation(() => Promise.resolve(true))

		const { result, rerender } = renderHook(({ root }: { root: string }) => useDriveSearch(root, true), {
			initialProps: { root: "A" }
		})

		act(() => {
			result.current.setInput("a")
		})
		await act(async () => {
			await Promise.resolve()
		})
		act(() => {
			result.current.setInput("ab")
		})
		// The retune's setName is now awaiting the worker.
		await act(async () => {
			await vi.runAllTimersAsync()
		})
		expect(searchSetName).toHaveBeenCalledWith("ab")

		rerender({ root: "B" })
		act(() => {
			result.current.setInput("x")
		})

		// The teardown closed A's handle, so its setName reports no live search.
		await act(async () => {
			setNameA.resolve(false)
			await vi.runAllTimersAsync()
		})
		await act(async () => {
			openB.resolve(EMPTY_SNAPSHOT)
			await vi.runAllTimersAsync()
		})

		expect(searchOpen.mock.calls.map(call => [call[0].rootUuid, call[0].name])).toEqual([
			["A", "a"],
			["B", "x"]
		])
		expect(searchSetName.mock.calls.map(call => call[0])).toEqual(["ab"])
	})
})

describe("useDriveSearch — a search that ended", () => {
	it("reads terminal, and the next keystroke reopens it once", async () => {
		const live: CacheSearchSnapshot = { results: [], total: 0n, totalIsLowerBound: false, live: true }
		const listeners: ((snapshot: CacheSearchSnapshot) => void)[] = []
		const createSearch = vi.fn(() =>
			Promise.resolve({
				close: () => Promise.resolve(undefined),
				free: () => undefined,
				setConfig: () => Promise.resolve(undefined),
				total: () => Promise.resolve(0n),
				getRange: (_start: bigint, _end: bigint, listener: (snapshot: CacheSearchSnapshot) => void) => {
					listeners.push(listener)

					return Promise.resolve({ free: () => undefined, initialSnapshot: () => live })
				}
			})
		)
		const client = {
			configureCache: () => Promise.resolve(undefined),
			createSearch,
			root: () => ({ uuid: "root" })
		} as unknown as Client
		const engine = createSearchEngine()

		searchOpen.mockImplementation((params, onPush) => engine.open(client, params, onPush as (push: SearchPush) => void))
		searchSetName.mockImplementation(name => engine.setName(name))
		searchClose.mockImplementation(() => engine.close())

		const { result } = renderHook(() => useDriveSearch("dir", true))
		const type = async (value: string) => {
			await act(async () => {
				result.current.setInput(value)
				await vi.advanceTimersByTimeAsync(1_000)
			})
		}

		await type("a")
		expect(result.current.status).toBe("settled")

		act(() => {
			listeners[0]?.({ ...live, live: false })
		})
		expect(result.current.status).toBe("terminal")

		await type("ab")
		expect(result.current.status).toBe("settled")
		expect(createSearch).toHaveBeenCalledTimes(2)

		// The reopened search is live: typing on refilters it.
		await type("abc")
		expect(result.current.status).toBe("settled")
		expect(createSearch).toHaveBeenCalledTimes(2)
	})
})
