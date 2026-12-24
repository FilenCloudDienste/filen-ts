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

import socketCreateBatcher, { SocketCreateBatcher, SOCKET_CREATE_FLUSH_MS } from "@/features/drive/socketCreateBatcher"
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

	it("writes what a bulk action removed as it settles", () => {
		socketCreateBatcher.remove({ uuid: "a", parentUuid: "dir" })
		socketCreateBatcher.remove({ uuid: "b", parentUuid: "dir" })
		expect(h.updateGlobal).toHaveBeenCalledTimes(1)

		events.emit("bulkActionSettled")

		expect(h.updateGlobal).toHaveBeenCalledTimes(2)
	})
})
