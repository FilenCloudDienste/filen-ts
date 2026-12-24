import { vi, describe, it, expect, beforeEach } from "vitest"
import type { DriveRemoval } from "@/features/drive/driveRemovals"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const { mockMarkDirectorySizesStale } = vi.hoisted(() => ({ mockMarkDirectorySizesStale: vi.fn() }))

vi.mock("@/features/drive/queries/useDirectorySize.query", () => ({
	markDirectorySizesStale: mockMarkDirectorySizesStale
}))

// --- hoisted mocks -----------------------------------------------------------

const {
	mockGetSdkClients,
	mockAuthedSdkClient,
	mockDriveItemsQueryUpdate,
	mockDriveItemsQueryUpdateGlobal,
	mockDriveItemsQueryUpdateForNormalParent,
	mockDriveItemsQueryGet,
	mockCacheForgetItem,
	mockCache,
	mockUnwrapParentUuid,
	mockUnwrappedDirIntoDriveItem,
	mockUnwrappedFileIntoDriveItem,
	mockNormalizeFilePathForSdk,
	mockUnwrapDirMeta,
	mockUnwrapFileMeta,
	MockAnyNormalDirDir,
	MockCreatedTimeKeep,
	mockSdkModule
} = vi.hoisted(() => {
	const mockAuthedSdkClient = {
		setFavorite: vi.fn(),
		updateDirMetadata: vi.fn(),
		updateFileMetadata: vi.fn(),
		trashDir: vi.fn(),
		trashFile: vi.fn(),
		restoreDir: vi.fn(),
		restoreFile: vi.fn(),
		moveDir: vi.fn(),
		moveFile: vi.fn(),
		createDir: vi.fn(),
		emptyTrash: vi.fn(),
		removeSharedItem: vi.fn(),
		restoreFileVersion: vi.fn(),
		root: vi.fn().mockReturnValue({ uuid: "root-uuid-0001" }),
		cacheNewFile: vi.fn(),
		cacheNewNormalDir: vi.fn()
	}

	class HoistedAnyNormalDirRoot {
		tag = "Root"
		inner: unknown[]

		constructor(v: unknown) {
			this.inner = [v]
		}
	}

	class HoistedAnyNormalDirDir {
		tag = "Dir"
		inner: unknown[]

		constructor(v: unknown) {
			this.inner = [v]
		}
	}

	class HoistedCreatedTimeKeep {
		tag = "Keep"

		static new() {
			return new HoistedCreatedTimeKeep()
		}
	}

	const mockAnyNormalDir = {
		Root: HoistedAnyNormalDirRoot,
		Dir: HoistedAnyNormalDirDir,
		instanceOf: (x: unknown) => x instanceof HoistedAnyNormalDirRoot || x instanceof HoistedAnyNormalDirDir
	}

	const mockSdkModule = {
		AnyNormalDir: mockAnyNormalDir,
		NonRootNormalItem: {
			Dir: class {
				tag = "Dir"
				inner: unknown[]

				constructor(v: unknown) {
					this.inner = [v]
				}
			},
			File: class {
				tag = "File"
				inner: unknown[]

				constructor(v: unknown) {
					this.inner = [v]
				}
			}
		},
		NonRootNormalItem_Tags: { Dir: "Dir", File: "File" },
		NonRootItem_Tags: { NormalDir: "NormalDir", File: "File" },
		SharedRootItem: {
			Dir: class {
				tag = "Dir"
				inner: unknown[]

				constructor(v: unknown) {
					this.inner = [v]
				}
			},
			File: class {
				tag = "File"
				inner: unknown[]

				constructor(v: unknown) {
					this.inner = [v]
				}
			}
		},
		CreatedTime: {
			Keep: HoistedCreatedTimeKeep
		},
		DirColor: {},
		ErrorKind: {},
		DirMeta_Tags: { Decoded: "Decoded" },
		FileMeta: {},
		ParentUuid: {},
		MaybeEncryptedUniffi_Tags: {},
		AnyLinkedDir: {}
	}

	const mockCacheForgetItem = vi.fn()

	return {
		mockGetSdkClients: vi.fn().mockResolvedValue({ authedSdkClient: mockAuthedSdkClient }),
		mockAuthedSdkClient,
		mockDriveItemsQueryUpdate: vi.fn(),
		mockDriveItemsQueryUpdateGlobal: vi.fn(),
		mockDriveItemsQueryUpdateForNormalParent: vi.fn(),
		mockDriveItemsQueryGet: vi.fn().mockReturnValue(null),
		mockCacheForgetItem,
		mockCache: {
			forgetItem: mockCacheForgetItem,
			cacheNewFile: vi.fn(),
			cacheNewNormalDir: vi.fn(),
			cacheDriveItem: vi.fn(),
			directoryUuidToAnyNormalDir: new Map(),
			directoryUuidToAnySharedDirWithContext: new Map(),
			fileUuidToNormalFile: new Map(),
			getNormalDir: vi.fn(),
			rootUuid: null as string | null
		},
		mockUnwrapParentUuid: vi.fn().mockReturnValue("parent-uuid-0001"),
		mockUnwrappedDirIntoDriveItem: vi.fn(),
		mockUnwrappedFileIntoDriveItem: vi.fn(),
		mockNormalizeFilePathForSdk: vi.fn((p: string) => p.replace(/^file:\/+/, "/")),
		mockUnwrapDirMeta: vi.fn(x => x),
		mockUnwrapFileMeta: vi.fn(x => x),
		MockAnyNormalDirDir: HoistedAnyNormalDirDir,
		MockCreatedTimeKeep: HoistedCreatedTimeKeep,
		mockSdkModule
	}
})

// --- module mocks ------------------------------------------------------------

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

vi.mock("@/lib/auth", () => ({
	default: { getSdkClients: mockGetSdkClients }
}))

vi.mock("@/lib/cache", () => ({
	default: mockCache
}))

