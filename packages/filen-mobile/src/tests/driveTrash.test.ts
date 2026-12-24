import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

// ---------------------------------------------------------------------------
// Hoisted state
// ---------------------------------------------------------------------------

const {
	mockGetSdkClients,
	mockRestoreFile,
	mockRestoreFileVersion,
	mockDeleteFileVersion,
	mockDeleteFilePermanently,
	mockDeleteDirPermanently,
	mockDriveItemsQueryUpdateForNormalParent,
	mockDriveItemsQueryUpdate,
	mockDriveItemsQueryUpdateGlobal,
	mockDriveItemsQueryGet,
	mockDriveItemVersionsQueryReadCurrent,
	mockDriveItemVersionsQueryInvalidate,
	mockDriveItemVersionsQueryUpdate,
	mockCacheNewFile,
	mockCacheForgetItem,
	mockUnwrapParentUuid,
	mockUnwrapFileMeta,
	mockUnwrappedFileIntoDriveItem
} = vi.hoisted(() => ({
	mockGetSdkClients: vi.fn(),
	mockRestoreFile: vi.fn(),
	mockRestoreFileVersion: vi.fn(),
	mockDeleteFileVersion: vi.fn(),
	mockDeleteFilePermanently: vi.fn().mockResolvedValue(undefined),
	mockDeleteDirPermanently: vi.fn().mockResolvedValue(undefined),
	mockDriveItemsQueryUpdateForNormalParent: vi.fn(),
	mockDriveItemsQueryUpdate: vi.fn(),
	mockDriveItemsQueryUpdateGlobal: vi.fn(),
	mockDriveItemsQueryGet: vi.fn(),
	mockDriveItemVersionsQueryReadCurrent: vi.fn(),
	mockDriveItemVersionsQueryInvalidate: vi.fn(),
	mockDriveItemVersionsQueryUpdate: vi.fn(),
	mockCacheNewFile: vi.fn(),
	mockCacheForgetItem: vi.fn(),
	// null → restoreFileVersion / deletePermanently skips the global parent-listing
	// branch, keeping these tests focused on the trash-listing update.
	mockUnwrapParentUuid: vi.fn().mockReturnValue(null),
	mockUnwrapFileMeta: vi.fn((x: unknown) => x),
	// Build a minimal DriveItem-shaped object so the post-restore type guard passes.
	mockUnwrappedFileIntoDriveItem: vi.fn((x: { uuid: string }) => ({
		type: "file",
		data: {
			uuid: x.uuid,
			parent: null,
			decryptedMeta: null
		}
	}))
}))

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

const { mockMarkDirectorySizesStale } = vi.hoisted(() => ({ mockMarkDirectorySizesStale: vi.fn() }))

vi.mock("@/features/drive/queries/useDirectorySize.query", () => ({
	markDirectorySizesStale: mockMarkDirectorySizesStale
}))

// driveTrash now imports driveSelectors → serializer → logger, which pulls in expo-file-system
// (crashes under vitest with "__DEV__ is not defined"). Mock the logger to break that chain.
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: mockGetSdkClients
	}
}))

vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapParentUuid: mockUnwrapParentUuid,
	unwrapFileMeta: mockUnwrapFileMeta,
	unwrappedFileIntoDriveItem: mockUnwrappedFileIntoDriveItem,
	unwrapDirMeta: vi.fn((x: unknown) => x),
	unwrappedDirIntoDriveItem: vi.fn((x: unknown) => x)
}))

vi.mock("@/features/drive/queries/useDriveItems.query", () => ({
	driveItemsQueryUpdateGlobal: mockDriveItemsQueryUpdateGlobal,
	driveItemsQueryUpdateForPhotos: vi.fn(),
	driveItemsQueryUpdate: mockDriveItemsQueryUpdate,
	driveItemsQueryUpdateRoot: (type: string, updater: unknown) =>
		mockDriveItemsQueryUpdate({ params: { path: { type, uuid: null } }, updater }),
	driveItemsQueryUpdateForNormalParent: mockDriveItemsQueryUpdateForNormalParent,
	driveItemsQueryGet: mockDriveItemsQueryGet,
	driveItemsQueryRemoveDirectoryFromPhotos: vi.fn(),
	driveItemsQueryRestoreDirectoryToPhotos: vi.fn(),
	driveItemsQueryRemoveDirectoryDescendantsFromRoots: vi.fn()
}))

