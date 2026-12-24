// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"
import { focusManager, onlineManager } from "@tanstack/react-query"
import type { Dir, File, NormalDirsAndFiles, SocketEvent, UuidStr } from "@filen/sdk-rs"

const { listPhotosRecursive, isOutsidePhotosRoot } = vi.hoisted(() => ({
	listPhotosRecursive: vi.fn<(rootUuid: string, trashedDirs?: string[]) => Promise<NormalDirsAndFiles>>(),
	isOutsidePhotosRoot: vi.fn<(rootUuid: string, dirUuids: string[], trashedUuid?: string) => Promise<boolean>>()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { listPhotosRecursive, isOutsidePhotosRoot } }))

// Counted: each listed file the shown-photos pass reads calls it once.
const shownReads = vi.hoisted(() => ({ count: 0 }))

vi.mock("@/features/photos/lib/predicate", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/photos/lib/predicate")>()

	return {
		...actual,
		isPhotoCategory: (category: Parameters<typeof actual.isPhotoCategory>[0]) => {
			shownReads.count++

			return actual.isPhotoCategory(category)
		}
	}
})

vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))

import { queryClient } from "@/queries/client"
import { queryClientWrapper } from "@/tests/testQueryClient"
import { cacheDirs, clearDirectoryCache, isOutsideRoot } from "@/features/drive/lib/cache"
import {
	invalidatePhotosListing,
	markPhotosListingStale,
	photosListingQueryKey,
	photosListingQueryOptions,
	photosListingQueryUpdate,
	photosListingsUpdate,
	splicePhotoSave,
	usePhotosTimeline,
	type PhotosListing
} from "@/features/photos/queries/photos"
import { patchPhoto } from "@/features/photos/lib/actions"
import { handleDriveEvent } from "@/features/drive/lib/socketHandlers"
import { narrowItem } from "@/features/drive/lib/item"
import { socketAuthenticated, socketDropped } from "@/lib/sdk/socketSession"
import { testUuid } from "@/tests/support/uuid"
import { noteDotFilenFile } from "@/lib/dotFilen"
import { noteFoundDir } from "@/workers/parentDir"
import { recordFileKindVerdict, resetFileKindVerdicts } from "@/features/drive/lib/fileKindVerdicts"

function mockDir(uuid: UuidStr, parent: UuidStr): Dir {
	return {
		uuid,
		parent,
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name: "Dir" } }
	}
}

function mockFile(uuid: UuidStr, parent: UuidStr, name = "photo.jpg", size = 1_024n): File {
	return {
		uuid,
		stableUUID: undefined,
		parent,
		size,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: {
			type: "decoded",
			data: { name, mime: "image/jpeg", modified: 1_700_000_000_000n, size: 1_024n, key: "k", version: 2 }
		}
	}
}

type DriveInner = Extract<SocketEvent, { type: "drive" }>["inner"]

function driveEvent(inner: DriveInner): Extract<SocketEvent, { type: "drive" }> {
	return { type: "drive", inner, driveMessageId: 0n }
}

// The drive root holds the photos root (-> A -> B) and an unrelated C. A photo lives in B.
const DRIVE_ROOT = testUuid("drive-root")
const A = testUuid("a")
const B = testUuid("b")
const C = testUuid("c")
const PHOTO = testUuid("photo")
const UNLISTED = testUuid("unlisted")

// Read-this-session is page-session state, so every test walks a root of its own.
let rootCounter = 0
let root: UuidStr

const wrapper = queryClientWrapper(queryClient)

function mountListing() {
	return renderHook(() => usePhotosTimeline([root]), { wrapper })
}

async function drain(): Promise<void> {
	await act(async () => {
		for (let i = 0; i < 20; i++) {
			await new Promise(resolve => setTimeout(resolve, 0))
		}
	})
	await waitFor(() => {
		expect(queryClient.isFetching()).toBe(0)
	})
}

function walks(): number {
	return listPhotosRecursive.mock.calls.length
}

function isInvalidated(): boolean {
	return queryClient.getQueryCache().find({ queryKey: photosListingQueryKey(root), exact: true })?.state.isInvalidated ?? false
}

function rows(): PhotosListing["photos"] {
	return queryClient.getQueryData<PhotosListing>(photosListingQueryKey(root))?.photos ?? []
}

// Runs `during`, and returns how often it wrote query data until its last write was due.
async function writesDuring(during: () => void): Promise<number> {
	let writes = 0
	const unsubscribe = queryClient.getQueryCache().subscribe(event => {
		if (event.type === "updated" && event.action.type === "success") {
			writes++
		}
	})

	during()
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 300))
	})
	unsubscribe()

	return writes
}

function listed(): string[] {
	return queryClient.getQueryData<PhotosListing>(photosListingQueryKey(root))?.photos.map(photo => photo.data.uuid) ?? []
}

// A photo in B captured `age` ms before PHOTO.
function photoAt(label: string, age: bigint, name = "photo.jpg", parent = B): File {
	const file = mockFile(testUuid(label), parent, name)
	const taken = 1_700_000_000_000n - age

	return file.meta.type === "decoded"
		? { ...file, timestamp: taken, meta: { type: "decoded", data: { ...file.meta.data, modified: taken } } }
		: file
}

// What a walk of the root returns: its directories and these files.
function tree(...files: File[]): NormalDirsAndFiles {
	return { dirs: [mockDir(A, root), mockDir(B, A)], files }
}

async function mountRead() {
	const view = mountListing()

	await drain()

	expect(walks()).toBe(1)

	return view
}

async function fire(inner: DriveInner): Promise<void> {
	handleDriveEvent(driveEvent(inner))

	await drain()
}

beforeEach(() => {
	queryClient.clear()
	clearDirectoryCache()
	socketAuthenticated()
	listPhotosRecursive.mockReset()
	isOutsidePhotosRoot.mockReset()

	rootCounter++
	root = testUuid(`root${String(rootCounter)}`)

	cacheDirs([mockDir(root, DRIVE_ROOT), mockDir(A, root), mockDir(B, A), mockDir(C, DRIVE_ROOT)])

	listPhotosRecursive.mockImplementation(() => Promise.resolve({ dirs: [], files: [mockFile(PHOTO, B)] }))
	// The worker op, run against the real dir cache.
	isOutsidePhotosRoot.mockImplementation((rootUuid, dirUuids) => Promise.resolve(isOutsideRoot(dirUuids, rootUuid, DRIVE_ROOT)))
})

