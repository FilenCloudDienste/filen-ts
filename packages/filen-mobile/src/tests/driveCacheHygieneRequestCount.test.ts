// Drive cache hygiene against a REAL QueryClient and the real listing helpers, socket create batcher,
// Recents deferral and drive socket handler: counts listing writes, camera-upload config reads and
// SDK listing calls for a copy-sized storm of create echoes, and checks the Photos gap when a directory
// leaves the camera-upload tree. The SDK boundary is spied; nothing in here may fetch.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const h = vi.hoisted(() => {
	type Item = { type: string; data: { uuid: string; parent: string | null; decryptedMeta: { name: string } | null } }

	return {
		sdk: {
			listDir: vi.fn(),
			listRecents: vi.fn(),
			listDirRecursive: vi.fn()
		},
		getConfig: vi.fn(),
		markDirectorySizesStale: vi.fn(),
		fakeCache: {
			rootUuid: "root" as string | null,
			uuidToAnyDriveItem: new Map<string, Item>(),
			fileUuidToNormalFile: new Map<string, Item["data"]>(),
			directoryUuidToAnyNormalDir: new Map<string, { tag: string; inner: [Item["data"]] }>(),
			cacheDriveItem(item: Item) {
				this.uuidToAnyDriveItem.set(item.data.uuid, item)

				if (item.type === "directory") {
					this.directoryUuidToAnyNormalDir.set(item.data.uuid, { tag: "Dir", inner: [item.data] })
				} else {
					this.fileUuidToNormalFile.set(item.data.uuid, item.data)
				}
			},
			cacheDriveItemReference(item: Item) {
				this.uuidToAnyDriveItem.set(item.data.uuid, item)
			},
			getNormalDir(uuid: string) {
				const dir = this.directoryUuidToAnyNormalDir.get(uuid)

				return dir && dir.tag === "Dir" ? dir.inner[0] : undefined
			},
			cacheNewFile(file: Item["data"], item: Item) {
				this.uuidToAnyDriveItem.set(file.uuid, item)
				this.fileUuidToNormalFile.set(file.uuid, file)
			},
			cacheNewNormalDir(dir: Item["data"], item: Item) {
				this.uuidToAnyDriveItem.set(dir.uuid, item)
				this.directoryUuidToAnyNormalDir.set(dir.uuid, { tag: "Dir", inner: [dir] })
			},
			forgetItem(uuid: string) {
				this.uuidToAnyDriveItem.delete(uuid)
				this.fileUuidToNormalFile.delete(uuid)
				this.directoryUuidToAnyNormalDir.delete(uuid)
			}
		}
	}
})

vi.mock("expo-router", () => ({ useLocalSearchParams: vi.fn(), useNavigation: vi.fn() }))

vi.mock("@filen/sdk-rs", async () => ({
	...(await import("@/tests/mocks/sdkRs")),
	ErrorKind: {}
}))

vi.mock("@/lib/auth", () => ({ default: { getSdkClients: async () => ({ authedSdkClient: h.sdk }) } }))
vi.mock("@/lib/cache", () => ({ default: h.fakeCache }))
vi.mock("@/features/cameraUpload/cameraUpload", () => ({ default: { getConfig: h.getConfig } }))
vi.mock("@/features/cameraUpload/remoteListing", () => ({ listCameraUploadRemote: vi.fn(), remoteWalkDropsEntries: vi.fn() }))
vi.mock("@/features/offline/offline", () => ({ default: {} }))
vi.mock("@/features/drive/utils", () => ({ linkPasswordState: vi.fn() }))
vi.mock("@/features/drive/queries/useDirectorySize.query", () => ({ markDirectorySizesStale: h.markDirectorySizesStale }))
vi.mock("@/lib/sdkErrors", () => ({ unwrapSdkError: vi.fn() }))
vi.mock("@/hooks/useDrivePath", () => ({
	DRIVE_PATH_TYPES: ["drive", "sharedIn", "recents", "favorites", "trash", "sharedOut", "offline", "links", "photos", "linked"]
}))