vi.mock("@/features/drive/queries/useDriveItemVersions.query", () => ({
	driveItemVersionsQueryReadCurrent: mockDriveItemVersionsQueryReadCurrent,
	driveItemVersionsQueryInvalidate: mockDriveItemVersionsQueryInvalidate,
	driveItemVersionsQueryUpdate: mockDriveItemVersionsQueryUpdate
}))

vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

vi.mock("@/lib/cache", () => ({
	default: {
		rootUuid: "root-1",
		cacheNewFile: mockCacheNewFile,
		cacheNewNormalDir: vi.fn(),
		forgetItem: mockCacheForgetItem
	}
}))

vi.mock("@filen/sdk-rs", () => ({}))

import { restoreFileVersion, deleteVersion, deletePermanently, emptyTrash, restore } from "@/features/drive/driveTrash"
import socketCreateBatcher from "@/features/drive/socketCreateBatcher"
import events from "@/lib/events"
import useFileVersionsStore from "@/features/drive/store/useFileVersions.store"
import type { DriveItem } from "@/types"
import type { FileVersion } from "@filen/sdk-rs"
import { beginTrackCheck, isTrackFound, resetCheckedTracks } from "@/features/audio/checkedTracks"
import useSocketStore from "@/stores/useSocket.store"

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const fileItem = {
	type: "file",
	data: {
		uuid: "file-1",
		parent: null,
		decryptedMeta: null
	}
} as unknown as DriveItem

const makeVersion = (uuid: string): FileVersion => ({ uuid }) as unknown as FileVersion

beforeEach(() => {
	vi.clearAllMocks()

	useFileVersionsStore.getState().clearSelectedVersions()
	// Closes the window the previous test's removal opened.
	socketCreateBatcher.flushNow()
	vi.clearAllMocks()

	mockGetSdkClients.mockResolvedValue({
		authedSdkClient: {
			restoreFile: mockRestoreFile,
			restoreFileVersion: mockRestoreFileVersion,
			deleteFileVersion: mockDeleteFileVersion,
			deleteFilePermanently: mockDeleteFilePermanently,
			deleteDirPermanently: mockDeleteDirPermanently,
			emptyTrash: vi.fn(async () => {})
		}
	})

	// The SDK returns the modified file; the unwrap mock turns it into a DriveItem.
	// `region` present (as on every SDK File) so the file branch is taken.
	mockRestoreFile.mockResolvedValue({ uuid: "file-1", region: "us" })
	mockRestoreFileVersion.mockResolvedValue({ uuid: "file-1", region: "us" })
	mockDeleteFileVersion.mockResolvedValue(undefined)
	mockDriveItemVersionsQueryReadCurrent.mockResolvedValue([makeVersion("ver-del"), makeVersion("version-1")])
	mockDeleteFilePermanently.mockResolvedValue(undefined)
	mockDeleteDirPermanently.mockResolvedValue(undefined)
})

// ---------------------------------------------------------------------------
// restoreFileVersion must refresh the versions list cache
// ---------------------------------------------------------------------------