afterEach(() => {
	focusManager.setFocused(undefined)
	onlineManager.setOnline(true)
})

describe("photos listing request counts", () => {
	it("walks once across mount, remount and focus; a network reconnect walks again", async () => {
		const first = await mountRead()

		first.unmount()
		mountListing()
		await drain()

		expect(walks()).toBe(1)

		act(() => {
			focusManager.setFocused(false)
			focusManager.setFocused(true)
		})
		await drain()

		expect(walks()).toBe(1)

		act(() => {
			onlineManager.setOnline(false)
			onlineManager.setOnline(true)
		})
		await drain()

		expect(walks()).toBe(2)
	})

	it("a listing restored from disk is walked on its first mount of the session", async () => {
		queryClient.setQueryData(photosListingQueryKey(root), { photos: [], folders: {} }, { updatedAt: Date.now() })

		const view = mountListing()
		await drain()

		expect(walks()).toBe(1)

		view.unmount()
		mountListing()
		await drain()

		expect(walks()).toBe(1)
	})

	it("a walk before the socket first authenticates doesn't count: the next focus walks", async () => {
		socketDropped()
		await mountRead()
		socketAuthenticated()

		act(() => {
			focusManager.setFocused(false)
			focusManager.setFocused(true)
		})
		await drain()

		expect(walks()).toBe(2)

		act(() => {
			focusManager.setFocused(false)
			focusManager.setFocused(true)
		})
		await drain()

		expect(walks()).toBe(2)
	})

	it("a walk a drop interrupts doesn't count, even once the socket is back", async () => {
		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		mountListing()
		socketDropped()
		pending.resolve({ dirs: [], files: [mockFile(PHOTO, B)] })
		await drain()
		socketAuthenticated()

		expect(walks()).toBe(1)

		act(() => {
			focusManager.setFocused(false)
			focusManager.setFocused(true)
		})
		await drain()

		expect(walks()).toBe(2)
	})

	it("an unscoped invalidation still refetches the mounted listing", async () => {
		await mountRead()

		invalidatePhotosListing(null)
		await drain()

		expect(walks()).toBe(2)
	})

	it("a socket drop marks the listing stale without walking; the next focus walks", async () => {
		await mountRead()

		markPhotosListingStale()
		await drain()

		expect(walks()).toBe(1)

		act(() => {
			focusManager.setFocused(false)
			focusManager.setFocused(true)
		})
		await drain()

		expect(walks()).toBe(2)
	})

	it("a local patch keeps a pending refresh pending", async () => {
		const view = await mountRead()

		markPhotosListingStale()
		photosListingQueryUpdate(root, prev => prev)

		expect(isInvalidated()).toBe(true)

		view.unmount()
		mountListing()
		await drain()

		expect(walks()).toBe(2)
	})

	it("a local patch that cancels a walk of the mounted listing walks again at once", async () => {
		const view = await mountRead()
		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		photosListingQueryUpdate(root, prev => prev)

		expect(walks()).toBe(3)

		pending.resolve({ dirs: [], files: [] })
		await drain()

		expect(walks()).toBe(3)
		expect(isInvalidated()).toBe(false)
		expect(queryClient.getQueryData<PhotosListing>(photosListingQueryKey(root))?.photos.map(photo => photo.data.uuid)).toEqual([PHOTO])

		view.unmount()
		mountListing()
		await drain()

		expect(walks()).toBe(3)
	})

	it("a local patch that cancels a walk with a rewalk queued walks once more, not twice", async () => {
		await mountRead()
		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		handleDriveEvent(driveEvent({ type: "fileNew", file: mockFile(UNLISTED, B) }))
		photosListingQueryUpdate(root, prev => prev)
		pending.resolve({ dirs: [], files: [] })
		await drain()

		expect(walks()).toBe(3)
	})
})

// A favorite set in a drive listing, the preview or on another device reaches the grid only through its
// socket echo; a flag flip, so never a walk.
describe("photos listing favorites", () => {
	function favorited(uuid: string): boolean | undefined {
		return queryClient.getQueryData<PhotosListing>(photosListingQueryKey(root))?.photos.find(photo => photo.data.uuid === uuid)?.data
			.favorited
	}

	it("a favorite set elsewhere flips the listed photo's flag in place, without walking", async () => {
		await mountRead()

		await fire({ type: "itemFavorite", item: { type: "file", ...mockFile(PHOTO, B), favorited: true } })

		expect(favorited(PHOTO)).toBe(true)
		expect(walks()).toBe(1)
		expect(isInvalidated()).toBe(false)
	})

	it("a favorite on a file the listing doesn't hold, or on a directory, leaves it untouched", async () => {
		await mountRead()

		const before = queryClient.getQueryData(photosListingQueryKey(root))

		await fire({ type: "itemFavorite", item: { type: "file", ...mockFile(UNLISTED, C), favorited: true } })
		await fire({ type: "itemFavorite", item: { type: "normalDir", ...mockDir(B, A), favorited: true } })

		expect(queryClient.getQueryData(photosListingQueryKey(root))).toBe(before)
		expect(walks()).toBe(1)
	})

	it("a favorite during a walk flips the flag at once, and the walk returns it flipped without walking again", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		handleDriveEvent(driveEvent({ type: "itemFavorite", item: { type: "file", ...mockFile(PHOTO, B), favorited: true } }))

		expect(favorited(PHOTO)).toBe(true)

		// The walk under way read the flag before the flip.
		pending.resolve({ dirs: [], files: [mockFile(PHOTO, B)] })
		await drain()

		expect(walks()).toBe(2)
		expect(favorited(PHOTO)).toBe(true)
	})

	it("a favorite during the first walk, before the listing has rows, lands in what the walk returns", async () => {
		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		mountListing()
		handleDriveEvent(driveEvent({ type: "itemFavorite", item: { type: "file", ...mockFile(PHOTO, B), favorited: true } }))
		pending.resolve({ dirs: [], files: [mockFile(PHOTO, B)] })
		await drain()

		expect(favorited(PHOTO)).toBe(true)
		expect(walks()).toBe(1)
		expect(isOutsidePhotosRoot).not.toHaveBeenCalled()
	})

	it("a favorite on a new photo, during the walk its upload set off, lands in what that walk returns", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		handleDriveEvent(driveEvent({ type: "fileNew", file: mockFile(UNLISTED, B) }))
		await waitFor(() => {
			expect(walks()).toBe(2)
		})
		handleDriveEvent(driveEvent({ type: "itemFavorite", item: { type: "file", ...mockFile(UNLISTED, B), favorited: true } }))

		// The walk listed the new photo before its favorite.
		pending.resolve({ dirs: [], files: [mockFile(PHOTO, B), mockFile(UNLISTED, B)] })
		await drain()

		expect(favorited(UNLISTED)).toBe(true)
		expect(favorited(PHOTO)).toBe(false)
		expect(walks()).toBe(2)
	})

	it("the latest of several flips during one walk wins", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		handleDriveEvent(driveEvent({ type: "itemFavorite", item: { type: "file", ...mockFile(PHOTO, B), favorited: true } }))
		handleDriveEvent(driveEvent({ type: "itemFavorite", item: { type: "file", ...mockFile(PHOTO, B), favorited: false } }))

		// Read between the two.
		pending.resolve({ dirs: [], files: [{ ...mockFile(PHOTO, B), favorited: true }] })
		await drain()

		expect(favorited(PHOTO)).toBe(false)
		expect(walks()).toBe(2)
	})

	it("a flip reaches only the walk it lands during, never a later one", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		handleDriveEvent(driveEvent({ type: "itemFavorite", item: { type: "file", ...mockFile(PHOTO, B), favorited: true } }))
		pending.resolve({ dirs: [], files: [mockFile(PHOTO, B)] })
		await drain()

		expect(favorited(PHOTO)).toBe(true)

		// Unfavorited later, its echo lost to a socket drop: the next walk shows what the server holds.
		markPhotosListingStale()
		act(() => {
			focusManager.setFocused(false)
			focusManager.setFocused(true)
		})
		await drain()

		expect(walks()).toBe(3)
		expect(favorited(PHOTO)).toBe(false)
	})

	it("deleting everything walks the mounted listing again", async () => {
		await mountRead()

		await fire({ type: "deleteAll" })

		expect(walks()).toBe(2)
	})

	it("a local patch finds its listing by its key's hash, never by scanning the query cache", async () => {
		await mountRead()

		const scan = vi.spyOn(queryClient.getQueryCache(), "getAll")

		photosListingQueryUpdate(root, prev => prev)
		photosListingQueryUpdate(testUuid("never-walked"), prev => prev)

		expect(scan).not.toHaveBeenCalled()
	})
})

