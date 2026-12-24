import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query"

// A bare client: the helper only needs real cache and observer mechanics, never the production
// client's persistence.
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { queryClient } from "@/queries/client"
import {
	cachedQuery,
	cancelCached,
	invalidateCached,
	invalidateJoiningInFlight,
	isReadAgainQueued,
	patchQuery,
	replaceOrAppend
} from "@/queries/patch"

const KEY = ["test", "list"] as const

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) {
		await new Promise(resolve => setTimeout(resolve, 0))
	}
}

// Mounts the query the way a rendered list does, with `read` as its queryFn.
function mount(read: () => Promise<string[]>): () => void {
	const observer = new QueryObserver(queryClient, { queryKey: KEY, queryFn: read, staleTime: Infinity })

	return observer.subscribe(() => undefined)
}

beforeEach(() => {
	queryClient.clear()
})

afterEach(() => {
	queryClient.clear()
	onlineManager.setOnline(true)
})

describe("patchQuery", () => {
	it("patches an idle, fresh query without reading or marking it stale", async () => {
		const read = vi.fn(() => Promise.resolve(["server"]))
		queryClient.setQueryData(KEY, ["a"])
		const unmount = mount(read)
		await settle()

		patchQuery<string[]>(KEY, prev => [...(prev ?? []), "b"])
		await settle()

		expect(read).not.toHaveBeenCalled()
		expect(queryClient.getQueryData(KEY)).toEqual(["a", "b"])
		expect(queryClient.getQueryState(KEY)?.isInvalidated).toBe(false)
		unmount()
	})

	it("cancels a refetch the patch overtakes, then reads again at once while mounted", async () => {
		const stale = Promise.withResolvers<string[]>()
		const read = vi.fn<() => Promise<string[]>>().mockReturnValueOnce(stale.promise).mockResolvedValue(["a", "b", "server"])
		queryClient.setQueryData(KEY, ["a"])
		const unmount = mount(read)
		void queryClient.refetchQueries({ queryKey: KEY })
		await settle()

		patchQuery<string[]>(KEY, prev => [...(prev ?? []), "b"])
		// Answered before the write: it must never land over the patch.
		stale.resolve(["a"])
		await settle()

		expect(read).toHaveBeenCalledTimes(2)
		expect(queryClient.getQueryData(KEY)).toEqual(["a", "b", "server"])
		unmount()
	})

	it("keeps an initial fetch alive, and replaces it with a read that starts after the patch", async () => {
		const initial = Promise.withResolvers<string[]>()
		const read = vi.fn<() => Promise<string[]>>().mockReturnValueOnce(initial.promise).mockResolvedValue(["server", "b"])
		const unmount = mount(read)
		await settle()

		patchQuery<string[]>(KEY, prev => [...(prev ?? []), "b"])
		expect(queryClient.getQueryData(KEY)).toEqual(["b"])
		initial.resolve([])
		await settle()

		expect(read).toHaveBeenCalledTimes(2)
		expect(queryClient.getQueryData(KEY)).toEqual(["server", "b"])
		unmount()
	})

	it("keeps an unmounted query's pending refresh for its next mount, without reading now", async () => {
		const read = vi.fn(() => Promise.resolve(["server"]))
		queryClient.setQueryData(KEY, ["a"])
		await queryClient.invalidateQueries({ queryKey: KEY, refetchType: "none" })

		patchQuery<string[]>(KEY, prev => [...(prev ?? []), "b"])
		await settle()

		expect(read).not.toHaveBeenCalled()
		expect(queryClient.getQueryState(KEY)?.isInvalidated).toBe(true)

		const unmount = mount(read)
		await settle()

		expect(read).toHaveBeenCalledTimes(1)
		unmount()
	})

	it("never scans the query cache", () => {
		queryClient.setQueryData(KEY, ["a"])

		for (let i = 0; i < 20; i++) {
			queryClient.setQueryData(["other", i], i)
		}

		const scan = vi.spyOn(queryClient.getQueryCache(), "getAll")

		patchQuery<string[]>(KEY, prev => [...(prev ?? []), "b"])

		expect(scan).not.toHaveBeenCalled()
	})
})

// Both must do exactly what cancelQueries({ exact: true }) / invalidateQueries do for one key.
describe("cancelCached", () => {
	it("cancels a refetch in flight and reverts to the data it started from", async () => {
		const read = Promise.withResolvers<string[]>()
		queryClient.setQueryData(KEY, ["a"])
		queryClient.query({ queryKey: KEY, queryFn: () => read.promise }).catch(() => undefined)

		cancelCached(KEY)
		read.resolve(["late"])
		await settle()

		expect(queryClient.getQueryState(KEY)?.fetchStatus).toBe("idle")
		expect(queryClient.getQueryData(KEY)).toEqual(["a"])
	})

	it("is a no-op for a key with no query, and never scans the query cache", () => {
		const scan = vi.spyOn(queryClient.getQueryCache(), "getAll")

		cancelCached(KEY)

		expect(queryClient.getQueryState(KEY)).toBeUndefined()
		expect(scan).not.toHaveBeenCalled()
	})
})

