// The socket create batcher on a fresh instance: one write per window, and the logout close. After
// logout, socket events already queued for JS and a copy's late creates still arrive; none of them may
// patch the ended account's listings.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const h = vi.hoisted(() => ({
	upsertMany: vi.fn(),
	upsertPhotos: vi.fn(),
	updateRecents: vi.fn(),
	markStale: vi.fn(),
	cacheDriveItem: vi.fn(),
	forgetItem: vi.fn(),
	updateGlobal: vi.fn(),
	updateRoot: vi.fn()
}))

vi.mock("@/lib/cache", () => ({ default: { cacheDriveItem: h.cacheDriveItem, forgetItem: h.forgetItem } }))
vi.mock("@/features/drive/queries/useDriveItems.query", () => ({
	driveItemsQueryIsReadForNormalParent: () => true,
	driveItemsQueryUpsertManyForNormalParent: h.upsertMany,
	driveItemsQueryUpsertManyIntoPhotos: h.upsertPhotos,
	driveItemsQueryUpdateForRecents: h.updateRecents,
	driveItemsQueryUpdateGlobal: h.updateGlobal,
	driveItemsQueryUpdateRoot: h.updateRoot
}))
vi.mock("@/lib/sdkUnwrap", () => ({}))
vi.mock("@/features/drive/queries/useDirectorySize.query", () => ({ markDirectorySizesStale: h.markStale }))

import socketCreateBatcher, {
	SocketCreateBatcher,
	PHOTOS_RECENTS_FLUSH_MS,
	SOCKET_CREATE_FLUSH_MS
} from "@/features/drive/socketCreateBatcher"
import events from "@/lib/events"
import type { DriveItem } from "@/types"

function file(uuid: string): DriveItem {
	return { type: "file", data: { uuid, parent: "dest" } } as unknown as DriveItem
}

function writes(): number {
	return (
		h.upsertMany.mock.calls.length +
		h.upsertPhotos.mock.calls.length +
		h.updateRecents.mock.calls.length +
		h.markStale.mock.calls.length +
		h.updateGlobal.mock.calls.length +
		h.updateRoot.mock.calls.length
	)
}

beforeEach(() => {
	vi.useFakeTimers()

	for (const spy of Object.values(h)) {
		spy.mockClear()
	}
})

afterEach(() => {
	vi.useRealTimers()
})