describe("photos listing socket scoping", () => {
	it("a new file outside the root does not walk", async () => {
		await mountRead()

		await fire({ type: "fileNew", file: mockFile(UNLISTED, C) })

		expect(isOutsidePhotosRoot).toHaveBeenCalledWith(root, [C])
		expect(walks()).toBe(1)
	})

	it("an image chat attachment in a `.filen/Chat Uploads` found by name does not walk", async () => {
		const dotFilen = crypto.randomUUID()
		const chatUploads = crypto.randomUUID()

		// What the worker's findDirectoryUuid notes for the two levels it found.
		noteFoundDir(dotFilen, DRIVE_ROOT)
		noteFoundDir(chatUploads, dotFilen)
		await mountRead()

		await fire({ type: "fileNew", file: mockFile(UNLISTED, chatUploads, "image.jpg") })

		expect(isOutsidePhotosRoot).toHaveBeenCalledWith(root, [chatUploads])
		expect(walks()).toBe(1)
	})

	it("a new file under the root walks", async () => {
		await mountRead()

		await fire({ type: "fileNew", file: mockFile(UNLISTED, B) })

		expect(walks()).toBe(2)
	})

	it("a new file under an uncached parent walks (fails open)", async () => {
		await mountRead()

		await fire({ type: "fileNew", file: mockFile(UNLISTED, testUuid("uncached")) })

		expect(walks()).toBe(2)
	})

	it("a file moved from outside into the root walks", async () => {
		await mountRead()

		await fire({ type: "fileMove", file: mockFile(UNLISTED, B) })

		expect(walks()).toBe(2)
	})

	it("a listed photo moved out of the root walks", async () => {
		await mountRead()

		await fire({ type: "fileMove", file: mockFile(PHOTO, C) })

		expect(isOutsidePhotosRoot).not.toHaveBeenCalled()
		expect(walks()).toBe(2)
	})

	it("an unlisted file moved to a dir outside the root does not walk", async () => {
		await mountRead()

		await fire({ type: "fileMove", file: mockFile(UNLISTED, C) })

		expect(walks()).toBe(1)
	})

	it("a directory move always walks: its old parent is not in the payload", async () => {
		await mountRead()

		await fire({ type: "folderMove", dir: mockDir(testUuid("moved"), C) })

		expect(isOutsidePhotosRoot).not.toHaveBeenCalled()
		expect(walks()).toBe(2)
	})

	it("a directory trashed out of the root walks, one trashed elsewhere does not", async () => {
		await mountRead()

		await fire({ type: "folderTrash", parent: C, uuid: testUuid("elsewhere") })

		expect(walks()).toBe(1)

		await fire({ type: "folderTrash", parent: B, uuid: testUuid("inside") })

		expect(walks()).toBe(2)
	})

	it("trashing the root itself walks", async () => {
		await mountRead()

		await fire({ type: "folderTrash", parent: DRIVE_ROOT, uuid: root })

		expect(walks()).toBe(2)
	})

	it("a directory restored into the root walks", async () => {
		await mountRead()

		await fire({ type: "folderRestore", dir: mockDir(testUuid("restored"), A) })

		expect(walks()).toBe(2)
	})

	it("trashing a listed photo drops it without walking; trashing an unlisted file asks nothing and does not", async () => {
		await mountRead()

		await fire({ type: "fileTrash", uuid: UNLISTED, stableUUID: UNLISTED, newUUID: undefined })

		expect(isOutsidePhotosRoot).not.toHaveBeenCalled()
		expect(walks()).toBe(1)

		// However it was trashed: the grid patches its own trash first, the viewer leaves it to this echo.
		await fire({ type: "fileTrash", uuid: PHOTO, stableUUID: PHOTO, newUUID: undefined })

		expect(isOutsidePhotosRoot).not.toHaveBeenCalled()
		expect(walks()).toBe(1)
		expect(queryClient.getQueryData<PhotosListing>(photosListingQueryKey(root))?.photos).toEqual([])
		expect(isInvalidated()).toBe(false)
	})

	it("trashing a listed photo during a walk walks once more after it", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		handleDriveEvent(driveEvent({ type: "fileTrash", uuid: PHOTO, stableUUID: PHOTO, newUUID: undefined }))
		pending.resolve({ dirs: [], files: [mockFile(PHOTO, B)] })
		await drain()

		expect(walks()).toBe(3)
	})

	it("an unlisted file renamed to a photo's name walks: it may sit under the root", async () => {
		await mountRead()

		await fire({
			type: "fileMetadataChanged",
			uuid: UNLISTED,
			metadata: { type: "decoded", data: { name: "x.jpg", mime: "image/jpeg", modified: 1n, size: 1n, key: "k", version: 2 } }
		})

		expect(walks()).toBe(2)
	})

	it("a failed check walks (fails open)", async () => {
		await mountRead()

		isOutsidePhotosRoot.mockRejectedValueOnce(new Error("no authenticated client"))
		await fire({ type: "fileNew", file: mockFile(UNLISTED, C) })

		expect(walks()).toBe(2)
	})

	it("an event during a walk walks once more after it, without asking", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		handleDriveEvent(driveEvent({ type: "fileMove", file: mockFile(UNLISTED, C) }))
		pending.resolve({ dirs: [], files: [] })
		await drain()

		expect(isOutsidePhotosRoot).not.toHaveBeenCalled()
		expect(walks()).toBe(3)
	})

	it("an event during the first walk, after Photos was left, walks again on the next mount", async () => {
		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		mountListing().unmount()
		handleDriveEvent(driveEvent({ type: "fileMove", file: mockFile(UNLISTED, B) }))
		pending.resolve({ dirs: [], files: [mockFile(PHOTO, B)] })
		await drain()

		expect(walks()).toBe(1)
		expect(isInvalidated()).toBe(true)

		listPhotosRecursive.mockImplementation(() => Promise.resolve({ dirs: [], files: [mockFile(PHOTO, B), mockFile(UNLISTED, B)] }))
		mountListing()
		await drain()

		expect(walks()).toBe(2)
		expect(listed()).toContain(UNLISTED)
	})

	it("a burst of events during a walk queues one more walk, not one per event", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)

		for (let i = 0; i < 50; i++) {
			handleDriveEvent(driveEvent({ type: "fileNew", file: mockFile(testUuid(`burst${String(i)}`), B) }))
		}

		expect(walks()).toBe(2)

		pending.resolve({ dirs: [], files: [] })
		await drain()

		expect(walks()).toBe(3)
	})

	it("a scope check that resolves during a walk begun after its event neither restarts nor repeats it", async () => {
		await mountRead()

		const check = Promise.withResolvers<boolean>()
		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		isOutsidePhotosRoot.mockImplementationOnce(() => check.promise)
		handleDriveEvent(driveEvent({ type: "fileNew", file: mockFile(UNLISTED, B) }))
		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		check.resolve(false)
		await act(async () => {
			await Promise.resolve()
		})

		expect(walks()).toBe(2)

		pending.resolve({ dirs: [], files: [] })
		await drain()

		expect(walks()).toBe(2)
	})

	it("a burst of events under the root, all in before the walk they set off, walks once", async () => {
		await mountRead()

		for (let i = 0; i < 20; i++) {
			handleDriveEvent(driveEvent({ type: "fileNew", file: mockFile(testUuid(`burst${String(i)}`), B) }))
		}

		await drain()

		expect(isOutsidePhotosRoot).toHaveBeenCalledTimes(20)
		expect(walks()).toBe(2)
	})

	it("after a socket drop, an event outside the root walks until the listing is read again", async () => {
		await mountRead()

		markPhotosListingStale()
		await fire({ type: "fileNew", file: mockFile(UNLISTED, C) })

		expect(isOutsidePhotosRoot).not.toHaveBeenCalled()
		expect(walks()).toBe(2)

		await fire({ type: "fileNew", file: mockFile(testUuid("unlisted2"), C) })

		expect(walks()).toBe(2)
	})

	it("an unmounted listing is marked stale without asking, and walks on its next mount", async () => {
		const view = await mountRead()

		view.unmount()
		await fire({ type: "fileNew", file: mockFile(UNLISTED, C) })

		expect(isOutsidePhotosRoot).not.toHaveBeenCalled()
		expect(isInvalidated()).toBe(true)
		expect(walks()).toBe(1)

		mountListing()
		await drain()

		expect(walks()).toBe(2)
	})

	it("a known `.filen` file retired by a save elsewhere doesn't mark an unmounted listing for a walk", async () => {
		const view = await mountRead()
		const state = testUuid("watch-state")

		view.unmount()
		noteDotFilenFile(state)
		await fire({ type: "fileArchived", uuid: state, stableUUID: state, newUUID: testUuid("watch-state-2") })

		expect(isInvalidated()).toBe(false)

		// Nor does any other file it doesn't hold.
		await fire({ type: "fileArchived", uuid: testUuid("someone-elses"), stableUUID: testUuid("s"), newUUID: testUuid("t") })

		expect(isInvalidated()).toBe(false)
	})

	it("a listed photo trashed while unmounted leaves the listing, and the next mount walks nothing", async () => {
		const view = await mountRead()

		view.unmount()
		await fire({ type: "fileTrash", uuid: UNLISTED, stableUUID: UNLISTED, newUUID: undefined })
		await fire({ type: "fileTrash", uuid: PHOTO, stableUUID: PHOTO, newUUID: undefined })

		expect(listed()).toEqual([])
		expect(isInvalidated()).toBe(false)

		mountListing()
		await drain()

		expect(walks()).toBe(1)
	})

	it("a file trashed before the unmounted listing was read this session still marks it", async () => {
		queryClient.setQueryData(photosListingQueryKey(root), { photos: [], folders: {} })
		await fire({ type: "fileTrash", uuid: UNLISTED, stableUUID: UNLISTED, newUUID: undefined })

		expect(isInvalidated()).toBe(true)
	})
})