describe("invalidateCached", () => {
	it("marks a mounted query stale and reads it at once, replacing a read in flight", async () => {
		const stale = Promise.withResolvers<string[]>()
		const read = vi.fn<() => Promise<string[]>>().mockReturnValueOnce(stale.promise).mockResolvedValue(["fresh"])
		queryClient.setQueryData(KEY, ["a"])
		const unmount = mount(read)
		void queryClient.refetchQueries({ queryKey: KEY })
		await settle()

		invalidateCached(KEY)
		stale.resolve(["stale"])
		await settle()

		expect(read).toHaveBeenCalledTimes(2)
		expect(queryClient.getQueryData(KEY)).toEqual(["fresh"])
		unmount()
	})

	it("only marks an unmounted query stale, for its next mount", async () => {
		const read = vi.fn(() => Promise.resolve(["server"]))
		queryClient.setQueryData(KEY, ["a"])

		invalidateCached(KEY)
		await settle()

		expect(queryClient.getQueryState(KEY)?.isInvalidated).toBe(true)
		expect(read).not.toHaveBeenCalled()

		const unmount = mount(read)
		await settle()

		expect(read).toHaveBeenCalledTimes(1)
		unmount()
	})

	it("never reads a mounted query that is disabled", async () => {
		const read = vi.fn(() => Promise.resolve(["server"]))
		queryClient.setQueryData(KEY, ["a"])
		const observer = new QueryObserver(queryClient, { queryKey: KEY, queryFn: read, staleTime: Infinity, enabled: false })
		const unmount = observer.subscribe(() => undefined)

		invalidateCached(KEY)
		await settle()

		expect(queryClient.getQueryState(KEY)?.isInvalidated).toBe(true)
		expect(read).not.toHaveBeenCalled()
		unmount()
	})

	it("is a no-op for a key with no query, and never scans the query cache", () => {
		const scan = vi.spyOn(queryClient.getQueryCache(), "getAll")

		invalidateCached(KEY)

		expect(queryClient.getQueryState(KEY)).toBeUndefined()
		expect(scan).not.toHaveBeenCalled()
	})
})

describe("invalidateJoiningInFlight", () => {
	function invalidate(): void {
		const query = cachedQuery(KEY)

		if (query === undefined) {
			throw new Error("no query for the key")
		}

		invalidateJoiningInFlight(query)
	}

	it("keeps the mark for the next mount when the first read lands after its observer left", async () => {
		const first = Promise.withResolvers<string[]>()
		const read = vi.fn<() => Promise<string[]>>().mockReturnValueOnce(first.promise).mockResolvedValue(["a", "b"])
		mount(read)()

		invalidate()
		await settle()
		first.resolve(["a"])
		await settle()

		expect(read).toHaveBeenCalledTimes(1)
		expect(queryClient.getQueryData(KEY)).toEqual(["a"])
		expect(queryClient.getQueryState(KEY)?.isInvalidated).toBe(true)

		const unmount = mount(read)
		await settle()

		expect(read).toHaveBeenCalledTimes(2)
		expect(queryClient.getQueryData(KEY)).toEqual(["a", "b"])
		unmount()
	})

	it("reads a mounted query once more after its first read, however many events arrive meanwhile", async () => {
		const first = Promise.withResolvers<string[]>()
		const read = vi.fn<() => Promise<string[]>>().mockReturnValueOnce(first.promise).mockResolvedValue(["a", "b"])
		const unmount = mount(read)

		invalidate()
		invalidate()
		await settle()

		expect(read).toHaveBeenCalledTimes(1)

		first.resolve(["a"])
		await settle()

		expect(read).toHaveBeenCalledTimes(2)
		expect(queryClient.getQueryData(KEY)).toEqual(["a", "b"])
		unmount()
	})

	it("reads again after a read that failed", async () => {
		const failing = Promise.withResolvers<string[]>()
		const read = vi.fn<() => Promise<string[]>>().mockReturnValueOnce(failing.promise).mockResolvedValue(["a"])
		const observer = new QueryObserver(queryClient, { queryKey: KEY, queryFn: read, staleTime: Infinity, retry: false })
		const unmount = observer.subscribe(() => undefined)

		invalidate()
		failing.reject(new Error("read failed"))
		await settle()

		expect(read).toHaveBeenCalledTimes(2)
		expect(queryClient.getQueryData(KEY)).toEqual(["a"])
		unmount()
	})

	it("never reads a query that was removed during its read", async () => {
		const read = vi
			.fn<() => Promise<string[]>>()
			.mockReturnValueOnce(Promise.withResolvers<string[]>().promise)
			.mockResolvedValue(["a"])
		mount(read)()
		const removed = cachedQuery<string[]>(KEY)

		if (removed === undefined) {
			throw new Error("no query for the key")
		}

		queryClient.removeQueries({ queryKey: KEY })
		invalidateJoiningInFlight(removed)
		await settle()

		expect(read).toHaveBeenCalledTimes(1)
		expect(removed.state.data).toBeUndefined()
		expect(isReadAgainQueued(removed)).toBe(false)
		expect(cachedQuery(KEY)).toBeUndefined()
	})

	it("reads a query paused offline once when it reconnects: that read starts after the event", async () => {
		const read = vi.fn(() => Promise.resolve(["a"]))
		// Mounted, the client continues paused reads on reconnect.
		queryClient.mount()
		onlineManager.setOnline(false)
		const unmount = mount(read)

		invalidate()
		await settle()

		expect(read).not.toHaveBeenCalled()

		onlineManager.setOnline(true)
		await settle()

		expect(read).toHaveBeenCalledTimes(1)
		expect(queryClient.getQueryState(KEY)?.isInvalidated).toBe(false)
		unmount()
		queryClient.unmount()
	})
})

describe("replaceOrAppend", () => {
	it("replaces the match in place in a fresh array", () => {
		const list = ["a", "b", "c"] as const
		const next = replaceOrAppend<string>(list, "B", row => row === "b")

		expect(next).toEqual(["a", "B", "c"])
		expect(next).not.toBe(list)
		expect(list).toEqual(["a", "b", "c"])
	})

	it("appends when nothing matches", () => {
		const list = ["a"]
		const next = replaceOrAppend(list, "z", row => row === "x")

		expect(next).toEqual(["a", "z"])
		expect(next).not.toBe(list)
	})
})