vi.mock("@/lib/utils", () => ({
	unwrapSdkError: vi.fn().mockReturnValue(null)
}))

vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapParentUuid: mockUnwrapParentUuid,
	unwrappedDirIntoDriveItem: mockUnwrappedDirIntoDriveItem,
	unwrappedFileIntoDriveItem: mockUnwrappedFileIntoDriveItem,
	unwrapDirMeta: mockUnwrapDirMeta,
	unwrapFileMeta: mockUnwrapFileMeta
}))

vi.mock("@/lib/paths", () => ({
	normalizeFilePathForSdk: mockNormalizeFilePathForSdk
}))

const { mockRemoveDirectoryFromPhotos, mockRestoreDirectoryToPhotos, mockBatcherFlushNow } = vi.hoisted(() => ({
	mockRemoveDirectoryFromPhotos: vi.fn(),
	mockRestoreDirectoryToPhotos: vi.fn(),
	mockBatcherFlushNow: vi.fn()
}))

// Outside a window: a removal flushes the creates before it and applies at once.
vi.mock("@/features/drive/socketCreateBatcher", async () => {
	const { applyDriveRemovals } = await import("@/features/drive/driveRemovals")

	return {
		default: {
			flushNow: mockBatcherFlushNow,
			enqueue: vi.fn(),
			remove: (removal: DriveRemoval) => {
				mockBatcherFlushNow()
				applyDriveRemovals([removal])
			}
		}
	}
})

vi.mock("@/features/drive/queries/useDriveItems.query", () => ({
	driveItemsQueryUpdate: mockDriveItemsQueryUpdate,
	driveItemsQueryUpdateRoot: (type: string, updater: unknown) =>
		mockDriveItemsQueryUpdate({ params: { path: { type, uuid: null } }, updater }),
	driveItemsQueryUpdateGlobal: mockDriveItemsQueryUpdateGlobal,
	driveItemsQueryUpdateForPhotos: vi.fn(),
	driveItemsQueryMoveFileInPhotos: vi.fn(),
	driveItemsQueryUpdateForNormalParent: mockDriveItemsQueryUpdateForNormalParent,
	driveItemsQueryGet: mockDriveItemsQueryGet,
	driveItemsQueryRemoveDirectoryFromPhotos: mockRemoveDirectoryFromPhotos,
	driveItemsQueryRestoreDirectoryToPhotos: mockRestoreDirectoryToPhotos,
	driveItemsQueryRemoveDirectoryDescendantsFromRoots: vi.fn()
}))

vi.mock("@/features/drive/queries/useDriveItemVersions.query", () => ({
	driveItemVersionsQueryInvalidate: vi.fn(),
	driveItemVersionsQueryReadCurrent: vi.fn(),
	driveItemVersionsQueryUpdate: vi.fn()
}))

vi.mock("@/features/drive/queries/useDriveItemPublicLinkStatus.query", () => ({
	driveItemPublicLinkStatusQueryUpdate: vi.fn()
}))

vi.mock("@/lib/prompts", () => ({ default: { confirm: vi.fn() } }))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/lib/serializer", () => ({ serializeRouteParam: vi.fn().mockReturnValue("serialized") }))
vi.mock("@/components/ui/fullScreenLoadingModal", () => ({ runWithLoading: vi.fn(fn => fn()) }))
vi.mock("expo-router", () => ({ router: { push: vi.fn(), back: vi.fn() } }))

vi.mock("@filen/sdk-rs", () => mockSdkModule)

// --- import real unit under test AFTER all vi.mock calls ----------------------
import drive from "@/features/drive/drive"
import type { DriveItem } from "@/types"

// --- factory helpers ----------------------------------------------------------

function makeDirItem(
	overrides: Partial<{
		uuid: string
		name: string
		favorited: boolean
		parentUuid: string | null
	}> = {}
): DriveItem {
	return {
		type: "directory",
		data: {
			uuid: overrides.uuid ?? "dir-uuid-0001",
			favorited: overrides.favorited ?? false,
			parent: { tag: "Uuid", inner: [overrides.parentUuid ?? "parent-uuid-0001"] } as any,
			size: 0n,
			undecryptable: false,
			decryptedMeta: {
				name: overrides.name ?? "My Folder",
				created: 1000
			} as any,
			trash: false,
			color: null
		} as any
	}
}

function makeFileItem(
	overrides: Partial<{
		uuid: string
		name: string
		favorited: boolean
		parentUuid: string | null
	}> = {}
): DriveItem {
	return {
		type: "file",
		data: {
			uuid: overrides.uuid ?? "file-uuid-0001",
			favorited: overrides.favorited ?? false,
			parent: { tag: "Uuid", inner: [overrides.parentUuid ?? "parent-uuid-0001"] } as any,
			size: 100n,
			undecryptable: false,
			decryptedMeta: {
				name: overrides.name ?? "report.txt",
				mime: "text/plain",
				modified: 1000,
				created: 1000
			} as any,
			region: "us-east-1",
			bucket: "filen",
			chunks: 1,
			key: "key",
			hash: undefined,
			version: 2,
			timestamp: 1000,
			canMakeThumbnail: false,
			trash: false
		} as any
	}
}

function makeSharedRootDirItem(): DriveItem {
	return {
		type: "sharedRootDirectory",
		data: {
			uuid: "sharedroot-uuid-0001",
			size: 0n,
			undecryptable: false,
			decryptedMeta: { name: "Shared Root" } as any
		} as any
	}
}

function makeSharedFileItem(): DriveItem {
	return {
		type: "sharedFile",
		data: {
			uuid: "sharedfile-uuid-0001",
			size: 100n,
			undecryptable: false,
			decryptedMeta: { name: "shared.txt" } as any
		} as any
	}
}

function makeSharedRootFileItem(): DriveItem {
	return {
		type: "sharedRootFile",
		data: {
			uuid: "sharedrootfile-uuid-0001",
			size: 100n,
			undecryptable: false,
			decryptedMeta: { name: "shared-root.txt" } as any
		} as any
	}
}