describe("photos listing arrivals", () => {
	beforeEach(() => {
		listPhotosRecursive.mockImplementation(() => Promise.resolve(tree(mockFile(PHOTO, B))))
	})

	it("photos arriving in a directory that holds photos, or in the root, are listed in capture order without a walk", async () => {
		await mountRead()

		const writes = vi.fn()
		const unsubscribe = queryClient.getQueryCache().subscribe(event => {
			if (event.type === "updated" && event.action.type === "success") {
				writes()
			}
		})

		for (let i = 0; i < 20; i++) {
			handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt(`arrival${String(i)}`, BigInt(i % 2 === 0 ? 20 - i : -i)) }))
		}

		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("top", 100n, "top.jpg", root) }))

		await waitFor(() => {
			expect(listed()).toHaveLength(22)
		})
		unsubscribe()

		const order = (step: (i: number) => boolean) => Array.from({ length: 20 }, (_, i) => i).filter(step)

		expect(listed()).toEqual([
			...order(i => i % 2 === 1)
				.reverse()
				.map(i => testUuid(`arrival${String(i)}`)),
			PHOTO,
			...order(i => i % 2 === 0)
				.reverse()
				.map(i => testUuid(`arrival${String(i)}`)),
			testUuid("top")
		])
		// The burst is one write.
		expect(writes).toHaveBeenCalledTimes(1)
		expect(isOutsidePhotosRoot).not.toHaveBeenCalled()
		expect(walks()).toBe(1)
		expect(isInvalidated()).toBe(false)
	})

	it("a photo arriving in a directory that holds none yet walks, as does one whose parent names an object member", async () => {
		await mountRead()

		await fire({ type: "fileNew", file: photoAt("first", 1n, "first.jpg", A) })

		expect(walks()).toBe(2)

		await fire({ type: "fileNew", file: photoAt("odd", 1n, "odd.jpg", "constructor" as UuidStr) })

		expect(walks()).toBe(3)
	})

	it("an arrival trashed, archived or favorited right after it lands in the state it was left in", async () => {
		await mountRead()

		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("gone", 1n) }))
		handleDriveEvent(driveEvent({ type: "fileTrash", uuid: testUuid("gone"), stableUUID: testUuid("gone"), newUUID: undefined }))
		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("starred", 2n) }))
		handleDriveEvent(driveEvent({ type: "itemFavorite", item: { type: "file", ...photoAt("starred", 2n), favorited: true } }))
		await new Promise(resolve => setTimeout(resolve, 300))

		const photos = queryClient.getQueryData<PhotosListing>(photosListingQueryKey(root))?.photos

		expect(photos?.map(photo => [photo.data.uuid, photo.data.favorited])).toEqual([
			[PHOTO, false],
			[testUuid("starred"), true]
		])
		expect(walks()).toBe(1)
	})

	it("a new version of a listed photo takes the old row's place without a walk", async () => {
		await mountRead()

		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("version2", 0n) }))
		await fire({ type: "fileArchived", uuid: PHOTO, stableUUID: PHOTO, newUUID: testUuid("version2") })

		// Both in one write, so the photo never goes missing.
		expect(listed()).toEqual([PHOTO])
		await waitFor(() => {
			expect(listed()).toEqual([testUuid("version2")])
		})
		expect(walks()).toBe(1)
	})

	it.each(["replace", "beside"] as const)(
		"a save made here (%s) whose echoes wait behind another change stays listed",
		async placement => {
			await mountRead()

			const saved = photoAt("version2", 0n)

			handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("phone", 1n) }))

			if (placement === "replace") {
				handleDriveEvent(driveEvent({ type: "fileArchived", uuid: PHOTO, stableUUID: PHOTO, newUUID: saved.uuid }))
			}

			handleDriveEvent(driveEvent({ type: "fileNew", file: saved }))
			splicePhotoSave(PHOTO, narrowItem(saved), placement)
			await drain()

			expect(listed().toSorted()).toEqual([...(placement === "replace" ? [] : [PHOTO]), saved.uuid, testUuid("phone")].toSorted())
			expect(isInvalidated()).toBe(false)
			expect(walks()).toBe(1)
		}
	)

	it("a photo whose removal waits is not put back by a change made from the grid", async () => {
		await mountRead()

		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("phone", 1n) }))
		handleDriveEvent(driveEvent({ type: "fileTrash", uuid: PHOTO, stableUUID: PHOTO, newUUID: undefined }))
		patchPhoto([root], narrowItem(mockFile(PHOTO, B, "renamed.jpg")))

		expect(listed()).toEqual([testUuid("phone")])
	})

	it("photos arriving during a walk join what it returns, once, and set off no other", async () => {
		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		mountListing()
		await waitFor(() => {
			expect(walks()).toBe(1)
		})

		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("both", 1n) }))
		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("late", 2n) }))
		// A directory the walk returned that holds no photo.
		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("newDir", -1n, "x.jpg", A) }))

		pending.resolve(tree(photoAt("both", 1n), mockFile(PHOTO, B)))
		await drain()

		expect(listed()).toEqual([testUuid("newDir"), PHOTO, testUuid("both"), testUuid("late")])
		expect(queryClient.getQueryData<PhotosListing>(photosListingQueryKey(root))?.folders).toEqual({ [A]: "Dir", [B]: "Dir/Dir" })
		expect(walks()).toBe(1)
	})

	it("a photo that arrives and leaves during the same walk doesn't come back with it", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()
		const after = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise).mockImplementationOnce(() => after.promise)
		invalidatePhotosListing(null)
		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("trashed", 1n) }))
		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("moved", 2n) }))
		handleDriveEvent(driveEvent({ type: "fileTrash", uuid: testUuid("trashed"), stableUUID: testUuid("trashed"), newUUID: undefined }))
		handleDriveEvent(driveEvent({ type: "fileMove", file: photoAt("moved", 2n, "photo.jpg", C) }))
		pending.resolve(tree(mockFile(PHOTO, B)))
		await waitFor(() => {
			expect(walks()).toBe(3)
		})

		expect(listed()).toEqual([PHOTO])

		after.resolve(tree(mockFile(PHOTO, B)))
		await drain()

		expect(walks()).toBe(3)
	})

	it("photos arriving outside the root during a walk set off no other", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)

		for (let i = 0; i < 5; i++) {
			handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt(`outside${String(i)}`, 1n, "x.jpg", C) }))
		}

		pending.resolve(tree(mockFile(PHOTO, B)))
		await drain()

		expect(isOutsidePhotosRoot.mock.calls).toEqual([[root, [C]]])
		expect(listed()).toEqual([PHOTO])
		expect(walks()).toBe(2)
		expect(isInvalidated()).toBe(false)
	})

	it.each([
		["an unknown directory", false],
		["one that can't be judged", true]
	])("a photo arriving in %s during a walk sets off one more", async (_, rejects) => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("late", 1n, "x.jpg", rejects ? C : testUuid("uncached")) }))

		if (rejects) {
			isOutsidePhotosRoot.mockRejectedValueOnce(new Error("no authenticated client"))
		}

		pending.resolve(tree(mockFile(PHOTO, B)))
		await drain()

		expect(isOutsidePhotosRoot).toHaveBeenCalledTimes(1)
		expect(walks()).toBe(3)
	})

	it("a stream of photos into a directory whose place is unknown costs one walk, which shows it is outside the root", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)

		const arrive = (label: string): void => {
			handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt(label, 1n, "x.jpg", testUuid("camera")) }))
		}

		arrive("first")
		await waitFor(() => {
			expect(walks()).toBe(2)
		})
		arrive("second")
		pending.resolve(tree(mockFile(PHOTO, B)))
		await drain()

		for (let i = 0; i < 5; i++) {
			arrive(`later${String(i)}`)
			await drain()
		}

		expect(walks()).toBe(2)
		expect(isOutsidePhotosRoot).toHaveBeenCalledTimes(1)
		expect(isInvalidated()).toBe(false)
	})

	it("one more when the first arrives during a walk, which may have read the tree before the directory was made", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("first", 1n, "x.jpg", testUuid("camera")) }))
		pending.resolve(tree(mockFile(PHOTO, B)))
		await drain()

		expect(walks()).toBe(3)

		await fire({ type: "fileNew", file: photoAt("second", 1n, "x.jpg", testUuid("camera")) })

		expect(walks()).toBe(3)
	})

	it("a directory once outside the root is asked about again after a move, a restore or a socket drop", async () => {
		const camera = testUuid("camera")
		const moves: (() => void)[] = [
			() => {
				handleDriveEvent(driveEvent({ type: "folderMove", dir: mockDir(camera, B) }))
			},
			() => {
				handleDriveEvent(driveEvent({ type: "folderRestore", dir: mockDir(camera, C) }))
			},
			markPhotosListingStale
		]

		await mountRead()

		for (const [index, move] of moves.entries()) {
			await fire({ type: "fileNew", file: photoAt(`before${String(index)}`, 1n, "x.jpg", camera) })

			const known = walks()

			await fire({ type: "fileNew", file: photoAt(`known${String(index)}`, 1n, "x.jpg", camera) })

			expect(walks()).toBe(known)

			move()
			await act(async () => {
				await queryClient.refetchQueries({ queryKey: photosListingQueryKey(root) })
			})
			await drain()

			const moved = walks()

			await fire({ type: "fileNew", file: photoAt(`after${String(index)}`, 1n, "x.jpg", camera) })

			expect(walks()).toBe(moved + 1)
		}
	})

	it("a directory outside the root stays known while files move or return elsewhere and directories are renamed", async () => {
		const arrive = (label: string): Promise<void> => fire({ type: "fileNew", file: photoAt(label, 1n, "x.jpg", testUuid("camera")) })

		await mountRead()
		await arrive("first")

		expect(walks()).toBe(2)

		for (const inner of [
			{ type: "fileMove", file: mockFile(UNLISTED, C) },
			{ type: "fileRestore", file: mockFile(UNLISTED, C) },
			{ type: "fileArchiveRestored", currentUuid: UNLISTED, file: mockFile(testUuid("restored"), C) },
			{ type: "folderMetadataChanged", uuid: C, meta: { type: "decoded", data: { name: "Renamed" } } }
		] satisfies DriveInner[]) {
			await fire(inner)
			await arrive(`after ${inner.type}`)

			expect(walks()).toBe(2)
		}
	})

	it("a photo arriving outside the root during a walk the socket dropped in walks again without asking", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("outside", 1n, "x.jpg", C) }))
		socketDropped()
		pending.resolve(tree(mockFile(PHOTO, B)))
		await drain()
		socketAuthenticated()

		expect(isOutsidePhotosRoot).not.toHaveBeenCalled()
		expect(walks()).toBe(3)
	})

	it("an arrival during a walk that fails is read by another", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("late", 1n) }))
		pending.reject(new Error("network"))
		await drain()

		expect(walks()).toBe(3)
	})
})