// Raw socket payloads here are already item-shaped: `{ uuid, parent, name }`.
vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapParentUuid: (parent: unknown) => (typeof parent === "string" ? parent : null),
	unwrapFileMeta: (file: unknown) => file,
	unwrapDirMeta: (dir: unknown) => dir,
	unwrappedFileIntoDriveItem: (file: { uuid: string; parent: string; name: string }) => ({
		type: "file",
		data: { uuid: file.uuid, parent: file.parent, decryptedMeta: { name: file.name } }
	}),
	unwrappedDirIntoDriveItem: (dir: { uuid: string; parent: string; name: string }) => ({
		type: "directory",
		data: { uuid: dir.uuid, parent: dir.parent, decryptedMeta: { name: dir.name } }
	})
}))

// The real TanStack client, minus the SQLite persister; queryUpdater.set is spied to count writes.
vi.mock("@/queries/client", async () => {
	const { QueryClient } = await import("@tanstack/react-query")

	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	const set = vi.fn((queryKey: unknown[], data: unknown) => queryClient.setQueryData(queryKey, data))

	return {
		default: queryClient,
		queryClient,
		queryUpdater: {
			get: (queryKey: unknown[]) => queryClient.getQueryData(queryKey),
			set
		},
		preserveArrayIdentity: <T>(prev: T[], next: T[]): T[] =>
			prev.length === next.length && prev.every((item, i) => item === next[i]) ? prev : next
	}
})

import { queryClient, queryUpdater } from "@/queries/client"
import {
	driveItemsQueryKey,
	driveItemsQueryRefetchAfterSocketGap,
	driveItemsQueryRemoveDirectoryFromPhotos,
	driveItemsQueryUpdateForNormalParent,
	driveItemsQueryUpdateForRecents,
	driveItemsQueryUpsertManyForNormalParent
} from "@/features/drive/queries/useDriveItems.query"
import socketCreateBatcher, { PHOTOS_RECENTS_FLUSH_MS } from "@/features/drive/socketCreateBatcher"
import copyActivity from "@/features/drive/copyActivity"
import { handleDriveEvent, type DriveSocketEvent } from "@/features/drive/socketHandlers"
import type { DriveItem } from "@/types"

const CAMERA_ROOT = "camroot"

type Params = Parameters<typeof driveItemsQueryKey>[0]

const driveKey = (uuid: string | null) => driveItemsQueryKey({ path: { type: "drive", uuid } } as Params)
const recentsKey = driveItemsQueryKey({ path: { type: "recents", uuid: null } } as Params)
const photosKey = driveItemsQueryKey({ path: { type: "photos", uuid: CAMERA_ROOT } } as Params)

function file(uuid: string, parent: string, name = uuid): DriveItem {
	return { type: "file", data: { uuid, parent, decryptedMeta: { name } } } as unknown as DriveItem
}

function event(tag: string, inner: unknown): DriveSocketEvent {
	return { tag: "Drive", inner: [{ inner: { tag, inner: [inner] } }] } as unknown as DriveSocketEvent
}

function listing(key: unknown[]): DriveItem[] | undefined {
	return queryClient.getQueryData<DriveItem[]>(key)
}

function writesTo(key: unknown[]): number {
	const hash = JSON.stringify(key)

	return vi.mocked(queryUpdater.set).mock.calls.filter(call => JSON.stringify(call[0]) === hash).length
}

function allWrites(): number {
	return vi.mocked(queryUpdater.set).mock.calls.length
}

// Lets the batch timers fire and the one camera-upload config read settle.
async function flushWindow(): Promise<void> {
	await vi.advanceTimersByTimeAsync(PHOTOS_RECENTS_FLUSH_MS)
	await vi.advanceTimersByTimeAsync(0)
}

function seedCacheDir(uuid: string, parent: string, tag = "Dir"): void {
	h.fakeCache.directoryUuidToAnyNormalDir.set(uuid, {
		tag,
		inner: [{ uuid, parent, decryptedMeta: { name: uuid } }]
	})
}