describe("restoreFileVersion — versions list cache update", () => {
	it("calls driveItemVersionsQueryUpdate keyed on the file uuid after a restore", async () => {
		await restoreFileVersion({ item: fileItem, version: makeVersion("ver-old") })

		expect(mockDriveItemVersionsQueryUpdate).toHaveBeenCalledTimes(1)
		expect(mockDriveItemVersionsQueryUpdate.mock.calls[0]?.[0]?.params).toEqual({ uuid: "file-1" })
	})

	it("the updater drops the restored version from the cached list", async () => {
		await restoreFileVersion({ item: fileItem, version: makeVersion("ver-old") })

		const updater = mockDriveItemVersionsQueryUpdate.mock.calls[0]?.[0]?.updater as (prev: FileVersion[]) => FileVersion[]
		const next = updater([makeVersion("ver-old"), makeVersion("ver-keep")])

		expect(next.map(v => v.uuid)).toEqual(["ver-keep"])
	})

	// A version restore ROTATES the file's uuid (the SDK sets file.uuid = version.uuid), so the
	// modified file returned carries a DIFFERENT uuid than the input. The versions-list screen
	// keeps querying by the PRE-rotation uuid it was opened with (route param, never re-set), so
	// the optimistic cache patch MUST target that pre-rotation uuid — not the rotated one — or it
	// lands on an unobserved key and the restored version stays on screen until a manual refetch.
	it("keys the versions-cache update on the PRE-rotation uuid, not the rotated file uuid", async () => {
		// SDK returns the file with a rotated uuid (equals the restored version's uuid).
		mockRestoreFileVersion.mockResolvedValueOnce({ uuid: "ver-old", region: "us" })

		await restoreFileVersion({ item: fileItem, version: makeVersion("ver-old") })

		expect(mockDriveItemVersionsQueryUpdate).toHaveBeenCalledTimes(1)
		// Must be the screen's key ("file-1"), NOT the post-rotation uuid ("ver-old").
		expect(mockDriveItemVersionsQueryUpdate.mock.calls[0]?.[0]?.params).toEqual({ uuid: "file-1" })
	})
})

// The restored version is the live file from then on: left selected, "Delete selected" deletes the file.
describe("restoreFileVersion — selection purge", () => {
	it("removes the restored version from selectedVersions, leaving others intact", async () => {
		useFileVersionsStore.getState().setSelectedVersions([makeVersion("ver-old"), makeVersion("ver-keep")])

		await restoreFileVersion({ item: fileItem, version: makeVersion("ver-old") })

		expect(useFileVersionsStore.getState().selectedVersions.map(v => v.uuid)).toEqual(["ver-keep"])
	})

	it("does so when the call fails too, which it can after the restore landed, and has the list read again", async () => {
		useFileVersionsStore.getState().setSelectedVersions([makeVersion("ver-old"), makeVersion("ver-keep")])
		mockRestoreFileVersion.mockRejectedValueOnce(new Error("touch failed"))

		await expect(restoreFileVersion({ item: fileItem, version: makeVersion("ver-old") })).rejects.toThrow("touch failed")

		expect(useFileVersionsStore.getState().selectedVersions.map(v => v.uuid)).toEqual(["ver-keep"])
		expect(mockDriveItemVersionsQueryInvalidate).toHaveBeenCalledExactlyOnceWith({ uuid: "file-1" })
	})
})

// ---------------------------------------------------------------------------
// deleteVersion must refuse the live file: the server deletes whatever the uuid names
// ---------------------------------------------------------------------------

describe("deleteVersion — live version guard", () => {
	afterEach(() => {
		mockDriveItemsQueryGet.mockReset()
	})

	async function refused(uuid: string, reason: string): Promise<void> {
		await expect(deleteVersion({ item: fileItem, version: makeVersion(uuid) })).rejects.toThrow(reason)
		expect(mockDeleteFileVersion).not.toHaveBeenCalled()
	}

	it("refuses the file's own uuid, which the server lists too", async () => {
		mockDriveItemVersionsQueryReadCurrent.mockResolvedValue([makeVersion("file-1")])

		await refused("file-1", "remote_change_title")
	})

	it("refuses a version that left the file's versions since it was picked", async () => {
		mockDriveItemVersionsQueryReadCurrent.mockResolvedValue([makeVersion("ver-2")])

		await refused("ver-1", "remote_change_title")
		expect(mockDriveItemVersionsQueryReadCurrent).toHaveBeenCalledExactlyOnceWith({ uuid: "file-1" })
	})

	it("deletes nothing when the versions cannot be read", async () => {
		mockDriveItemVersionsQueryReadCurrent.mockRejectedValue(new Error("offline"))

		await refused("ver-1", "offline")
	})

	// A listing nobody has opened since an edit elsewhere still shows the version it replaced as the file.
	it("deletes an old version that a listing of the directory still shows", async () => {
		mockDriveItemsQueryGet.mockReturnValue([{ data: { uuid: "ver-1" } }])
		mockDriveItemVersionsQueryReadCurrent.mockResolvedValue([makeVersion("file-1"), makeVersion("ver-1")])

		await deleteVersion({
			item: { ...fileItem, data: { ...fileItem.data, parent: "root-1" } } as unknown as DriveItem,
			version: makeVersion("ver-1")
		})

		expect(mockDeleteFileVersion).toHaveBeenCalledOnce()
	})
})