describe("photos listing rows", () => {
	const LIBRARY = Array.from({ length: 50 }, (_, i) => photoAt(`row${String(i)}`, BigInt(i)))

	beforeEach(async () => {
		listPhotosRecursive.mockImplementation(() => Promise.resolve(tree(...LIBRARY)))
		// Out of the window an earlier removal opened.
		await writesDuring(() => undefined)
	})

	it("keep their identity when others arrive or leave, and across an unchanged walk", async () => {
		await mountRead()

		const before = rows()

		await writesDuring(() => {
			handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("top", -1n) }))
		})

		const arrived = rows()

		expect(arrived).toHaveLength(51)
		expect(arrived.slice(1).every((photo, index) => photo === before[index])).toBe(true)

		await writesDuring(() => {
			handleDriveEvent(driveEvent({ type: "fileTrash", uuid: testUuid("top"), stableUUID: testUuid("top"), newUUID: undefined }))
		})

		expect(rows()).toHaveLength(50)
		expect(rows().every((photo, index) => photo === before[index])).toBe(true)

		await writesDuring(() => {
			handleDriveEvent(driveEvent({ type: "fileTrash", uuid: testUuid("row0"), stableUUID: testUuid("row0"), newUUID: undefined }))
		})

		expect(rows()).toHaveLength(49)
		expect(rows().every((photo, index) => photo === before[index + 1])).toBe(true)

		// row0 is back and row5 gone, in rows of the walk's own.
		listPhotosRecursive.mockImplementation(() =>
			Promise.resolve(structuredClone(tree(...LIBRARY.filter(file => file.uuid !== testUuid("row5")))))
		)
		invalidatePhotosListing(null)
		await drain()

		const walked = rows()

		expect(walked).toHaveLength(49)
		expect(walked.slice(1).every(photo => before.includes(photo))).toBe(true)

		const listing = queryClient.getQueryData(photosListingQueryKey(root))

		invalidatePhotosListing(null)
		await drain()

		expect(walks()).toBe(3)
		expect(queryClient.getQueryData(photosListingQueryKey(root))).toBe(listing)
	})

	it.each([
		["mounted", true],
		["unmounted", false]
	])("a bulk trash of a %s listing drops the first photo at once and the rest in one write", async (_, mounted) => {
		const view = await mountRead()

		if (!mounted) {
			view.unmount()
		}

		const writes = await writesDuring(() => {
			for (let i = 0; i < 40; i++) {
				const uuid = testUuid(`row${String(i)}`)

				handleDriveEvent(driveEvent({ type: "fileTrash", uuid, stableUUID: uuid, newUUID: undefined }))
			}

			expect(listed()).toHaveLength(49)
		})

		expect(writes).toBe(2)
		expect(listed()).toEqual(LIBRARY.slice(40).map(file => file.uuid))
		expect(isInvalidated()).toBe(false)
		expect(walks()).toBe(1)
	})

	it("a photo trashed just before a walk begins stays gone while it runs", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		await writesDuring(() => {
			for (const label of ["row0", "row1"]) {
				handleDriveEvent(driveEvent({ type: "fileTrash", uuid: testUuid(label), stableUUID: testUuid(label), newUUID: undefined }))
			}

			invalidatePhotosListing(null)
		})

		expect(listed()).toEqual(LIBRARY.slice(2).map(file => file.uuid))

		pending.resolve(tree(...LIBRARY.slice(2)))
		await drain()

		expect(walks()).toBe(2)
	})

	it("a photo that arrived just before a walk and is trashed during it never shows", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementation(() => pending.promise)
		await writesDuring(() => {
			handleDriveEvent(driveEvent({ type: "fileNew", file: photoAt("gone", -1n) }))
			void queryClient.refetchQueries({ queryKey: photosListingQueryKey(root) })
			handleDriveEvent(driveEvent({ type: "fileTrash", uuid: testUuid("gone"), stableUUID: testUuid("gone"), newUUID: undefined }))
		})

		expect(listed()).not.toContain(testUuid("gone"))

		pending.resolve(tree(...LIBRARY))
		await drain()

		expect(listed()).toHaveLength(50)
	})
})