beforeEach(() => {
	vi.useFakeTimers()
	queryClient.clear()
	vi.mocked(queryUpdater.set).mockClear()
	h.getConfig.mockReset().mockResolvedValue({ enabled: true, remoteDir: { inner: [{ uuid: CAMERA_ROOT }] } })
	h.markDirectorySizesStale.mockClear()
	h.sdk.listDir.mockClear()
	h.sdk.listRecents.mockClear()
	h.sdk.listDirRecursive.mockClear()
	h.fakeCache.uuidToAnyDriveItem.clear()
	h.fakeCache.fileUuidToNormalFile.clear()
	h.fakeCache.directoryUuidToAnyNormalDir.clear()
	h.fakeCache.rootUuid = "root"

	while (copyActivity.isActive()) {
		copyActivity.end()
	}
})

afterEach(() => {
	socketCreateBatcher.flushNow()
	vi.useRealTimers()
})

describe("socket create storm (a copy of 40 directories × 25 files plus 5k top-level files)", () => {
	function replayStorm(): void {
		for (let d = 0; d < 40; d++) {
			void handleDriveEvent({ event: event("FolderSubCreated", { dir: { uuid: `d${d}`, parent: "dest", name: `dir ${d}` } }) })

			for (let f = 0; f < 25; f++) {
				void handleDriveEvent({ event: event("FileNew", { file: { uuid: `d${d}f${f}`, parent: `d${d}`, name: `f${f}` } }) })
			}
		}

		for (let f = 0; f < 5000; f++) {
			void handleDriveEvent({ event: event("FileNew", { file: { uuid: `top${f}`, parent: "dest", name: `top ${f}` } }) })
		}
	}

	it("writes each read listing once per window, creates no listing, fetches nothing", async () => {
		queryClient.setQueryData(driveKey("dest"), [file("existing", "dest")])
		queryClient.setQueryData(recentsKey, [])

		replayStorm()

		// Nothing is written until the window closes.
		expect(allWrites()).toBe(0)

		await flushWindow()

		expect(writesTo(driveKey("dest"))).toBe(1)
		expect(writesTo(recentsKey)).toBe(1)
		// The 40 new directories were never read: no listing appears for them.
		for (let d = 0; d < 40; d++) {
			expect(listing(driveKey(`d${d}`))).toBeUndefined()
		}
		// Photos was never read either.
		expect(listing(photosKey)).toBeUndefined()
		expect(allWrites()).toBe(2)
		expect(listing(driveKey("dest"))).toHaveLength(1 + 40 + 5000)
		// What the server lists there.
		expect(listing(recentsKey)).toHaveLength(100)
		expect(h.getConfig).toHaveBeenCalledTimes(1)
		expect(h.markDirectorySizesStale).toHaveBeenCalledTimes(1)
		expect(h.sdk.listDir).not.toHaveBeenCalled()
		expect(h.sdk.listRecents).not.toHaveBeenCalled()
		expect(h.sdk.listDirRecursive).not.toHaveBeenCalled()
	})

	it("while a copy runs: Recents is not patched but invalidated once at the end; files under unread listings stay out of memory", async () => {
		queryClient.setQueryData(driveKey("dest"), [])
		queryClient.setQueryData(recentsKey, [])

		const invalidate = vi.spyOn(queryClient, "invalidateQueries")

		copyActivity.begin()
		replayStorm()
		await flushWindow()

		expect(writesTo(recentsKey)).toBe(0)
		expect(invalidate).not.toHaveBeenCalled()
		// Directories are always kept (navigation, ancestry walks); files only under a read listing.
		expect(h.fakeCache.directoryUuidToAnyNormalDir.has("d7")).toBe(true)
		expect(h.fakeCache.fileUuidToNormalFile.has("d7f3")).toBe(false)
		expect(h.fakeCache.fileUuidToNormalFile.has("top42")).toBe(true)

		copyActivity.end()

		expect(invalidate).toHaveBeenCalledExactlyOnceWith({ queryKey: recentsKey, exact: true, refetchType: "active" })
		expect(h.sdk.listRecents).not.toHaveBeenCalled()

		invalidate.mockRestore()
	})

	it("windows apart, each flush writes once more", async () => {
		queryClient.setQueryData(driveKey("dest"), [])

		void handleDriveEvent({ event: event("FileNew", { file: { uuid: "a", parent: "dest", name: "a" } }) })
		await flushWindow()
		void handleDriveEvent({ event: event("FileNew", { file: { uuid: "b", parent: "dest", name: "b" } }) })
		await flushWindow()

		expect(writesTo(driveKey("dest"))).toBe(2)
		expect(h.getConfig).toHaveBeenCalledTimes(2)
	})

	it("a trash arriving inside the window lands after the create it follows", async () => {
		queryClient.setQueryData(driveKey("dest"), [])

		await handleDriveEvent({ event: event("FileNew", { file: { uuid: "doomed", parent: "dest", name: "doomed" } }) })
		await handleDriveEvent({ event: event("FileTrash", { uuid: "doomed" }) })
		await flushWindow()

		expect(listing(driveKey("dest"))).toEqual([])
	})

	it("new files under the camera-upload root reach a read Photos grid in one write", async () => {
		seedCacheDir("album", CAMERA_ROOT)
		queryClient.setQueryData(photosKey, [])

		for (let f = 0; f < 50; f++) {
			void handleDriveEvent({ event: event("FileNew", { file: { uuid: `p${f}`, parent: "album", name: `p${f}` } }) })
		}

		void handleDriveEvent({ event: event("FileNew", { file: { uuid: "elsewhere", parent: "unrelated", name: "x" } }) })
		await flushWindow()

		expect(writesTo(photosKey)).toBe(1)
		expect(listing(photosKey)).toHaveLength(50)
		expect(h.getConfig).toHaveBeenCalledTimes(1)
	})

	it("while a copy runs, a file under an unread listing that reaches Photos is cached, so a later trash finds it", async () => {
		seedCacheDir("album", CAMERA_ROOT)
		queryClient.setQueryData(photosKey, [])

		copyActivity.begin()
		void handleDriveEvent({ event: event("FileNew", { file: { uuid: "copied", parent: "album", name: "copied" } }) })
		await flushWindow()

		expect(listing(photosKey)).toHaveLength(1)
		expect(h.fakeCache.fileUuidToNormalFile.has("copied")).toBe(true)

		copyActivity.end()

		await handleDriveEvent({ event: event("FileTrash", { uuid: "copied" }) })
		await vi.advanceTimersByTimeAsync(0)

		expect(listing(photosKey)).toEqual([])
	})

	it("discard drops what is queued: nothing is written once the window closes", async () => {
		queryClient.setQueryData(driveKey("dest"), [])
		queryClient.setQueryData(photosKey, [])
		seedCacheDir("album", CAMERA_ROOT)

		void handleDriveEvent({ event: event("FileNew", { file: { uuid: "late", parent: "dest", name: "late" } }) })
		void handleDriveEvent({ event: event("FileNew", { file: { uuid: "late-photo", parent: "album", name: "late-photo" } }) })

		socketCreateBatcher.discard()
		await flushWindow()
		socketCreateBatcher.flushNow()

		expect(allWrites()).toBe(0)
		expect(h.fakeCache.uuidToAnyDriveItem.has("late")).toBe(false)
		expect(h.getConfig).not.toHaveBeenCalled()
	})
})