describe("SocketCreateBatcher", () => {
	it("writes a window's creates once", () => {
		const batcher = new SocketCreateBatcher()

		batcher.enqueue({ parentUuid: "dest", item: file("a"), recent: true })
		batcher.enqueue({ parentUuid: "dest", item: file("b"), recent: true })

		expect(writes()).toBe(0)

		vi.advanceTimersByTime(SOCKET_CREATE_FLUSH_MS)

		expect(h.upsertMany).toHaveBeenCalledExactlyOnceWith({ parentUuid: "dest", items: [file("a"), file("b")] })
	})

	it("writes Photos and Recents in their own, longer window, without the parent again", () => {
		const batcher = new SocketCreateBatcher()

		batcher.enqueue({ parentUuid: "dest", item: file("a"), recent: true })
		vi.advanceTimersByTime(SOCKET_CREATE_FLUSH_MS)
		batcher.enqueue({ parentUuid: "dest", item: file("b"), recent: true })
		vi.advanceTimersByTime(PHOTOS_RECENTS_FLUSH_MS - SOCKET_CREATE_FLUSH_MS - 1)

		expect(h.upsertPhotos).not.toHaveBeenCalled()
		expect(h.updateRecents).not.toHaveBeenCalled()

		vi.advanceTimersByTime(1)

		expect(h.upsertMany.mock.calls.map(([{ items }]) => items)).toEqual([[file("a")], [file("b")]])
		expect(h.upsertPhotos).toHaveBeenCalledExactlyOnceWith(["a", "b"].map(uuid => ({ parentUuid: "dest", item: file(uuid) })))
		expect(h.updateRecents).toHaveBeenCalledOnce()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("writes all that is queued when flushed, also what still waits for Photos and Recents", () => {
		for (const flush of ["flushNow", "flushCreates"] as const) {
			const batcher = new SocketCreateBatcher()

			h.upsertMany.mockClear()
			h.upsertPhotos.mockClear()
			batcher.enqueue({ parentUuid: "dest", item: file("a"), recent: true })
			vi.advanceTimersByTime(SOCKET_CREATE_FLUSH_MS)
			batcher.enqueue({ parentUuid: "dest", item: file("b"), recent: true })
			batcher[flush]()

			expect(h.upsertMany).toHaveBeenCalledTimes(2)
			expect(h.upsertPhotos.mock.calls.map(([entries]) => entries.length)).toEqual([2])
			expect(vi.getTimerCount()).toBe(0)
		}
	})

	it("after discard, neither what was queued nor anything enqueued later is written, however it is flushed", () => {
		const batcher = new SocketCreateBatcher()

		batcher.enqueue({ parentUuid: "dest", item: file("queued"), recent: true })
		batcher.discard()
		batcher.enqueue({ parentUuid: "dest", item: file("late"), recent: true })

		vi.advanceTimersByTime(SOCKET_CREATE_FLUSH_MS * 4)
		batcher.flushNow()

		expect(writes()).toBe(0)
		expect(h.cacheDriveItem).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("applies a removal at once and those that follow it in one write per window", () => {
		const batcher = new SocketCreateBatcher()

		batcher.remove({ uuid: "a", parentUuid: "dir" })
		expect(h.updateGlobal).toHaveBeenCalledTimes(1)

		for (const uuid of ["b", "c", "d"]) {
			batcher.remove({ uuid, parentUuid: "dir", forget: true })
		}

		expect(h.updateGlobal).toHaveBeenCalledTimes(1)
		expect(h.forgetItem).not.toHaveBeenCalled()

		vi.advanceTimersByTime(SOCKET_CREATE_FLUSH_MS)

		expect(h.updateGlobal).toHaveBeenCalledTimes(2)
		expect(h.updateGlobal.mock.lastCall?.[0].updater(["a", "b", "c", "d", "e"].map(file))).toEqual([file("a"), file("e")])
		expect(h.forgetItem.mock.calls).toEqual([["b"], ["c"], ["d"]])

		// The run goes on: still one write per window, and none once it is over.
		batcher.remove({ uuid: "f", parentUuid: "dir" })
		batcher.remove({ uuid: "g", parentUuid: "dir" })
		expect(h.updateGlobal).toHaveBeenCalledTimes(2)
		vi.advanceTimersByTime(SOCKET_CREATE_FLUSH_MS)
		expect(h.updateGlobal).toHaveBeenCalledTimes(3)
		vi.advanceTimersByTime(SOCKET_CREATE_FLUSH_MS)
		expect(vi.getTimerCount()).toBe(0)
		expect(h.updateGlobal).toHaveBeenCalledTimes(3)
	})

	it("keeps creates and removals in the order they came", () => {
		const batcher = new SocketCreateBatcher()
		const order: string[] = []

		h.upsertMany.mockImplementation(({ items }: { items: DriveItem[] }) => order.push(`+${items.map(item => item.data.uuid).join()}`))
		h.updateGlobal.mockImplementation(({ updater }: { updater: (prev: DriveItem[]) => DriveItem[] }) => {
			const left = updater(["a", "b", "c"].map(file)).map(item => item.data.uuid)

			order.push(`-${["a", "b", "c"].filter(uuid => !left.includes(uuid)).join()}`)
		})

		batcher.enqueue({ parentUuid: "dir", item: file("a"), recent: true })
		batcher.remove({ uuid: "a", parentUuid: "dir" })
		batcher.remove({ uuid: "b", parentUuid: "dir" })
		batcher.enqueue({ parentUuid: "dir", item: file("b"), recent: true })
		batcher.remove({ uuid: "c", parentUuid: "dir" })
		batcher.flushNow()

		expect(order).toEqual(["+a", "-a", "-b", "+b", "-c"])

		h.upsertMany.mockReset()
		h.updateGlobal.mockReset()
	})

	it("writes no removal queued before or arriving after discard", () => {
		const batcher = new SocketCreateBatcher()

		batcher.remove({ uuid: "a", parentUuid: "dir" })
		h.updateGlobal.mockClear()
		batcher.remove({ uuid: "b", parentUuid: "dir", forget: true })
		batcher.discard()
		batcher.remove({ uuid: "c", parentUuid: "dir", forget: true })
		vi.advanceTimersByTime(SOCKET_CREATE_FLUSH_MS * 4)
		batcher.flushNow()

		expect(writes()).toBe(0)
		expect(h.forgetItem).not.toHaveBeenCalled()
	})

	describe("uploads made here", () => {
		const favorite = (uuid: string): DriveItem =>
			({ type: "file", data: { uuid, parent: "dest", favorited: true } }) as unknown as DriveItem

		it("write Photos and Recents once per window, however far apart they finish, and never the parent", () => {
			const batcher = new SocketCreateBatcher()

			for (const uuid of ["a", "b", "c"]) {
				batcher.enqueueUpload({ parentUuid: "dest", item: file(uuid) })
				vi.advanceTimersByTime(300)
			}

			expect(writes()).toBe(0)

			vi.advanceTimersByTime(PHOTOS_RECENTS_FLUSH_MS - 900)

			expect(h.upsertPhotos).toHaveBeenCalledExactlyOnceWith(["a", "b", "c"].map(uuid => ({ parentUuid: "dest", item: file(uuid) })))
			expect(h.updateRecents).toHaveBeenCalledOnce()
			expect(h.updateRecents.mock.lastCall?.[0].updater([file("a"), file("z")])).toEqual(["z", "a", "b", "c"].map(file))
			expect(h.upsertMany).not.toHaveBeenCalled()
			expect(h.markStale).not.toHaveBeenCalled()
		})

		it.each([
			["after it", ["upload", "echo"]],
			["before it", ["echo", "upload"]]
		] as const)("merge with their own echo that comes %s", (_, order) => {
			const batcher = new SocketCreateBatcher()

			for (const kind of order) {
				if (kind === "upload") {
					batcher.enqueueUpload({ parentUuid: "dest", item: file("a") })
				} else {
					batcher.enqueue({ parentUuid: "dest", item: file("a"), recent: true })
				}
			}

			vi.advanceTimersByTime(PHOTOS_RECENTS_FLUSH_MS * 2)

			expect(h.upsertPhotos).toHaveBeenCalledOnce()
			expect(h.updateRecents).toHaveBeenCalledOnce()
			expect(h.upsertMany).not.toHaveBeenCalled()
		})

		it.each([
			["60 ms before it", -60],
			["400 ms before it", -400],
			["1200 ms before it", -1200],
			["100 ms after it", 100]
		])("write Photos about once a second in a backlog whose echoes come %s", (_, echoOffset) => {
			const batcher = new SocketCreateBatcher()
			const count = 60
			const spacing = 300
			const steps = Array.from({ length: count }, (__, i) => file(`f${i}`)).flatMap((item, i) => [
				{ at: 2000 + i * spacing, run: () => batcher.enqueueUpload({ parentUuid: "dest", item }) },
				{ at: 2000 + i * spacing + echoOffset, run: () => batcher.enqueue({ parentUuid: "dest", item, recent: true }) }
			])
			let now = 0

			for (const { at, run } of steps.sort((a, b) => a.at - b.at)) {
				vi.advanceTimersByTime(at - now)
				now = at
				run()
			}

			vi.advanceTimersByTime(PHOTOS_RECENTS_FLUSH_MS * 2)

			expect(h.upsertPhotos.mock.calls.length).toBeLessThanOrEqual(Math.ceil((count * spacing) / PHOTOS_RECENTS_FLUSH_MS) + 1)
			expect(h.updateRecents).toHaveBeenCalledTimes(h.upsertPhotos.mock.calls.length)

			const uuids = h.upsertPhotos.mock.calls.flatMap(([entries]) => entries.map(({ item }: { item: DriveItem }) => item.data.uuid))

			expect(new Set(uuids).size).toBe(count)
		})

		it("an echo just after the write neither ends the next window early nor writes the parent", () => {
			const batcher = new SocketCreateBatcher()

			batcher.enqueueUpload({ parentUuid: "dest", item: file("a") })
			vi.advanceTimersByTime(PHOTOS_RECENTS_FLUSH_MS)
			batcher.enqueue({ parentUuid: "dest", item: file("a"), recent: true })
			batcher.enqueueUpload({ parentUuid: "dest", item: file("b") })
			vi.advanceTimersByTime(PHOTOS_RECENTS_FLUSH_MS - 1)

			expect(h.upsertPhotos).toHaveBeenCalledTimes(1)

			vi.advanceTimersByTime(1)

			expect(h.upsertPhotos).toHaveBeenCalledTimes(2)
			expect(h.upsertMany).not.toHaveBeenCalled()
		})

		it.each([
			["after it", ["upload", "echo"]],
			["before it", ["echo", "upload"]]
		] as const)("take the favourite only their echo knows of to the parent as well, when it comes %s", (_, order) => {
			const batcher = new SocketCreateBatcher()

			for (const kind of order) {
				if (kind === "upload") {
					batcher.enqueueUpload({ parentUuid: "dest", item: file("a") })
				} else {
					batcher.enqueue({ parentUuid: "dest", item: favorite("a"), recent: true })
				}
			}

			vi.advanceTimersByTime(SOCKET_CREATE_FLUSH_MS)

			expect(h.upsertMany).toHaveBeenCalledExactlyOnceWith({ parentUuid: "dest", items: [favorite("a")] })

			vi.advanceTimersByTime(PHOTOS_RECENTS_FLUSH_MS - SOCKET_CREATE_FLUSH_MS)

			expect(h.upsertPhotos).toHaveBeenCalledExactlyOnceWith([{ parentUuid: "dest", item: favorite("a") }])
		})

		it.each([
			["still queued for Photos and Recents", SOCKET_CREATE_FLUSH_MS],
			["written everywhere", PHOTOS_RECENTS_FLUSH_MS]
		])("keep the favourite of an echo already %s", (_, wait) => {
			const batcher = new SocketCreateBatcher()

			batcher.enqueue({ parentUuid: "dest", item: favorite("a"), recent: true })
			vi.advanceTimersByTime(wait)
			// Its caller has just written the parent's row without the flag.
			h.upsertMany.mockClear()
			batcher.enqueueUpload({ parentUuid: "dest", item: file("a") })
			vi.advanceTimersByTime(PHOTOS_RECENTS_FLUSH_MS)

			expect(h.upsertMany).toHaveBeenCalledExactlyOnceWith({ parentUuid: "dest", items: [favorite("a")] })
			expect(h.upsertPhotos.mock.lastCall?.[0]).toEqual([{ parentUuid: "dest", item: favorite("a") }])
		})

		it("do not hold up the parent's row of another device's file", () => {
			const batcher = new SocketCreateBatcher()

			batcher.enqueueUpload({ parentUuid: "dest", item: file("a") })
			batcher.enqueue({ parentUuid: "dest", item: file("theirs"), recent: true })
			vi.advanceTimersByTime(SOCKET_CREATE_FLUSH_MS)

			expect(h.upsertMany).toHaveBeenCalledExactlyOnceWith({ parentUuid: "dest", items: [file("theirs")] })

			vi.advanceTimersByTime(PHOTOS_RECENTS_FLUSH_MS - SOCKET_CREATE_FLUSH_MS)

			expect(h.upsertPhotos).toHaveBeenCalledOnce()
			expect(h.upsertPhotos.mock.lastCall?.[0]).toHaveLength(2)
			expect(vi.getTimerCount()).toBe(0)
		})

		it("land before a removal of the same file, and never after a logout", () => {
			const batcher = new SocketCreateBatcher()
			const order: string[] = []

			h.upsertPhotos.mockImplementationOnce(() => order.push("photos"))
			h.updateGlobal.mockImplementationOnce(() => order.push("remove"))
			batcher.enqueueUpload({ parentUuid: "dest", item: file("a") })
			batcher.remove({ uuid: "a", parentUuid: "dest" })

			expect(order).toEqual(["photos", "remove"])

			batcher.enqueueUpload({ parentUuid: "dest", item: file("b") })
			batcher.discard()
			batcher.enqueueUpload({ parentUuid: "dest", item: file("c") })
			vi.advanceTimersByTime(PHOTOS_RECENTS_FLUSH_MS * 2)

			expect(h.upsertPhotos).toHaveBeenCalledOnce()
		})
	})

	it("writes what a bulk action removed as it settles", () => {
		socketCreateBatcher.remove({ uuid: "a", parentUuid: "dir" })
		socketCreateBatcher.remove({ uuid: "b", parentUuid: "dir" })
		expect(h.updateGlobal).toHaveBeenCalledTimes(1)

		events.emit("bulkActionSettled")

		expect(h.updateGlobal).toHaveBeenCalledTimes(2)
	})
})