// ============================================================================
// Drive.rename
// ============================================================================

describe("drive.rename", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: mockAuthedSdkClient })
	})

	it("returns original item without SDK call when newName equals existing name", async () => {
		const item = makeDirItem({ name: "Reports" })

		const result = await drive.rename({ item, newName: "Reports" })

		expect(result).toBe(item)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("returns original item without SDK call when newName is empty string", async () => {
		const item = makeDirItem({ name: "Reports" })

		const result = await drive.rename({ item, newName: "" })

		expect(result).toBe(item)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("returns original item without SDK call when newName is whitespace only", async () => {
		const item = makeDirItem({ name: "Reports" })

		const result = await drive.rename({ item, newName: "   " })

		expect(result).toBe(item)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("returns original item without SDK call when newName is a single space", async () => {
		const item = makeDirItem({ name: "Reports" })

		const result = await drive.rename({ item, newName: " " })

		expect(result).toBe(item)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK updateDirMetadata when newName differs (directory)", async () => {
		const item = makeDirItem({ name: "Reports" })
		const renamedData = { ...item.data }
		const returned = { ...item.data } // no "region" → dir branch
		mockAuthedSdkClient.updateDirMetadata.mockResolvedValue(returned)
		mockUnwrappedDirIntoDriveItem.mockReturnValue({ type: "directory", data: renamedData })

		await drive.rename({ item, newName: "NewName" })

		expect(mockAuthedSdkClient.updateDirMetadata).toHaveBeenCalledWith(item.data, {
			name: "NewName",
			created: expect.any(MockCreatedTimeKeep)
		})
	})

	it("calls SDK updateFileMetadata when newName differs (file)", async () => {
		const item = makeFileItem({ name: "report.txt" })
		const renamedData = { ...item.data }
		const returned = { region: "us-east-1", ...item.data }
		mockAuthedSdkClient.updateFileMetadata.mockResolvedValue(returned)
		mockUnwrappedFileIntoDriveItem.mockReturnValue({ type: "file", data: renamedData })

		await drive.rename({ item, newName: "summary.txt" })

		expect(mockAuthedSdkClient.updateFileMetadata).toHaveBeenCalledWith(item.data, expect.objectContaining({ name: "summary.txt" }))
	})

	it("proceeds with SDK call when decryptedMeta is null and newName is non-empty (dir)", async () => {
		const item: DriveItem = {
			type: "directory",
			data: {
				uuid: "dir-uuid-null",
				favorited: false,
				parent: { tag: "Uuid", inner: ["parent-uuid-0001"] } as any,
				size: 0n,
				undecryptable: false,
				decryptedMeta: null,
				trash: false,
				color: null
			} as any
		}
		const returned = { ...item.data }
		mockAuthedSdkClient.updateDirMetadata.mockResolvedValue(returned)
		mockUnwrappedDirIntoDriveItem.mockReturnValue({ type: "directory", data: item.data })

		await drive.rename({ item, newName: "FreshName" })

		expect(mockAuthedSdkClient.updateDirMetadata).toHaveBeenCalledWith(item.data, {
			name: "FreshName",
			created: expect.any(MockCreatedTimeKeep)
		})
	})

	it("throws 'Invalid item type' for sharedRootDirectory", async () => {
		const item = makeSharedRootDirItem()

		await expect(drive.rename({ item, newName: "NewName" })).rejects.toThrow("Invalid item type")
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})
})

// ============================================================================
// Drive.favorite
// ============================================================================

describe("drive.favorite", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: mockAuthedSdkClient })
		mockUnwrapParentUuid.mockReturnValue("parent-uuid-0001")
	})

	it("returns original item without SDK call when favorited state already matches (true)", async () => {
		const item = makeDirItem({ favorited: true })

		const result = await drive.favorite({ item, favorited: true })

		expect(result).toBe(item)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("returns original item without SDK call when favorited state already matches (false)", async () => {
		const item = makeDirItem({ favorited: false })

		const result = await drive.favorite({ item, favorited: false })

		expect(result).toBe(item)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK setFavorite with correct arguments when toggling false→true (file)", async () => {
		const item = makeFileItem({ favorited: false })
		const modifiedData = { ...item.data, favorited: true }
		mockAuthedSdkClient.setFavorite.mockResolvedValue({ tag: "File", inner: [modifiedData] })
		mockUnwrappedFileIntoDriveItem.mockReturnValue({ type: "file", data: modifiedData })

		await drive.favorite({ item, favorited: true })

		expect(mockAuthedSdkClient.setFavorite).toHaveBeenCalledWith(expect.objectContaining({ tag: "File" }), true)
	})

	it("calls SDK setFavorite when toggling true→false (directory)", async () => {
		const item = makeDirItem({ favorited: true })
		const modifiedData = { ...item.data, favorited: false }
		mockAuthedSdkClient.setFavorite.mockResolvedValue({ tag: "Dir", inner: [modifiedData] })
		mockUnwrappedDirIntoDriveItem.mockReturnValue({ type: "directory", data: modifiedData })

		await drive.favorite({ item, favorited: false })

		expect(mockAuthedSdkClient.setFavorite).toHaveBeenCalledWith(expect.objectContaining({ tag: "Dir" }), false)
	})

	it("favorites query updater adds item on favorite, de-duping by uuid", async () => {
		const item = makeFileItem({ favorited: false })
		const modifiedData = { ...item.data, favorited: true }
		mockAuthedSdkClient.setFavorite.mockResolvedValue({ tag: "File", inner: [modifiedData] })
		mockUnwrappedFileIntoDriveItem.mockReturnValue({ type: "file", data: modifiedData })

		await drive.favorite({ item, favorited: true })

		// driveItemsQueryUpdate is called for the favorites listing
		const updateCall = mockDriveItemsQueryUpdate.mock.calls.find(call => call[0]?.params?.path?.type === "favorites")

		expect(updateCall).toBeDefined()

		// Favoriting ADDS the item to the favorites listing (and de-dupes by uuid)
		const updater = updateCall![0].updater as (prev: DriveItem[]) => DriveItem[]
		const prev = [item, makeFileItem({ uuid: "other-file" })]
		const after = updater(prev)

		expect(after.filter(i => i.data.uuid === item.data.uuid)).toHaveLength(1)
		expect(after.some(i => i.data.uuid === "other-file")).toBe(true)
	})

	it("global parent query updater replaces item by uuid (map predicate)", async () => {
		const item = makeFileItem({ favorited: false })
		const modifiedData = { ...item.data, favorited: true }
		const modifiedItem: DriveItem = { type: "file", data: modifiedData as any }
		mockAuthedSdkClient.setFavorite.mockResolvedValue({ tag: "File", inner: [modifiedData] })
		mockUnwrappedFileIntoDriveItem.mockReturnValue(modifiedItem)
		mockUnwrapParentUuid.mockReturnValue("parent-uuid-0001")

		await drive.favorite({ item, favorited: true })

		const globalUpdateCall = mockDriveItemsQueryUpdateGlobal.mock.calls[0]

		expect(globalUpdateCall).toBeDefined()

		const updater = globalUpdateCall![0].updater as (prev: DriveItem[]) => DriveItem[]
		const other = makeFileItem({ uuid: "other-file" })
		const after = updater([item, other])

		// The modified item replaces the original
		expect(after.find(i => i.data.uuid === item.data.uuid)).toBe(modifiedItem)
		// Other items are preserved
		expect(after.find(i => i.data.uuid === "other-file")).toBe(other)
	})

	it("throws 'Invalid item type' for sharedFile", async () => {
		const item = makeSharedFileItem()

		await expect(drive.favorite({ item, favorited: true })).rejects.toThrow("Invalid item type")
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})
})

// ============================================================================
// Drive.move
// ============================================================================

describe("drive.move", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: mockAuthedSdkClient })
		mockUnwrapParentUuid.mockReturnValue("parent-uuid-0001")
	})

	it("returns original item without SDK call when source parent equals destination (same-parent short-circuit)", async () => {
		const item = makeDirItem({ parentUuid: "parent-uuid-0001" })
		const newParentDir = new MockAnyNormalDirDir({ uuid: "parent-uuid-0001" })

		// unwrapParentUuid returns the current parent uuid
		mockUnwrapParentUuid.mockReturnValueOnce("parent-uuid-0001")

		const result = await drive.move({ item, newParent: newParentDir as any })

		expect(result).toBe(item)
		expect(mockAuthedSdkClient.moveDir).not.toHaveBeenCalled()
		expect(mockAuthedSdkClient.moveFile).not.toHaveBeenCalled()
	})

	it("asks Photos to drop a moved directory's photos when its new parent is outside the tree", async () => {
		const item = makeDirItem({ uuid: "dir-move-photos", parentUuid: "old-parent-uuid" })
		const newParentDir = new MockAnyNormalDirDir({ uuid: "new-parent-uuid" })

		mockUnwrapParentUuid.mockReturnValueOnce("old-parent-uuid").mockReturnValueOnce("new-parent-uuid")
		mockAuthedSdkClient.moveDir.mockResolvedValue({ ...item.data })
		mockUnwrappedDirIntoDriveItem.mockReturnValue({ type: "directory", data: { ...item.data } })

		await drive.move({ item, newParent: newParentDir as any })

		expect(mockBatcherFlushNow).toHaveBeenCalledOnce()
		expect(mockRemoveDirectoryFromPhotos).toHaveBeenCalledExactlyOnceWith({
			dirUuid: "dir-move-photos",
			newParentUuid: "new-parent-uuid",
			previousParentUuid: "old-parent-uuid"
		})
	})

	it("removes old item uuid from old parent query after successful move", async () => {
		const item = makeDirItem({ uuid: "dir-move-0001", parentUuid: "old-parent-uuid" })
		const newParentDir = new MockAnyNormalDirDir({ uuid: "new-parent-uuid" })
		const movedData = { ...item.data }

		mockUnwrapParentUuid
			.mockReturnValueOnce("old-parent-uuid") // for same-parent check (before SDK call)
			.mockReturnValueOnce("new-parent-uuid") // for new parent after move

		const returned = { ...item.data }
		mockAuthedSdkClient.moveDir.mockResolvedValue(returned)
		mockUnwrappedDirIntoDriveItem.mockReturnValue({ type: "directory", data: movedData })

		await drive.move({ item, newParent: newParentDir as any })

		const oldParentUpdate = mockDriveItemsQueryUpdateForNormalParent.mock.calls.find(call => call[0]?.parentUuid === "old-parent-uuid")

		expect(oldParentUpdate).toBeDefined()

		const updater = oldParentUpdate![0].updater as (prev: DriveItem[]) => DriveItem[]
		const withItem = [item, makeDirItem({ uuid: "other-dir" })]
		const after = updater(withItem)

		// Old item removed by uuid
		expect(after.some(i => i.data.uuid === "dir-move-0001")).toBe(false)
		expect(after.some(i => i.data.uuid === "other-dir")).toBe(true)
	})

	it("destination updater removes uuid-match and name-match (case-insensitive dedup)", async () => {
		const item = makeDirItem({ uuid: "dir-0001", name: "report.txt" })
		const duplicate = makeDirItem({ uuid: "dir-dup-0001", name: "Report.txt" })
		const other = makeDirItem({ uuid: "dir-other-0001", name: "notes.txt" })
		const newParentDir = new MockAnyNormalDirDir({ uuid: "new-parent-uuid" })

		mockUnwrapParentUuid.mockReturnValueOnce("old-parent-uuid").mockReturnValueOnce("new-parent-uuid")

		const movedData = { ...item.data }
		mockAuthedSdkClient.moveDir.mockResolvedValue({ ...item.data })
		mockUnwrappedDirIntoDriveItem.mockReturnValue({ type: "directory", data: movedData })

		await drive.move({ item, newParent: newParentDir as any })

		const destUpdate = mockDriveItemsQueryUpdateForNormalParent.mock.calls.find(call => call[0]?.parentUuid === "new-parent-uuid")

		expect(destUpdate).toBeDefined()

		const updater = destUpdate![0].updater as (prev: DriveItem[]) => DriveItem[]
		const after = updater([duplicate, other])

		// duplicate removed by name (case-insensitive)
		expect(after.some(i => i.data.uuid === "dir-dup-0001")).toBe(false)
		// other retained
		expect(after.some(i => i.data.uuid === "dir-other-0001")).toBe(true)
		// moved item appended
		expect(after[after.length - 1]!.data.uuid).toBe("dir-0001")
	})

	it("destination updater keeps a sibling whose name differs only by surrounding whitespace", async () => {
		const item = makeDirItem({ uuid: "dir-trim-0001", name: "  notes  " })
		const existing = makeDirItem({ uuid: "dir-existing-0001", name: "notes" })
		const newParentDir = new MockAnyNormalDirDir({ uuid: "new-parent-uuid" })

		mockUnwrapParentUuid.mockReturnValueOnce("old-parent-uuid").mockReturnValueOnce("new-parent-uuid")

		const movedData = { ...item.data }
		mockAuthedSdkClient.moveDir.mockResolvedValue({ ...item.data })
		mockUnwrappedDirIntoDriveItem.mockReturnValue({ type: "directory", data: movedData })

		await drive.move({ item, newParent: newParentDir as any })

		const destUpdate = mockDriveItemsQueryUpdateForNormalParent.mock.calls.find(call => call[0]?.parentUuid === "new-parent-uuid")

		const updater = destUpdate![0].updater as (prev: DriveItem[]) => DriveItem[]
		const after = updater([existing])

		// The server's collision key is the lowercased name only, so 'notes' and '  notes  ' are two items
		expect(after.some(i => i.data.uuid === "dir-existing-0001")).toBe(true)
	})

	it("throws 'Invalid item type' for sharedFile", async () => {
		const item = makeSharedFileItem()
		const newParentDir = new MockAnyNormalDirDir({ uuid: "new-parent-uuid" })

		await expect(drive.move({ item, newParent: newParentDir as any })).rejects.toThrow("Invalid item type")
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})
})