describe("local writes patch only read listings", () => {
	it("an upload or new directory into a directory nobody has read leaves it unread", () => {
		driveItemsQueryUpdateForNormalParent({ parentUuid: "unread", updater: prev => [...prev, file("new", "unread")] })

		expect(queryClient.getQueryCache().find({ queryKey: driveKey("unread"), exact: true })).toBeUndefined()
		expect(allWrites()).toBe(0)
	})

	it("the same write into a read directory patches it", () => {
		queryClient.setQueryData(driveKey("read"), [])

		driveItemsQueryUpdateForNormalParent({ parentUuid: "read", updater: prev => [...prev, file("new", "read")] })

		expect(listing(driveKey("read"))).toHaveLength(1)
	})
})

describe("Photos: a directory leaving the camera-upload tree", () => {
	beforeEach(() => {
		// camroot ─ a ─ b, camroot ─ c, and "outside" directly under the drive root. Like production, the
		// directory map holds no entry for the drive root itself.
		seedCacheDir(CAMERA_ROOT, "root")
		seedCacheDir("a", CAMERA_ROOT)
		seedCacheDir("b", "a")
		seedCacheDir("c", CAMERA_ROOT)
		seedCacheDir("outside", "root")
		queryClient.setQueryData(photosKey, [file("in-a", "a"), file("in-b", "b"), file("in-c", "c"), file("orphan", "uncached")])
	})

	function photoUuids(): string[] {
		return (listing(photosKey) ?? []).map(item => item.data.uuid)
	}

	it("trashing a directory drops every photo under it, keeps the rest", async () => {
		await handleDriveEvent({ event: event("FolderTrash", { uuid: "a", parent: CAMERA_ROOT }) })
		await vi.advanceTimersByTimeAsync(0)

		expect(photoUuids()).toEqual(["in-c", "orphan"])
	})

	it("permanently deleting a directory drops them too", async () => {
		await handleDriveEvent({ event: event("FolderDeletedPermanent", { uuid: "c" }) })
		await vi.advanceTimersByTimeAsync(0)

		expect(photoUuids()).toEqual(["in-a", "in-b", "orphan"])
	})

	it("moving a directory outside the tree drops them; within the tree or to an uncached place keeps them", async () => {
		driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: "b", newParentUuid: "c", previousParentUuid: "a" })
		await vi.advanceTimersByTimeAsync(0)
		driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: "b", newParentUuid: "somewhere-uncached", previousParentUuid: "a" })
		await vi.advanceTimersByTimeAsync(0)

		expect(photoUuids()).toEqual(["in-a", "in-b", "in-c", "orphan"])

		driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: "a", newParentUuid: "outside", previousParentUuid: CAMERA_ROOT })
		await vi.advanceTimersByTimeAsync(0)

		expect(photoUuids()).toEqual(["in-c", "orphan"])
	})

	it("moving a directory straight into the drive root drops its photos", async () => {
		driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: "a", newParentUuid: "root", previousParentUuid: CAMERA_ROOT })
		await vi.advanceTimersByTimeAsync(0)

		expect(photoUuids()).toEqual(["in-c", "orphan"])
	})

	it("a move whose previous parent isn't known still drops them, by the ancestor walk", async () => {
		driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: "a", newParentUuid: "outside", previousParentUuid: null })
		await vi.advanceTimersByTimeAsync(0)

		expect(photoUuids()).toEqual(["in-c", "orphan"])
	})

	it("a remote move out of the tree (socket FolderMove) drops them too", async () => {
		await handleDriveEvent({ event: event("FolderMove", { dir: { uuid: "c", parent: "root", name: "c" } }) })
		await vi.advanceTimersByTimeAsync(0)

		expect(photoUuids()).toEqual(["in-a", "in-b", "orphan"])
	})

	it("moving the camera-upload root itself keeps every photo, whether or not its previous parent is known", async () => {
		driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: CAMERA_ROOT, newParentUuid: "outside", previousParentUuid: "root" })
		await vi.advanceTimersByTimeAsync(0)
		driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: CAMERA_ROOT, newParentUuid: "outside" })
		await vi.advanceTimersByTimeAsync(0)

		expect(photoUuids()).toEqual(["in-a", "in-b", "in-c", "orphan"])
	})

	describe("a directory holding the camera-upload root", () => {
		// root ─ parent ─ camroot, the camera-upload root picked one level down, and "archive" under the root.
		beforeEach(() => {
			seedCacheDir("parent", "root")
			seedCacheDir(CAMERA_ROOT, "parent")
			seedCacheDir("archive", "root")
		})

		it("moved here keeps every photo: the camera-upload root went along", async () => {
			// driveDirectory.move re-caches the directory under its new parent before this runs.
			seedCacheDir("parent", "archive")

			driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: "parent", newParentUuid: "archive", previousParentUuid: "root" })
			await vi.advanceTimersByTimeAsync(0)
			driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: "parent", newParentUuid: "archive", previousParentUuid: null })
			await vi.advanceTimersByTimeAsync(0)

			expect(photoUuids()).toEqual(["in-a", "in-b", "in-c", "orphan"])
		})

		it("moved remotely (socket FolderMove) keeps every photo", async () => {
			await handleDriveEvent({ event: event("FolderMove", { dir: { uuid: "parent", parent: "archive", name: "parent" } }) })
			await vi.advanceTimersByTimeAsync(0)

			expect(photoUuids()).toEqual(["in-a", "in-b", "in-c", "orphan"])
		})
	})

	describe("cost: a move reads the grid's rows only when it can take photos out of the tree", () => {
		let rowReads = 0

		// Swaps the grid's rows for ones that count reads of their data: the scan reads each row, nothing else
		// in these paths does. A write replaces them with plain copies (structural sharing), so a test swaps
		// again after one.
		function countRowReads(): void {
			const rows = (listing(photosKey) ?? []).map(row => {
				const data = row.data

				return Object.defineProperty({ type: row.type }, "data", {
					enumerable: true,
					get: () => {
						rowReads++

						return data
					}
				}) as DriveItem
			})

			queryClient.removeQueries({ queryKey: photosKey })
			queryClient.setQueryData(photosKey, rows)
			rowReads = 0
		}

		beforeEach(countRowReads)

		it("a move outside the tree, into the drive root or to another outside directory, reads none", async () => {
			seedCacheDir("docs", "root")

			driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: "docs", newParentUuid: "outside", previousParentUuid: "root" })
			await vi.advanceTimersByTimeAsync(0)
			driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: "outside", newParentUuid: "root", previousParentUuid: "root" })
			await vi.advanceTimersByTimeAsync(0)

			expect(rowReads).toBe(0)
			expect(photoUuids()).toEqual(["in-a", "in-b", "in-c", "orphan"])
		})

		it("a local move out of the tree scans once; its socket echo reads none", async () => {
			// driveDirectory.move re-caches the directory under its new parent, then asks Photos.
			seedCacheDir("a", "outside")

			driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: "a", newParentUuid: "outside", previousParentUuid: CAMERA_ROOT })
			await vi.advanceTimersByTimeAsync(0)

			expect(rowReads).toBeGreaterThan(0)

			countRowReads()

			await handleDriveEvent({ event: event("FolderMove", { dir: { uuid: "a", parent: "outside", name: "a" } }) })
			await vi.advanceTimersByTimeAsync(0)

			expect(rowReads).toBe(0)
			expect(photoUuids()).toEqual(["in-c", "orphan"])
		})
	})

	it("a Photos grid nobody has read is left alone", async () => {
		queryClient.removeQueries({ queryKey: photosKey })

		driveItemsQueryRemoveDirectoryFromPhotos({ dirUuid: "a" })
		await vi.advanceTimersByTimeAsync(0)

		expect(listing(photosKey)).toBeUndefined()
		expect(allWrites()).toBe(0)
	})
})