describe("photos listing renames", () => {
	const BURST = [photoAtName("one", "IMG_1.jpg"), photoAtName("two", "IMG_2.jpg"), photoAtName("three", "IMG_3.jpg")]

	function photoAtName(label: string, name: string): File {
		return mockFile(testUuid(label), B, name)
	}

	function rename(uuid: UuidStr, name: string, mime = "image/jpeg"): DriveInner {
		return {
			type: "fileMetadataChanged",
			uuid,
			metadata: { type: "decoded", data: { name, mime, modified: 1_700_000_000_000n, size: 1_024n, key: "k", version: 2 } }
		}
	}

	function names(): (string | undefined)[] {
		return (
			queryClient.getQueryData<PhotosListing>(photosListingQueryKey(root))?.photos.map(photo => photo.data.decryptedMeta?.name) ?? []
		)
	}

	beforeEach(() => {
		listPhotosRecursive.mockImplementation(() => Promise.resolve(tree(...BURST)))
	})

	it("a listed photo renamed elsewhere takes its new name, and its new place among equal capture times, without a walk", async () => {
		await mountRead()

		await fire(rename(testUuid("one"), "IMG_9.jpg"))

		expect(names()).toEqual(["IMG_2.jpg", "IMG_3.jpg", "IMG_9.jpg"])
		expect(walks()).toBe(1)
		expect(isInvalidated()).toBe(false)
	})

	it("a burst of renames shows the first at once and lands the others together", async () => {
		await mountRead()
		// Changes made before this test wait no longer.
		await writesDuring(() => undefined)

		const writes = await writesDuring(() => {
			handleDriveEvent(driveEvent(rename(testUuid("one"), "IMG_4.jpg")))

			expect(names()).toEqual(["IMG_2.jpg", "IMG_3.jpg", "IMG_4.jpg"])

			handleDriveEvent(driveEvent(rename(testUuid("two"), "IMG_5.jpg")))
			handleDriveEvent(driveEvent(rename(testUuid("three"), "three.txt", "text/plain")))
			handleDriveEvent(driveEvent(rename(testUuid("one"), "IMG_9.jpg")))
		})

		expect(names()).toEqual(["IMG_5.jpg", "IMG_9.jpg"])
		expect(writes).toBe(2)
		expect(walks()).toBe(1)
	})

	it("a photo renamed right after it arrived lands under its new name", async () => {
		await mountRead()

		handleDriveEvent(driveEvent({ type: "fileNew", file: photoAtName("four", "IMG_4.jpg") }))
		handleDriveEvent(driveEvent(rename(testUuid("four"), "IMG_0.jpg")))
		await waitFor(() => {
			expect(names()).toEqual(["IMG_0.jpg", "IMG_1.jpg", "IMG_2.jpg", "IMG_3.jpg"])
		})

		expect(walks()).toBe(1)
	})

	it("a rename still waiting keeps a change made from the grid meanwhile", async () => {
		await mountRead()

		handleDriveEvent(driveEvent(rename(testUuid("one"), "IMG_4.jpg")))
		handleDriveEvent(driveEvent(rename(testUuid("two"), "IMG_5.jpg")))
		photosListingsUpdate([root], new Set([testUuid("two")]), prev =>
			prev.map(photo => (photo.data.uuid === testUuid("two") ? { ...photo, data: { ...photo.data, favorited: true } } : photo))
		)
		await new Promise(resolve => setTimeout(resolve, 300))

		expect(rows().map(photo => [photo.data.decryptedMeta?.name, photo.data.favorited])).toEqual([
			["IMG_3.jpg", false],
			["IMG_4.jpg", false],
			["IMG_5.jpg", true]
		])
	})

	it("a rename from the grid moves the row at once, and its echo changes and walks nothing", async () => {
		await mountRead()

		const renamed = photoAtName("one", "IMG_9.jpg")

		patchPhoto([root], narrowItem(renamed))

		expect(names()).toEqual(["IMG_2.jpg", "IMG_3.jpg", "IMG_9.jpg"])

		const before = queryClient.getQueryData(photosListingQueryKey(root))

		await fire(rename(testUuid("one"), "IMG_9.jpg"))

		expect(queryClient.getQueryData(photosListingQueryKey(root))).toBe(before)
		expect(walks()).toBe(1)
	})

	it("a listed photo renamed to something else leaves the listing, mounted or not", async () => {
		const view = await mountRead()

		await fire(rename(testUuid("one"), "one.txt", "text/plain"))

		expect(names()).toEqual(["IMG_2.jpg", "IMG_3.jpg"])

		view.unmount()
		await fire(rename(testUuid("two"), "two.txt", "text/plain"))
		await waitFor(() => {
			expect(names()).toEqual(["IMG_3.jpg"])
		})

		expect(isInvalidated()).toBe(false)
		expect(walks()).toBe(1)
	})

	it("an unlisted file renamed to something that is no photo walks nothing", async () => {
		await mountRead()

		await fire(rename(UNLISTED, "notes.txt", "text/plain"))

		expect(walks()).toBe(1)
		expect(isInvalidated()).toBe(false)
	})

	it("a rename without readable metadata, one during a walk and one of a stale listing walk", async () => {
		const view = await mountRead()

		await fire({ type: "fileMetadataChanged", uuid: testUuid("one"), metadata: { type: "encrypted", data: "x" } })

		expect(walks()).toBe(2)

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		handleDriveEvent(driveEvent(rename(testUuid("one"), "IMG_9.jpg")))
		pending.resolve(tree(...BURST))
		await drain()

		expect(walks()).toBe(4)

		view.unmount()
		markPhotosListingStale()
		await fire(rename(UNLISTED, "notes.txt", "text/plain"))

		expect(isInvalidated()).toBe(true)
	})

	it("a photo listed under one root and renamed to another photo name walks no other root", async () => {
		const other = testUuid(`other${String(rootCounter)}`)

		cacheDirs([mockDir(other, DRIVE_ROOT)])
		listPhotosRecursive.mockImplementation(rootUuid => Promise.resolve(rootUuid === root ? tree(...BURST) : { dirs: [], files: [] }))
		await mountRead()
		await act(async () => {
			await queryClient.query(photosListingQueryOptions(other))
		})

		expect(walks()).toBe(2)

		await fire(rename(testUuid("one"), "IMG_9.jpg"))

		expect(queryClient.getQueryState(photosListingQueryKey(other))?.isInvalidated).toBe(false)
		expect(walks()).toBe(2)
	})
})