// ============================================================================
// Drive.restore
// ============================================================================

describe("drive.restore", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: mockAuthedSdkClient })
		mockUnwrapParentUuid.mockReturnValue("parent-uuid-0001")
	})

	it("removes item from trash query after restore", async () => {
		const item = makeFileItem({ uuid: "restore-file-uuid" })
		const restoredData = { ...item.data }
		const returned = { region: "us-east-1", ...item.data }

		mockAuthedSdkClient.restoreFile.mockResolvedValue(returned)
		mockUnwrappedFileIntoDriveItem.mockReturnValue({ type: "file", data: restoredData })

		await drive.restore({ item })

		const trashUpdate = mockDriveItemsQueryUpdate.mock.calls.find(call => call[0]?.params?.path?.type === "trash")

		expect(trashUpdate).toBeDefined()

		const updater = trashUpdate![0].updater as (prev: DriveItem[]) => DriveItem[]
		const other = makeFileItem({ uuid: "other-trash-uuid" })
		const after = updater([item, other])

		expect(after.some(i => i.data.uuid === "restore-file-uuid")).toBe(false)
		expect(after.some(i => i.data.uuid === "other-trash-uuid")).toBe(true)
	})

	it("parent updater removes uuid-match and name-match before appending restored item", async () => {
		const item = makeFileItem({ uuid: "restore-file-uuid", name: "report.pdf" })
		const duplicate = makeFileItem({ uuid: "dup-uuid", name: "Report.pdf" })
		const restoredData = { ...item.data }
		const returned = { region: "us-east-1", ...item.data }

		mockAuthedSdkClient.restoreFile.mockResolvedValue(returned)
		mockUnwrappedFileIntoDriveItem.mockReturnValue({ type: "file", data: restoredData })
		mockUnwrapParentUuid.mockReturnValue("parent-uuid-0001")

		await drive.restore({ item })

		const parentUpdate = mockDriveItemsQueryUpdateForNormalParent.mock.calls[0]

		expect(parentUpdate).toBeDefined()

		const updater = parentUpdate![0].updater as (prev: DriveItem[]) => DriveItem[]
		const after = updater([duplicate])

		// duplicate removed by name (case-insensitive)
		expect(after.some(i => i.data.uuid === "dup-uuid")).toBe(false)
		// restored item appended
		expect(after[after.length - 1]!.data.uuid).toBe("restore-file-uuid")
	})

	it("does NOT call driveItemsQueryUpdateForNormalParent when parent uuid is null", async () => {
		const item = makeFileItem()
		const returned = { region: "us-east-1", ...item.data }

		mockAuthedSdkClient.restoreFile.mockResolvedValue(returned)
		mockUnwrappedFileIntoDriveItem.mockReturnValue({ type: "file", data: item.data })
		mockUnwrapParentUuid.mockReturnValue(null)

		await drive.restore({ item })

		expect(mockDriveItemsQueryUpdateForNormalParent).not.toHaveBeenCalled()
	})

	it("tells Photos of a restored directory", async () => {
		const item = makeDirItem({ uuid: "restore-dir-uuid" })

		mockAuthedSdkClient.restoreDir.mockResolvedValue({ ...item.data })
		mockUnwrappedDirIntoDriveItem.mockReturnValue({ type: "directory", data: item.data })

		await drive.restore({ item })

		expect(mockRestoreDirectoryToPhotos).toHaveBeenCalledExactlyOnceWith({
			dirUuid: "restore-dir-uuid",
			parentUuid: "parent-uuid-0001"
		})
	})

	it("throws 'Invalid item type' for sharedFile", async () => {
		const item = makeSharedFileItem()

		await expect(drive.restore({ item })).rejects.toThrow("Invalid item type")
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})
})