describe("after a copy outran the socket", () => {
	function invalidated(key: unknown[]): boolean | undefined {
		return queryClient.getQueryState(key)?.isInvalidated
	}

	it("marks the destination listing and, for a destination in the camera-upload tree, Photos stale; fetches nothing unmounted", async () => {
		seedCacheDir("album", CAMERA_ROOT)
		queryClient.setQueryData(driveKey("album"), [])
		queryClient.setQueryData(driveKey("other"), [])
		queryClient.setQueryData(photosKey, [])

		driveItemsQueryRefetchAfterSocketGap("album")
		await vi.advanceTimersByTimeAsync(0)

		expect(invalidated(driveKey("album"))).toBe(true)
		expect(invalidated(photosKey)).toBe(true)
		expect(invalidated(driveKey("other"))).toBe(false)
		expect(h.sdk.listDir).not.toHaveBeenCalled()
		expect(h.sdk.listDirRecursive).not.toHaveBeenCalled()
	})

	it("a destination outside the camera-upload tree leaves Photos alone", async () => {
		seedCacheDir("docs", "root", "Dir")
		seedCacheDir("root", "", "Root")
		queryClient.setQueryData(driveKey("docs"), [])
		queryClient.setQueryData(photosKey, [])

		driveItemsQueryRefetchAfterSocketGap("docs")
		await vi.advanceTimersByTimeAsync(0)

		expect(invalidated(driveKey("docs"))).toBe(true)
		expect(invalidated(photosKey)).toBe(false)
	})

	it("the root destination covers both root keys", async () => {
		queryClient.setQueryData(driveKey(null), [])
		queryClient.setQueryData(driveKey("root"), [])

		driveItemsQueryRefetchAfterSocketGap(null)
		await vi.advanceTimersByTimeAsync(0)

		expect(invalidated(driveKey(null))).toBe(true)
		expect(invalidated(driveKey("root"))).toBe(true)
	})
})