// ---------------------------------------------------------------------------
// deleteVersion must purge the version from the selection store
// ---------------------------------------------------------------------------

describe("deleteVersion — selection purge", () => {
	it("removes the deleted version from selectedVersions, leaving others intact", async () => {
		useFileVersionsStore.getState().setSelectedVersions([makeVersion("ver-del"), makeVersion("ver-other")])

		await deleteVersion({ item: fileItem, version: makeVersion("ver-del") })

		expect(useFileVersionsStore.getState().selectedVersions.map(v => v.uuid)).toEqual(["ver-other"])
	})

	it("is a no-op on the selection when the deleted version was not selected", async () => {
		useFileVersionsStore.getState().setSelectedVersions([makeVersion("ver-other")])

		await deleteVersion({ item: fileItem, version: makeVersion("ver-del") })

		expect(useFileVersionsStore.getState().selectedVersions.map(v => v.uuid)).toEqual(["ver-other"])
	})

	it("still updates the versions list cache when deleting", async () => {
		await deleteVersion({ item: fileItem, version: makeVersion("ver-del") })

		expect(mockDriveItemVersionsQueryUpdate).toHaveBeenCalledTimes(1)
		expect(mockDriveItemVersionsQueryUpdate.mock.calls[0]?.[0]?.params).toEqual({ uuid: "file-1" })
	})
})

// ---------------------------------------------------------------------------
// deletePermanently must remove item from the trash listing
// ---------------------------------------------------------------------------

const trashFileItem = {
	type: "file",
	data: {
		uuid: "trash-file-1",
		parent: null,
		decryptedMeta: null
	}
} as unknown as DriveItem

const trashDirItem = {
	type: "directory",
	data: {
		uuid: "trash-dir-1",
		parent: null,
		decryptedMeta: null
	}
} as unknown as DriveItem

describe("deletePermanently — trash listing removal", () => {
	it("calls driveItemsQueryUpdate for the trash path after deleting a file", async () => {
		await deletePermanently({ item: trashFileItem })

		expect(mockDriveItemsQueryUpdate).toHaveBeenCalledOnce()
		const call = mockDriveItemsQueryUpdate.mock.calls[0]?.[0] as {
			params: { path: { type: string; uuid: unknown } }
		}
		expect(call.params.path.type).toBe("trash")
		expect(call.params.path.uuid).toBeNull()
	})

	it("the trash updater filters out the permanently-deleted file uuid", async () => {
		await deletePermanently({ item: trashFileItem })

		const updater = mockDriveItemsQueryUpdate.mock.calls[0]?.[0]?.updater as (
			prev: Array<{ data: { uuid: string } }>
		) => Array<{ data: { uuid: string } }>

		const prev = [{ data: { uuid: "trash-file-1" } }, { data: { uuid: "other-file" } }]
		const result = updater(prev)

		expect(result).toHaveLength(1)
		expect(result[0]?.data.uuid).toBe("other-file")
	})

	it("calls driveItemsQueryUpdate for the trash path after deleting a directory", async () => {
		await deletePermanently({ item: trashDirItem })

		expect(mockDriveItemsQueryUpdate).toHaveBeenCalledOnce()
		const call = mockDriveItemsQueryUpdate.mock.calls[0]?.[0] as {
			params: { path: { type: string } }
		}
		expect(call.params.path.type).toBe("trash")
	})

	it("the trash updater filters out the permanently-deleted directory uuid", async () => {
		await deletePermanently({ item: trashDirItem })

		const updater = mockDriveItemsQueryUpdate.mock.calls[0]?.[0]?.updater as (
			prev: Array<{ data: { uuid: string } }>
		) => Array<{ data: { uuid: string } }>

		const prev = [{ data: { uuid: "trash-dir-1" } }, { data: { uuid: "other-dir" } }]
		const result = updater(prev)

		expect(result).toHaveLength(1)
		expect(result[0]?.data.uuid).toBe("other-dir")
	})

	it("fires the trash removal even when unwrapParentUuid returns null (the normal trash-item case)", async () => {
		mockUnwrapParentUuid.mockReturnValue(null)

		await deletePermanently({ item: trashFileItem })

		// driveItemsQueryUpdate (trash removal) must fire
		expect(mockDriveItemsQueryUpdate).toHaveBeenCalledOnce()
	})

	it("also calls cache.forgetItem with the deleted item uuid", async () => {
		await deletePermanently({ item: trashFileItem })

		expect(mockCacheForgetItem).toHaveBeenCalledWith("trash-file-1")
	})
})