// ============================================================================
// Drive.trash
// ============================================================================

describe("drive.trash", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: mockAuthedSdkClient })
		mockUnwrapParentUuid.mockReturnValue("parent-uuid-0001")
	})

	it("global updater removes item from parent by uuid", async () => {
		const item = makeDirItem({ uuid: "trash-dir-uuid" })
		const returned = { ...item.data }

		mockAuthedSdkClient.trashDir.mockResolvedValue(returned)
		mockUnwrappedDirIntoDriveItem.mockReturnValue({ type: "directory", data: item.data })
		mockUnwrapParentUuid.mockReturnValue("parent-uuid-0001")

		await drive.trash({ item })

		const globalUpdate = mockDriveItemsQueryUpdateGlobal.mock.calls[0]

		expect(globalUpdate).toBeDefined()

		const updater = globalUpdate![0].updater as (prev: DriveItem[]) => DriveItem[]
		const other = makeDirItem({ uuid: "other-dir-uuid" })
		const after = updater([item, other])

		expect(after.some(i => i.data.uuid === "trash-dir-uuid")).toBe(false)
		expect(after.some(i => i.data.uuid === "other-dir-uuid")).toBe(true)
	})

	it("drops a trashed directory's photos from Photos and applies queued creates before removing", async () => {
		const item = makeDirItem({ uuid: "trash-dir-uuid" })

		mockAuthedSdkClient.trashDir.mockResolvedValue({ ...item.data })
		mockUnwrappedDirIntoDriveItem.mockReturnValue({ type: "directory", data: item.data })
		mockDriveItemsQueryUpdateGlobal.mockImplementationOnce(() => {
			expect(mockBatcherFlushNow).toHaveBeenCalledOnce()
		})

		await drive.trash({ item })

		expect(mockDriveItemsQueryUpdateGlobal).toHaveBeenCalled()
		expect(mockRemoveDirectoryFromPhotos).toHaveBeenCalledExactlyOnceWith({ dirUuid: "trash-dir-uuid" })
	})

	it("does not touch Photos when trashing a file (the uuid filter covers it)", async () => {
		const item = makeFileItem({ uuid: "trash-file-2" })

		mockAuthedSdkClient.trashFile.mockResolvedValue({ region: "us-east-1", ...item.data, trash: true })
		mockUnwrappedFileIntoDriveItem.mockReturnValue({ type: "file", data: { ...item.data, trash: true } as any })

		await drive.trash({ item })

		expect(mockRemoveDirectoryFromPhotos).not.toHaveBeenCalled()
	})

	it("does not optimistically touch the recents listing (relies on refetch-on-focus)", async () => {
		const item = makeFileItem({ uuid: "trash-file-uuid" })
		const trashed: DriveItem = { type: "file", data: { ...item.data, trash: true } as any }
		const returned = { region: "us-east-1", ...item.data, trash: true }

		mockAuthedSdkClient.trashFile.mockResolvedValue(returned)
		mockUnwrappedFileIntoDriveItem.mockReturnValue(trashed)

		await drive.trash({ item })

		const recentsUpdate = mockDriveItemsQueryUpdate.mock.calls.find(call => call[0]?.params?.path?.type === "recents")

		expect(recentsUpdate).toBeUndefined()
	})

	it("trash query updater appends item at end (idempotency on re-trash)", async () => {
		const item = makeFileItem({ uuid: "trash-file-uuid" })
		const returned = { region: "us-east-1", ...item.data, trash: true }
		const trashed: DriveItem = { type: "file", data: { ...item.data, trash: true } as any }

		mockAuthedSdkClient.trashFile.mockResolvedValue(returned)
		mockUnwrappedFileIntoDriveItem.mockReturnValue(trashed)

		await drive.trash({ item })

		const trashUpdate = mockDriveItemsQueryUpdate.mock.calls.find(call => call[0]?.params?.path?.type === "trash")

		expect(trashUpdate).toBeDefined()

		const updater = trashUpdate![0].updater as (prev: DriveItem[]) => DriveItem[]
		// Already in trash once → re-trash should still produce exactly one entry
		const after = updater([item])

		expect(after.filter(i => i.data.uuid === "trash-file-uuid")).toHaveLength(1)
		expect(after[after.length - 1]!.data.uuid).toBe("trash-file-uuid")
	})

	it("throws 'Invalid item type' for sharedRootDirectory", async () => {
		const item = makeSharedRootDirItem()

		await expect(drive.trash({ item })).rejects.toThrow("Invalid item type")
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})
})