describe("a create inside a directory browsed from Favorites or Links", () => {
	const favoritesKey = (uuid: string | null) => driveItemsQueryKey({ path: { type: "favorites", uuid } } as Params)
	const linksKey = (uuid: string | null) => driveItemsQueryKey({ path: { type: "links", uuid } } as Params)

	it("lands in every read listing of that directory, never in the virtual roots", () => {
		queryClient.setQueryData(favoritesKey("fav-dir"), [])
		queryClient.setQueryData(linksKey("fav-dir"), [])
		queryClient.setQueryData(favoritesKey(null), [])
		queryClient.setQueryData(linksKey(null), [])

		driveItemsQueryUpdateForNormalParent({ parentUuid: "fav-dir", updater: prev => [...prev, file("new", "fav-dir")] })

		expect(listing(favoritesKey("fav-dir"))?.map(item => item.data.uuid)).toEqual(["new"])
		expect(listing(linksKey("fav-dir"))?.map(item => item.data.uuid)).toEqual(["new"])
		expect(listing(favoritesKey(null))).toEqual([])
		expect(listing(linksKey(null))).toEqual([])
		expect(listing(driveKey("fav-dir"))).toBeUndefined()
	})

	it("a create at the drive root leaves the Favorites and Links roots alone", () => {
		queryClient.setQueryData(driveKey(null), [])
		queryClient.setQueryData(favoritesKey(null), [])

		driveItemsQueryUpdateForNormalParent({ parentUuid: "root", updater: prev => [...prev, file("new", "root")] })

		expect(listing(driveKey(null))).toHaveLength(1)
		expect(listing(favoritesKey(null))).toEqual([])
	})

	// The batched socket create echoes and upload completions write through this bulk upsert.
	it("a batched upsert reaches the Favorites listing too", () => {
		queryClient.setQueryData(favoritesKey("fav-dir"), [])

		driveItemsQueryUpsertManyForNormalParent({ parentUuid: "fav-dir", items: [file("echoed", "fav-dir")] })

		expect(listing(favoritesKey("fav-dir"))?.map(item => item.data.uuid)).toEqual(["echoed"])
	})
})