describe("photos listing and a trashed directory above the root", () => {
	const MEDIA = testUuid("media")

	beforeEach(() => {
		cacheDirs([mockDir(MEDIA, DRIVE_ROOT), mockDir(root, MEDIA)])
		isOutsidePhotosRoot.mockImplementation((rootUuid, dirUuids, trashedUuid) =>
			Promise.resolve(isOutsideRoot(dirUuids, rootUuid, DRIVE_ROOT, trashedUuid))
		)
	})

	it("walks, telling the walk which directory was trashed", async () => {
		await mountRead()

		await fire({ type: "folderTrash", parent: DRIVE_ROOT, uuid: MEDIA })

		expect(listPhotosRecursive.mock.calls).toEqual([[root], [root, [MEDIA]]])

		// That walk settled it: the next one is a plain one.
		invalidatePhotosListing(null)
		await drain()

		expect(listPhotosRecursive.mock.calls.at(-1)).toEqual([root])
	})

	it("a sibling trashed walks nothing, known chain or not of the trashed directory itself", async () => {
		await mountRead()

		await fire({ type: "folderTrash", parent: DRIVE_ROOT, uuid: testUuid("sibling") })
		await fire({ type: "folderTrash", parent: MEDIA, uuid: testUuid("nested-sibling") })

		expect(walks()).toBe(1)
	})

	it("a root whose chain is unknown walks (fails open)", async () => {
		await mountRead()
		clearDirectoryCache()

		await fire({ type: "folderTrash", parent: DRIVE_ROOT, uuid: testUuid("sibling") })

		expect(walks()).toBe(2)
	})

	it("one trashed during a walk is told to the walk after it, also when a walk began while it was looked up", async () => {
		await mountRead()

		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listPhotosRecursive.mockImplementationOnce(() => pending.promise)
		invalidatePhotosListing(null)
		handleDriveEvent(driveEvent({ type: "folderTrash", parent: DRIVE_ROOT, uuid: MEDIA }))
		pending.resolve({ dirs: [], files: [mockFile(PHOTO, B)] })
		await drain()

		expect(listPhotosRecursive.mock.calls).toEqual([[root], [root], [root, [MEDIA]]])

		handleDriveEvent(driveEvent({ type: "folderTrash", parent: DRIVE_ROOT, uuid: MEDIA }))
		invalidatePhotosListing(null)
		await drain()

		expect(listPhotosRecursive.mock.calls.at(-1)).toEqual([root, [MEDIA]])
	})
})