// ============================================================================
// Drive.createDirectory
// ============================================================================

describe("drive.createDirectory", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: mockAuthedSdkClient })
	})

	it("creates under the given parent and updates that parent's listing", async () => {
		const parent = new MockAnyNormalDirDir({ uuid: "parent-dir-uuid" })
		const createdData = { uuid: "new-dir-uuid", size: 0n, decryptedMeta: { name: "NewDir" } }

		mockAuthedSdkClient.createDir.mockResolvedValue({ ...createdData })
		mockUnwrappedDirIntoDriveItem.mockReturnValue({ type: "directory", data: createdData } as any)
		mockUnwrapDirMeta.mockReturnValue({ uuid: "new-dir-uuid" })

		await drive.createDirectory({ parent: parent as any, name: "NewDir" })

		expect(mockAuthedSdkClient.createDir).toHaveBeenCalledWith(parent, "NewDir", undefined)
		expect(mockDriveItemsQueryUpdateForNormalParent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ parentUuid: "parent-dir-uuid" }))
	})

	it("post-create updater removes uuid-match and name-match before appending (dedup)", async () => {
		const createdData = {
			uuid: "new-dir-uuid",
			size: 0n,
			decryptedMeta: { name: "Report" },
			undecryptable: false
		}
		const existing = makeDirItem({ uuid: "old-dir-uuid", name: "report" }) // same name, lowercase
		const other = makeDirItem({ uuid: "other-dir-uuid", name: "notes" })

		mockAuthedSdkClient.createDir.mockResolvedValue({ ...createdData })
		const createdItem: DriveItem = { type: "directory", data: createdData as any }
		mockUnwrappedDirIntoDriveItem.mockReturnValue(createdItem)
		mockUnwrapDirMeta.mockReturnValue({ uuid: "new-dir-uuid" })

		await drive.createDirectory({ parent: new MockAnyNormalDirDir({ uuid: "parent-dir-uuid" }) as any, name: "Report" })

		const updateCall = mockDriveItemsQueryUpdateForNormalParent.mock.calls[0]

		expect(updateCall).toBeDefined()

		const updater = updateCall![0].updater as (prev: DriveItem[]) => DriveItem[]
		const after = updater([existing, other])

		// 'report' clashes with 'Report' (case-insensitive trim) → removed
		expect(after.some(i => i.data.uuid === "old-dir-uuid")).toBe(false)
		// other retained
		expect(after.some(i => i.data.uuid === "other-dir-uuid")).toBe(true)
		// new item appended
		expect(after[after.length - 1]).toBe(createdItem)
	})
})