describe("Recents, which lists the newest 100 files", () => {
	const recent = (n: number): DriveItem => {
		const item = file(`r${n}`, "docs")

		return { ...item, data: { ...item.data, timestamp: BigInt(n) } } as DriveItem
	}

	it("keeps the newest uploads, whatever order they arrive in, and their rows", () => {
		const held = Array.from({ length: 100 }, (_, n) => recent(1000 + n))

		queryClient.setQueryData(recentsKey, held)
		driveItemsQueryUpdateForRecents({ updater: prev => [...prev, recent(5000)] })
		driveItemsQueryUpdateForRecents({ updater: prev => [...prev, recent(1)] })

		const rows = listing(recentsKey) ?? []

		expect(rows).toHaveLength(100)
		expect(rows.some(row => row.data.uuid === "r5000")).toBe(true)
		expect(rows.some(row => row.data.uuid === "r1000")).toBe(false)
		expect(rows.some(row => row.data.uuid === "r1")).toBe(false)
	})

	it("trims a listing grown by an earlier version, given as a value or by an updater", () => {
		const grown = Array.from({ length: 300 }, (_, n) => recent(n))

		queryClient.setQueryData(recentsKey, grown)
		driveItemsQueryUpdateForRecents({ updater: prev => prev })

		expect(listing(recentsKey)).toHaveLength(100)

		driveItemsQueryUpdateForRecents({ updater: grown })

		expect(new Set(listing(recentsKey))).toEqual(new Set(grown.slice(200)))
		expect(grown).toHaveLength(300)
	})

	it("leaves a shorter listing as the updater made it", () => {
		queryClient.setQueryData(recentsKey, [recent(5)])
		driveItemsQueryUpdateForRecents({ updater: prev => [...prev, recent(9), recent(7)] })

		expect(listing(recentsKey)?.map(row => row.data.uuid)).toEqual(["r5", "r9", "r7"])
	})
})