describe("photos listing and content verdicts", () => {
	it("shows a transport stream once a verdict says so, and hides an audio-only video, with no walk", async () => {
		const STREAM = testUuid("stream")
		const VOICE = testUuid("voice")

		listPhotosRecursive.mockImplementation(() =>
			Promise.resolve({
				dirs: [],
				files: [mockFile(PHOTO, B), mockFile(STREAM, B, "clip.ts", 40n * 1024n * 1024n), mockFile(VOICE, B, "voice.webm")]
			})
		)

		const view = await mountRead()
		const shown = (): string[] => {
			const timeline = view.result.current.timeline

			return (timeline.status === "success" ? timeline.listing.photos : []).map(photo => photo.data.uuid)
		}

		shownReads.count = 0

		expect(shown()).toEqual(expect.arrayContaining([PHOTO, VOICE]))
		expect(shown()).not.toContain(STREAM)

		act(() => {
			recordFileKindVerdict(STREAM, "transportStream")
			recordFileKindVerdict(VOICE, "audio")
		})

		await waitFor(() => {
			expect(shown()).toContain(STREAM)
		})
		expect(shown()).not.toContain(VOICE)
		expect(walks()).toBe(1)
		// Both verdicts, one pass over the three listed files.
		expect(shownReads.count).toBe(3)

		// A verdict about a file the listing does not watch reads nothing again.
		shownReads.count = 0
		act(() => {
			recordFileKindVerdict(testUuid("elsewhere"), "audio")
			recordFileKindVerdict(PHOTO, "video")
		})
		await drain()
		expect(shownReads.count).toBe(0)

		act(() => {
			resetFileKindVerdicts()
		})
	})
})