// ============================================================================
// Drive.restoreFileVersion
// ============================================================================

describe("drive.restoreFileVersion", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: mockAuthedSdkClient })
		mockUnwrapParentUuid.mockReturnValue("parent-uuid-0001")
	})

	it("dedup updater removes items with same uuid", async () => {
		const version = { uuid: "version-uuid-0001", timestamp: 1000 } as any
		const item = makeFileItem({ uuid: "file-uuid-restore", name: "plan.docx" })
		const returned = { region: "us-east-1", ...item.data }
		const restoredData = { ...item.data }

		mockAuthedSdkClient.restoreFileVersion.mockResolvedValue(returned)
		mockUnwrappedFileIntoDriveItem.mockReturnValue({ type: "file", data: restoredData })

		await drive.restoreFileVersion({ item, version })

		const updateCall = mockDriveItemsQueryUpdateForNormalParent.mock.calls[0]

		expect(updateCall).toBeDefined()

		const updater = updateCall![0].updater as (prev: DriveItem[]) => DriveItem[]
		const dupByUuid = makeFileItem({ uuid: "file-uuid-restore", name: "plan.docx" })
		const other = makeFileItem({ uuid: "other-file-uuid", name: "readme.txt" })
		const after = updater([dupByUuid, other])

		// Duplicate by uuid removed
		expect(after.filter(i => i.data.uuid === "file-uuid-restore")).toHaveLength(1)
		expect(after[after.length - 1]!.data.uuid).toBe("file-uuid-restore")
		expect(after.some(i => i.data.uuid === "other-file-uuid")).toBe(true)
	})

	it("dedup updater removes items with same lowercased-trimmed name", async () => {
		const version = { uuid: "version-uuid-0001", timestamp: 1000 } as any
		const item = makeFileItem({ uuid: "file-uuid-restore", name: "Plan.docx" })
		const returned = { region: "us-east-1", ...item.data }
		const restoredData = { ...item.data }

		mockAuthedSdkClient.restoreFileVersion.mockResolvedValue(returned)
		mockUnwrappedFileIntoDriveItem.mockReturnValue({ type: "file", data: restoredData })

		await drive.restoreFileVersion({ item, version })

		const updateCall = mockDriveItemsQueryUpdateForNormalParent.mock.calls[0]
		const updater = updateCall![0].updater as (prev: DriveItem[]) => DriveItem[]

		// Different uuid but same name (different case) → dedup
		const nameCollision = makeFileItem({ uuid: "collision-uuid", name: "plan.docx" })
		const after = updater([nameCollision])

		expect(after.some(i => i.data.uuid === "collision-uuid")).toBe(false)
		expect(after[after.length - 1]!.data.uuid).toBe("file-uuid-restore")
	})

	it("restored item is appended at the end of the filtered list", async () => {
		const version = { uuid: "version-uuid-0001", timestamp: 1000 } as any
		const item = makeFileItem({ uuid: "file-uuid-restore", name: "plan.docx" })
		const returned = { region: "us-east-1", ...item.data }
		const restoredItem: DriveItem = { type: "file", data: { ...item.data } as any }

		mockAuthedSdkClient.restoreFileVersion.mockResolvedValue(returned)
		mockUnwrappedFileIntoDriveItem.mockReturnValue(restoredItem)

		await drive.restoreFileVersion({ item, version })

		const updateCall = mockDriveItemsQueryUpdateForNormalParent.mock.calls[0]
		const updater = updateCall![0].updater as (prev: DriveItem[]) => DriveItem[]

		const other = makeFileItem({ uuid: "other-file-uuid", name: "readme.txt" })
		const after = updater([other])

		expect(after[after.length - 1]).toBe(restoredItem)
	})

	it("throws 'Invalid item type' for directory", async () => {
		const item = makeDirItem()
		const version = { uuid: "version-uuid-0001", timestamp: 1000 } as any

		await expect(drive.restoreFileVersion({ item, version })).rejects.toThrow("Invalid item type")
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})
})

// ============================================================================
// Drive.emptyTrash
// ============================================================================