describe("Favorites, Links and Shared-out roots: a directory leaving the drive", () => {
	const rootKey = (type: "favorites" | "links" | "sharedOut") => driveItemsQueryKey({ path: { type, uuid: null } } as Params)

	function dir(uuid: string, parent: string): DriveItem {
		return { type: "directory", data: { uuid, parent, decryptedMeta: { name: uuid } } } as unknown as DriveItem
	}

	function uuids(key: unknown[]): string[] {
		return (listing(key) ?? []).map(item => item.data.uuid)
	}

	function invalidated(key: unknown[]): boolean | undefined {
		return queryClient.getQueryState(key)?.isInvalidated
	}

	beforeEach(() => {
		// root ─ a ─ b, root ─ c. Like production, the directory map holds no entry for the drive root.
		seedCacheDir("a", "root")
		seedCacheDir("b", "a")
		seedCacheDir("c", "root")
	})

	it("trashing a directory drops its favorited descendants, keeps the rest, fetches nothing", async () => {
		queryClient.setQueryData(rootKey("favorites"), [dir("a", "root"), dir("b", "a"), file("in-b", "b"), file("in-c", "c")])

		await handleDriveEvent({ event: event("FolderTrash", { uuid: "a", parent: "root" }) })

		expect(uuids(rootKey("favorites"))).toEqual(["in-c"])
		expect(invalidated(rootKey("favorites"))).toBe(false)
		expect(h.sdk.listDir).not.toHaveBeenCalled()
	})

	it("does the same for the Links root", async () => {
		queryClient.setQueryData(rootKey("links"), [file("in-b", "b"), file("in-c", "c")])

		await handleDriveEvent({ event: event("FolderDeletedPermanent", { uuid: "a" }) })

		expect(uuids(rootKey("links"))).toEqual(["in-c"])
	})

	it("places a parentless shared-out root row by its own cached drive view", async () => {
		const sharedRow = { type: "sharedRootDirectory", data: { uuid: "b", decryptedMeta: { name: "b" } } } as unknown as DriveItem
		const sharedOther = { type: "sharedRootDirectory", data: { uuid: "c", decryptedMeta: { name: "c" } } } as unknown as DriveItem

		queryClient.setQueryData(rootKey("sharedOut"), [sharedRow, sharedOther])

		await handleDriveEvent({ event: event("FolderTrash", { uuid: "a", parent: "root" }) })

		expect(uuids(rootKey("sharedOut"))).toEqual(["c"])
		expect(invalidated(rootKey("sharedOut"))).toBe(false)
	})

	it("a row whose ancestry isn't cached stays until its root's next read; nothing is fetched or invalidated", async () => {
		queryClient.setQueryData(rootKey("favorites"), [file("in-b", "b"), file("deep", "uncached")])

		await handleDriveEvent({ event: event("FolderTrash", { uuid: "a", parent: "root" }) })

		expect(uuids(rootKey("favorites"))).toEqual(["deep"])
		expect(invalidated(rootKey("favorites"))).toBe(false)
		expect(h.sdk.listDir).not.toHaveBeenCalled()
	})

	it("an unread root stays unread", async () => {
		await handleDriveEvent({ event: event("FolderTrash", { uuid: "a", parent: "root" }) })

		expect(listing(rootKey("favorites"))).toBeUndefined()
		expect(allWrites()).toBe(0)
	})
})