// ---------------------------------------------------------------------------
// restore — search self-heal: emits driveItemRemoved (drop from trash views)
// AND driveItemUpdated (un-suppress an active /drive subtree cache-search whose
// Effect D tombstoned the item when it was trashed).
// ---------------------------------------------------------------------------

describe("restore — search self-heal events", () => {
	it("emits driveItemRemoved then driveItemUpdated carrying the PRE-restore uuid", async () => {
		// The mock rotates the uuid on restore (trash-file-1 -> file-1), proving the
		// driveItemUpdated carries the pre-restore uuid as previousUuid (what Effect D
		// tombstoned) and the restored uuid on the item.
		const removed: { uuid: string }[] = []
		const updated: { previousUuid: string; item: DriveItem }[] = []

		const subRemoved = events.subscribe("driveItemRemoved", payload => removed.push(payload))
		const subUpdated = events.subscribe("driveItemUpdated", payload => updated.push(payload))

		await restore({ item: trashFileItem })

		subRemoved.remove()
		subUpdated.remove()

		// Drops the restored item out of the trash list / preview (post-restore uuid).
		expect(removed).toEqual([{ uuid: "file-1" }])

		// Clears the drive-search tombstone keyed on the PRE-restore uuid so the next
		// snapshot re-includes it; carries the restored item for any in-place replace.
		expect(updated).toHaveLength(1)
		expect(updated[0]?.previousUuid).toBe("trash-file-1")
		expect(updated[0]?.item.data.uuid).toBe("file-1")
	})
})

// ---------------------------------------------------------------------------
// Directory sizes — every size-changing write marks them stale, only once it succeeded
// ---------------------------------------------------------------------------

describe("directory sizes", () => {
	it("marks sizes stale after a permanent delete, a restore and a version restore", async () => {
		await deletePermanently({ item: trashFileItem })
		expect(mockMarkDirectorySizesStale).toHaveBeenCalledTimes(1)

		await restore({ item: trashFileItem })
		expect(mockMarkDirectorySizesStale).toHaveBeenCalledTimes(2)

		await restoreFileVersion({ item: fileItem, version: makeVersion("ver-old") })
		expect(mockMarkDirectorySizesStale).toHaveBeenCalledTimes(3)
	})

	it("leaves sizes alone when the SDK call fails", async () => {
		mockDeleteFilePermanently.mockRejectedValueOnce(new Error("boom"))

		await expect(deletePermanently({ item: trashFileItem })).rejects.toThrow("boom")

		expect(mockMarkDirectorySizesStale).not.toHaveBeenCalled()
	})
})

// ---------------------------------------------------------------------------
// Playlist tracks — a permanent deletion here has them checked again, without waiting for its socket event
// ---------------------------------------------------------------------------

describe("playlist tracks known to be on the drive", () => {
	beforeEach(() => {
		useSocketStore.setState({ state: "connected", connectedAt: 1 })
		resetCheckedTracks()

		for (const uuid of [trashFileItem.data.uuid, "version-1", "other"]) {
			beginTrackCheck(uuid)(true)
		}
	})

	const found = () => [trashFileItem.data.uuid, "version-1", "other"].filter(isTrackFound)

	it("a deleted file or version is checked again", async () => {
		await deletePermanently({ item: trashFileItem })

		expect(found()).toEqual(["version-1", "other"])

		await deleteVersion({ item: fileItem, version: makeVersion("version-1") })

		expect(found()).toEqual(["other"])
	})

	it("all are after a directory went or the trash was emptied", async () => {
		await deletePermanently({ item: trashDirItem })

		expect(found()).toEqual([])

		beginTrackCheck("other")(true)
		await emptyTrash()

		expect(found()).toEqual([])
	})
})