describe("drive.emptyTrash", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: mockAuthedSdkClient })
		mockAuthedSdkClient.emptyTrash.mockResolvedValue(undefined)
	})

	it("does NOT call cache.forgetItem when trash query is null/undefined", async () => {
		mockDriveItemsQueryGet.mockReturnValue(null)

		await drive.emptyTrash()

		expect(mockCacheForgetItem).not.toHaveBeenCalled()
	})

	it("calls cache.forgetItem once per item uuid when trash query has items", async () => {
		const item1 = makeFileItem({ uuid: "trashed-uuid-1" })
		const item2 = makeFileItem({ uuid: "trashed-uuid-2" })
		const item3 = makeDirItem({ uuid: "trashed-uuid-3" })

		mockDriveItemsQueryGet.mockReturnValue([item1, item2, item3])

		await drive.emptyTrash()

		expect(mockCacheForgetItem).toHaveBeenCalledTimes(3)
		expect(mockCacheForgetItem).toHaveBeenCalledWith("trashed-uuid-1")
		expect(mockCacheForgetItem).toHaveBeenCalledWith("trashed-uuid-2")
		expect(mockCacheForgetItem).toHaveBeenCalledWith("trashed-uuid-3")
	})

	it("trash query updater returns empty array after emptyTrash", async () => {
		mockDriveItemsQueryGet.mockReturnValue([makeFileItem({ uuid: "trashed-uuid-1" })])

		await drive.emptyTrash()

		const trashUpdate = mockDriveItemsQueryUpdate.mock.calls.find(call => call[0]?.params?.path?.type === "trash")

		expect(trashUpdate).toBeDefined()

		const updater = trashUpdate![0].updater as () => DriveItem[]
		const result = updater()

		expect(result).toEqual([])
	})
})

// ============================================================================
// Drive.removeShare
// ============================================================================

describe("drive.removeShare", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: mockAuthedSdkClient })
		mockAuthedSdkClient.removeSharedItem.mockResolvedValue(undefined)
	})

	it("throws 'Invalid item type' for directory type", async () => {
		const item = makeDirItem()

		await expect(drive.removeShare({ item })).rejects.toThrow("Invalid item type")
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("throws 'Invalid item type' for file type", async () => {
		const item = makeFileItem()

		await expect(drive.removeShare({ item })).rejects.toThrow("Invalid item type")
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("updates sharedOut and sharedIn for specific parentUuid (two calls with uuid)", async () => {
		const item = makeSharedRootFileItem()

		await drive.removeShare({ item, parentUuid: "parent-share-uuid" })

		const sharedOutWithParent = mockDriveItemsQueryUpdate.mock.calls.filter(
			call => call[0]?.params?.path?.type === "sharedOut" && call[0]?.params?.path?.uuid === "parent-share-uuid"
		)
		const sharedInWithParent = mockDriveItemsQueryUpdate.mock.calls.filter(
			call => call[0]?.params?.path?.type === "sharedIn" && call[0]?.params?.path?.uuid === "parent-share-uuid"
		)

		expect(sharedOutWithParent).toHaveLength(1)
		expect(sharedInWithParent).toHaveLength(1)
	})

	it("updates root-level sharedOut and sharedIn (uuid null) when no parentUuid", async () => {
		const item = makeSharedRootFileItem()

		await drive.removeShare({ item })

		const sharedOutRoot = mockDriveItemsQueryUpdate.mock.calls.filter(
			call => call[0]?.params?.path?.type === "sharedOut" && call[0]?.params?.path?.uuid === null
		)
		const sharedInRoot = mockDriveItemsQueryUpdate.mock.calls.filter(
			call => call[0]?.params?.path?.type === "sharedIn" && call[0]?.params?.path?.uuid === null
		)

		expect(sharedOutRoot).toHaveLength(1)
		expect(sharedInRoot).toHaveLength(1)
	})

	it("updaters filter by item.data.uuid", async () => {
		const item = makeSharedRootDirItem()

		await drive.removeShare({ item })

		// Pick any updater call
		const anyUpdate = mockDriveItemsQueryUpdate.mock.calls[0]

		expect(anyUpdate).toBeDefined()

		const updater = anyUpdate![0].updater as (prev: DriveItem[]) => DriveItem[]
		const other = makeSharedRootDirItem()
		;(other.data as any).uuid = "other-shared-uuid"

		const after = updater([item, other])

		expect(after.some(i => i.data.uuid === "sharedroot-uuid-0001")).toBe(false)
		expect(after.some(i => i.data.uuid === "other-shared-uuid")).toBe(true)
	})

	it("with parentUuid: updates both sharedOut/sharedIn for parentUuid AND root-level (4 total calls)", async () => {
		const item = makeSharedRootDirItem()

		await drive.removeShare({ item, parentUuid: "parent-share-uuid" })

		// With parentUuid: 2 calls for parentUuid + 2 calls for root (null) = 4
		expect(mockDriveItemsQueryUpdate).toHaveBeenCalledTimes(4)
	})
})

// ============================================================================
// Drive.getRootUuid
// ============================================================================

describe("drive.getRootUuid", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockCache.rootUuid = null
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: mockAuthedSdkClient })
		mockAuthedSdkClient.root.mockReturnValue({ uuid: "root-uuid-0001" })
	})

	it("returns cache.rootUuid without touching the SDK", async () => {
		mockCache.rootUuid = "root-uuid-cached"

		const result = await drive.getRootUuid()

		expect(mockGetSdkClients).not.toHaveBeenCalled()
		expect(mockAuthedSdkClient.root).not.toHaveBeenCalled()
		expect(result).toBe("root-uuid-cached")
	})

	it("returns an empty-string cache.rootUuid as-is", async () => {
		mockCache.rootUuid = ""

		const result = await drive.getRootUuid()

		expect(mockGetSdkClients).not.toHaveBeenCalled()
		expect(result).toBe("")
	})

	it("falls back to the SDK root when cache.rootUuid is null", async () => {
		const result = await drive.getRootUuid()

		expect(mockGetSdkClients).toHaveBeenCalledTimes(1)
		expect(mockAuthedSdkClient.root).toHaveBeenCalledTimes(1)
		expect(result).toBe("root-uuid-0001")
	})
})
