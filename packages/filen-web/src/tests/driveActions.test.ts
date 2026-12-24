import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type {
	Dir,
	DirPublicLinkRW,
	File,
	FilePublicLink,
	FileVersion,
	NormalDirsAndFiles,
	SharedFile,
	SharedRootDir,
	UserInfo,
	UuidStr
} from "@filen/sdk-rs"
import { asDirectoryOrFile, narrowItem, type DriveItem } from "@/features/drive/lib/item"
import type { ErrorDTO } from "@/lib/sdk/errors"

// The real sdk client module imports a Vite `?worker`, unresolvable under node vitest — mock it down
// to the ops these helpers call, mirroring queries/drive.test.ts's mock boundary.
const {
	renameDirectory,
	renameFile,
	moveDirectory,
	moveFile,
	trashDirectory,
	trashFile,
	restoreDirectory,
	restoreFile,
	deleteDirectoryPermanently,
	deleteFilePermanently,
	emptyTrashOp,
	setFavorited,
	setDirectoryColor,
	restoreFileVersionOp,
	deleteFileVersionOp,
	createDirectoryLink,
	createFileLink,
	updateDirectoryLink,
	updateFileLink,
	removeDirectoryLink,
	removeFileLink,
	getDirectoryLinkStatus,
	getFileLinkStatus,
	listDirectory
} = vi.hoisted(() => ({
	renameDirectory: vi.fn(),
	renameFile: vi.fn(),
	moveDirectory: vi.fn(),
	moveFile: vi.fn(),
	trashDirectory: vi.fn(),
	trashFile: vi.fn(),
	restoreDirectory: vi.fn(),
	restoreFile: vi.fn(),
	deleteDirectoryPermanently: vi.fn(),
	deleteFilePermanently: vi.fn(),
	emptyTrashOp: vi.fn(),
	setFavorited: vi.fn(),
	setDirectoryColor: vi.fn(),
	restoreFileVersionOp: vi.fn(),
	deleteFileVersionOp: vi.fn(),
	createDirectoryLink: vi.fn(),
	createFileLink: vi.fn(),
	updateDirectoryLink: vi.fn(),
	updateFileLink: vi.fn(),
	removeDirectoryLink: vi.fn(),
	removeFileLink: vi.fn(),
	getDirectoryLinkStatus: vi.fn(),
	getFileLinkStatus: vi.fn(),
	listDirectory: vi.fn<(target: unknown) => Promise<NormalDirsAndFiles>>()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		renameDirectory,
		renameFile,
		moveDirectory,
		moveFile,
		trashDirectory,
		trashFile,
		restoreDirectory,
		restoreFile,
		deleteDirectoryPermanently,
		deleteFilePermanently,
		emptyTrash: emptyTrashOp,
		setFavorited,
		setDirectoryColor,
		restoreFileVersionOp,
		deleteFileVersionOp,
		createDirectoryLink,
		createFileLink,
		updateDirectoryLink,
		updateFileLink,
		removeDirectoryLink,
		removeFileLink,
		getDirectoryLinkStatus,
		getFileLinkStatus,
		listDirectory
	}
}))

// A bare, unconfigured QueryClient stands in for the real singleton — same rationale as
// queries/drive.test.ts: these helpers only need genuine setQueryData/getQueryData cache mechanics,
// never the production client's OPFS-backed persistence pipeline.
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { queryClient as testQueryClient } from "@/queries/client"
import { persister } from "@/queries/persist"
import { subscribeBranchChanges, type BranchChange } from "@/features/drive/lib/branchChanges"
import { ACCOUNT_QUERY_KEY } from "@/queries/account"
import { socketAuthenticated } from "@/lib/sdk/socketSession"
import {
	discardListingPatches,
	driveItemLinkStatusQueryKey,
	driveListingQueryKey,
	driveListingQueryOptions,
	driveNamesQueryKey,
	type DriveItemLinkStatus
} from "@/features/drive/queries/drive"
import {
	createLink,
	deleteItemsPermanently,
	deleteVersion,
	deleteVersions,
	disableLink,
	disableLinks,
	emptyTrash,
	moveItems,
	patchFavoritesListing,
	renameItem,
	renameItems,
	restoreItems,
	restoreVersion,
	setColor,
	setFavoritedItems,
	toggleFavorite,
	trashItems,
	updateLink,
	type DirectoryItem,
	type FileItem
} from "@/features/drive/lib/actions"
import { testUuid } from "@/tests/support/uuid"
import { receiverRole } from "@/tests/fixtures/sdk"
import type { DirectoryProgress } from "@/features/drive/lib/directoryProgress"
import { hasUnloadHold } from "@/lib/unloadGuard"

beforeEach(() => {
	vi.clearAllMocks()
	testQueryClient.clear()
	discardListingPatches()
})

const ROOT_UUID = testUuid("root")
const OTHER_PARENT_UUID = testUuid("other-parent")

// Storage used moved on the server; the account is marked for the next focus or mount to read.
function accountInvalidated(): boolean {
	return testQueryClient.getQueryCache().find({ queryKey: ACCOUNT_QUERY_KEY, exact: true })?.state.isInvalidated ?? false
}

function seedRootUuid(uuid: UuidStr = ROOT_UUID): void {
	testQueryClient.setQueryData<UserInfo>(ACCOUNT_QUERY_KEY, { rootDirUuid: uuid } as UserInfo)
}

function mockDir(overrides: Partial<Dir> = {}): Dir {
	return {
		uuid: testUuid("dir"),
		parent: OTHER_PARENT_UUID,
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name: "Documents" } },
		...overrides
	}
}

function mockFile(overrides: Partial<File> = {}): File {
	return {
		uuid: testUuid("file"),
		stableUUID: undefined,
		parent: OTHER_PARENT_UUID,
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: {
			type: "decoded",
			data: { name: "report.pdf", mime: "application/pdf", modified: 1_700_000_000_000n, size: 1_024n, key: "key", version: 2 }
		},
		...overrides
	}
}

function dirItem(overrides: Partial<Dir> = {}): DirectoryItem {
	const item = narrowItem(mockDir(overrides))
	if (item.type !== "directory") {
		throw new Error("expected a directory arm")
	}
	return item
}

function fileItem(overrides: Partial<File> = {}): FileItem {
	const item = narrowItem(mockFile(overrides))
	if (item.type !== "file") {
		throw new Error("expected a file arm")
	}
	return item
}

function mockVersion(overrides: Partial<FileVersion> = {}): FileVersion {
	return {
		bucket: "filen-1",
		region: "de-1",
		chunks: 1n,
		size: 512n,
		metadata: {
			type: "decoded",
			data: { name: "report.pdf", mime: "application/pdf", modified: 1_600_000_000_000n, size: 512n, key: "old-key", version: 2 }
		},
		timestamp: 1_600_000_000_000n,
		uuid: testUuid("version"),
		// The FILE's whole-life id, identical for every version of it — never the version's own uuid.
		stableUUID: testUuid("file"),
		...overrides
	}
}

function mockDirLink(overrides: Partial<DirPublicLinkRW> = {}): DirPublicLinkRW {
	return {
		linkUuid: testUuid("dir-link"),
		linkKey: "dir-link-key",
		linkKeyVersion: 1,
		password: { type: "none" },
		expiration: "never",
		enableDownload: true,
		salt: "dir-salt",
		...overrides
	}
}

function mockFileLink(overrides: Partial<FilePublicLink> = {}): FilePublicLink {
	return {
		linkUuid: testUuid("file-link"),
		password: { type: "none" },
		expiration: "never",
		downloadable: true,
		salt: "file-salt",
		...overrides
	}
}

// Worker-boundary errors arrive as plain DTOs (the Comlink proxy throws toErrorDTO output) — mirrors
// createDirectory.test.ts's sdkDto fixture.
function sdkDto(kind: string): ErrorDTO {
	return { species: "sdk", kind, message: `${kind} message`, label: `${kind} label` }
}

function linkNotFoundDto(): ErrorDTO {
	return { ...sdkDto("Server"), serverCode: "public_link_not_found" }
}

function driveListing(uuid: string | null) {
	return driveListingQueryKey({ variant: "drive", uuid })
}

function trashListing() {
	return driveListingQueryKey({ variant: "trash", uuid: null })
}

function favoritesListing() {
	return driveListingQueryKey({ variant: "favorites", uuid: null })
}

function linksListing() {
	return driveListingQueryKey({ variant: "links", uuid: null })
}

describe("renameItems", () => {
	it("writes a listing once for all of its renamed items", async () => {
		const uuids = [testUuid("a"), testUuid("b"), testUuid("c")]
		const items = uuids.map(uuid => dirItem({ uuid }))
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), items)
		renameDirectory.mockImplementation((dir: Dir, name: string) =>
			Promise.resolve({ ...dir, meta: { type: "decoded" as const, data: { name } } })
		)
		let writes = 0
		onTestFinished(
			testQueryClient.getQueryCache().subscribe(event => {
				if (event.type === "updated" && event.action.type === "success") {
					writes++
				}
			})
		)

		const outcome = await renameItems(items, new Map(uuids.map((uuid, index) => [uuid, `New ${String(index)}`])))

		expect(outcome.succeeded).toHaveLength(3)
		expect(
			testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))?.map(item => item.data.decryptedMeta?.name)
		).toEqual(["New 0", "New 1", "New 2"])
		expect(writes).toBe(1)
	})
})

describe("renameItem", () => {
	it("renames a directory, upserts the patched listing (root-normalized), and invalidates the names cache", async () => {
		seedRootUuid()
		const invalidateSpy = vi.spyOn(testQueryClient, "invalidateQueries")
		const original = dirItem({ uuid: testUuid("a"), parent: ROOT_UUID, meta: { type: "decoded", data: { name: "Old" } } })
		testQueryClient.setQueryData(driveListing(null), [original])
		renameDirectory.mockResolvedValueOnce(
			mockDir({ uuid: testUuid("a"), parent: ROOT_UUID, meta: { type: "decoded", data: { name: "New" } } })
		)

		const outcome = await renameItem(original, "New")

		expect(outcome.status).toBe("success")
		expect(renameDirectory).toHaveBeenCalledExactlyOnceWith(original.data, "New")
		const patched = testQueryClient.getQueryData<DriveItem[]>(driveListing(null))
		expect(patched).toHaveLength(1)
		expect(patched?.[0]?.data.decryptedMeta?.name).toBe("New")
		expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({ queryKey: ["drive", "names"] })
	})

	it("renames a file via renameFile, not renameDirectory", async () => {
		seedRootUuid()
		const original = fileItem({ uuid: testUuid("f"), parent: OTHER_PARENT_UUID })
		renameFile.mockResolvedValueOnce(
			mockFile({
				uuid: testUuid("f"),
				parent: OTHER_PARENT_UUID,
				meta: {
					type: "decoded",
					data: { name: "renamed.pdf", mime: "application/pdf", modified: 1n, size: 1n, key: "k", version: 2 }
				}
			})
		)

		const outcome = await renameItem(original, "renamed.pdf")

		expect(outcome.status).toBe("success")
		expect(renameFile).toHaveBeenCalledExactlyOnceWith(original.data, "renamed.pdf")
		expect(moveDirectory).not.toHaveBeenCalled()
	})

	it("replaces (not duplicates) a stale cached row on the item's own uuid, taking only its name", async () => {
		seedRootUuid()
		const stale = dirItem({ uuid: testUuid("a"), parent: OTHER_PARENT_UUID, favorited: true })
		const sibling = dirItem({
			uuid: testUuid("sibling"),
			parent: OTHER_PARENT_UUID,
			meta: { type: "decoded", data: { name: "Sibling" } }
		})
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [stale, sibling])
		renameDirectory.mockResolvedValueOnce(
			mockDir({
				uuid: testUuid("a"),
				parent: OTHER_PARENT_UUID,
				favorited: false,
				meta: { type: "decoded", data: { name: "Renamed" } }
			})
		)

		await renameItem(stale, "Renamed")

		const patched = testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))
		expect(patched).toHaveLength(2)
		expect(patched?.find(i => i.data.uuid === testUuid("a"))?.data).toMatchObject({
			favorited: true,
			decryptedMeta: { name: "Renamed" }
		})
	})

	it("returns an error outcome without patching the listing or invalidating names on rejection", async () => {
		seedRootUuid()
		const invalidateSpy = vi.spyOn(testQueryClient, "invalidateQueries")
		const original = dirItem({ uuid: testUuid("a"), parent: OTHER_PARENT_UUID })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [original])
		const dto = sdkDto("DirRenameFileExists")
		renameDirectory.mockRejectedValueOnce(dto)

		const outcome = await renameItem(original, "New")

		expect(outcome).toEqual({ status: "error", dto })
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))).toEqual([original])
		expect(invalidateSpy).not.toHaveBeenCalled()
	})

	it("normalizes a plain Error rejection through asErrorDTO", async () => {
		seedRootUuid()
		const original = fileItem({ uuid: testUuid("f") })
		renameFile.mockRejectedValueOnce(new Error("network lost"))

		const outcome = await renameItem(original, "New")

		expect(outcome).toEqual({ status: "error", dto: { species: "plain", message: "network lost", label: "network lost" } })
	})

	// A rename never changes listing membership (same uuid, same parent) — unlike the narrow
	// per-parent patch this replaces, a global replace-in-place also reaches a favorited/recent copy
	// of the same item cached under a different listing key.
	it("fans a rename out to every cached listing the item appears in, including favorites", async () => {
		seedRootUuid()
		const original = dirItem({ uuid: testUuid("a"), parent: OTHER_PARENT_UUID, meta: { type: "decoded", data: { name: "Old" } } })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [original])
		testQueryClient.setQueryData(favoritesListing(), [original])
		renameDirectory.mockResolvedValueOnce(
			mockDir({ uuid: testUuid("a"), parent: OTHER_PARENT_UUID, meta: { type: "decoded", data: { name: "New" } } })
		)

		await renameItem(original, "New")

		const parentListing = testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))
		const favorites = testQueryClient.getQueryData<DriveItem[]>(favoritesListing())
		expect(parentListing?.[0]?.data.decryptedMeta?.name).toBe("New")
		expect(favorites?.[0]?.data.decryptedMeta?.name).toBe("New")
	})

	it("still resolves a success outcome even when the background names-cache invalidation rejects", async () => {
		seedRootUuid()
		const original = dirItem({ uuid: testUuid("a"), parent: OTHER_PARENT_UUID })
		renameDirectory.mockResolvedValueOnce(mockDir({ uuid: testUuid("a"), parent: OTHER_PARENT_UUID }))
		// renameItem deliberately doesn't await this (fire-and-forget) — the inline catch below only
		// defuses the test process's own unhandledRejection reporting for this discarded promise, it
		// does not give renameItem itself a handler.
		vi.spyOn(testQueryClient, "invalidateQueries").mockImplementationOnce(() => {
			const rejected = Promise.reject(new Error("names invalidation failed"))
			rejected.catch(() => undefined)
			return rejected
		})

		const outcome = await renameItem(original, "New")

		expect(outcome.status).toBe("success")
	})
})

// A route through the directory follows it (branchChanges.ts); a file is never on a route.
describe("branch changes", () => {
	function recordBranchChanges(): BranchChange[] {
		const changes: BranchChange[] = []
		const unsubscribe = subscribeBranchChanges(change => {
			changes.push(change)
		})

		onTestFinished(unsubscribe)

		return changes
	}

	it("announces a moved directory with its new parent, root-normalized", async () => {
		seedRootUuid()
		const changes = recordBranchChanges()
		const item = dirItem({ uuid: testUuid("a"), parent: OTHER_PARENT_UUID })
		moveDirectory.mockResolvedValueOnce(mockDir({ uuid: testUuid("a"), parent: ROOT_UUID }))

		await moveItems([item], null)

		expect(changes).toEqual([{ type: "moved", uuid: testUuid("a"), parentUuid: null }])
	})

	it("announces a trashed directory, and nothing for a trashed file", async () => {
		const changes = recordBranchChanges()
		trashDirectory.mockResolvedValueOnce(mockDir({ uuid: testUuid("a"), parent: "trash" }))
		trashFile.mockResolvedValueOnce(mockFile({ uuid: testUuid("f"), parent: "trash" }))

		await trashItems([dirItem({ uuid: testUuid("a") }), fileItem({ uuid: testUuid("f") })])

		expect(changes).toEqual([{ type: "trashed", uuid: testUuid("a") }])
	})
})

describe("moveItems", () => {
	it("moves a single directory: removes it from the old parent's listing, upserts it into the new one", async () => {
		seedRootUuid()
		const item = dirItem({ uuid: testUuid("a"), parent: OTHER_PARENT_UUID })
		const sibling = dirItem({ uuid: testUuid("sibling"), parent: OTHER_PARENT_UUID })
		const targetUuid = testUuid("target")
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [item, sibling])
		testQueryClient.setQueryData(driveListing(targetUuid), [])
		moveDirectory.mockResolvedValueOnce(mockDir({ uuid: testUuid("a"), parent: targetUuid }))

		const result = await moveItems([item], targetUuid)

		expect(result.succeeded).toEqual([item])
		expect(result.failed).toEqual([])
		expect(moveDirectory).toHaveBeenCalledExactlyOnceWith(item.data, targetUuid)
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))).toEqual([sibling])
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(targetUuid))?.map(i => i.data.uuid)).toEqual([testUuid("a")])
	})

	it("root-normalizes both ends: moving out of the drive root and into it", async () => {
		seedRootUuid()
		const item = dirItem({ uuid: testUuid("a"), parent: ROOT_UUID })
		testQueryClient.setQueryData(driveListing(null), [item])
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [])
		moveDirectory.mockResolvedValueOnce(mockDir({ uuid: testUuid("a"), parent: OTHER_PARENT_UUID }))

		await moveItems([item], OTHER_PARENT_UUID)

		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(null))).toEqual([])
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))?.map(i => i.data.uuid)).toEqual([testUuid("a")])

		// Moving a second item back to the root: targetParentUuid null must land on the SAME null-keyed
		// key as the root-normalized real uuid above, not a literal "null" segment.
		const second = dirItem({ uuid: testUuid("b"), parent: OTHER_PARENT_UUID })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [second])
		moveDirectory.mockResolvedValueOnce(mockDir({ uuid: testUuid("b"), parent: ROOT_UUID }))

		await moveItems([second], null)

		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(null))?.map(i => i.data.uuid)).toEqual([testUuid("b")])
	})

	it("moving into a directory nobody has read leaves it unread, so its first open reads it whole", async () => {
		seedRootUuid()
		const item = dirItem({ uuid: testUuid("a"), parent: OTHER_PARENT_UUID })
		const targetUuid = testUuid("unread-target")
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [item])
		moveDirectory.mockResolvedValueOnce(mockDir({ uuid: testUuid("a"), parent: targetUuid }))

		await moveItems([item], targetUuid)

		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))).toEqual([])
		expect(testQueryClient.getQueryCache().find({ queryKey: driveListing(targetUuid), exact: true })).toBeUndefined()
	})

	it("keeps a moved favorite in the Favorites listing with its new parent", async () => {
		seedRootUuid()
		const item = fileItem({ uuid: testUuid("f"), parent: OTHER_PARENT_UUID, favorited: true })
		const targetUuid = testUuid("target")
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [item])
		testQueryClient.setQueryData(favoritesListing(), [item])
		moveFile.mockResolvedValueOnce(mockFile({ uuid: testUuid("f"), parent: targetUuid, favorited: true }))

		await moveItems([item], targetUuid)

		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))).toEqual([])
		expect(testQueryClient.getQueryData<DriveItem[]>(favoritesListing())?.map(i => [i.data.uuid, i.data.parent])).toEqual([
			[testUuid("f"), targetUuid]
		])
	})

	it("moves a file via moveFile, not moveDirectory", async () => {
		seedRootUuid()
		const item = fileItem({ uuid: testUuid("f"), parent: OTHER_PARENT_UUID })
		moveFile.mockResolvedValueOnce(mockFile({ uuid: testUuid("f"), parent: testUuid("target") }))

		await moveItems([item], testUuid("target"))

		expect(moveFile).toHaveBeenCalledExactlyOnceWith(item.data, testUuid("target"))
		expect(moveDirectory).not.toHaveBeenCalled()
	})

	it("partial success: one item moves, a sibling's rejection lands in failed without aborting or undoing the first", async () => {
		seedRootUuid()
		const ok = dirItem({ uuid: testUuid("ok"), parent: OTHER_PARENT_UUID })
		const bad = dirItem({ uuid: testUuid("bad"), parent: OTHER_PARENT_UUID })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [ok, bad])
		const targetUuid = testUuid("target")
		testQueryClient.setQueryData(driveListing(targetUuid), [])
		const dto = sdkDto("MoveIntoSelf")
		// items.map dispatches synchronously in array order (each callback's first `await` is the
		// moveDirectory call itself), so [ok, bad] queues these two outcomes in the same order.
		moveDirectory.mockResolvedValueOnce(mockDir({ uuid: testUuid("ok"), parent: targetUuid })).mockRejectedValueOnce(dto)

		const result = await moveItems([ok, bad], targetUuid)

		expect(result.succeeded).toEqual([ok])
		expect(result.failed).toEqual([{ item: bad, error: dto }])
		const oldParent = testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))
		expect(oldParent?.map(i => i.data.uuid)).toEqual([testUuid("bad")]) // only the failed one remains
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(targetUuid))?.map(i => i.data.uuid)).toEqual([testUuid("ok")])
	})

	it("resolves to an empty split on an empty selection without calling the worker", async () => {
		seedRootUuid()

		const result = await moveItems([], testUuid("target"))

		expect(result).toEqual({ succeeded: [], failed: [] })
		expect(moveDirectory).not.toHaveBeenCalled()
		expect(moveFile).not.toHaveBeenCalled()
	})

	it("renames a Keep both item where it is, then moves it under that name", async () => {
		seedRootUuid()
		const item = fileItem({ uuid: testUuid("kept"), parent: OTHER_PARENT_UUID })
		const renamed = mockFile({
			uuid: testUuid("kept"),
			meta: {
				type: "decoded",
				data: {
					name: "report (1).pdf",
					mime: "application/pdf",
					modified: 1_700_000_000_000n,
					size: 1_024n,
					key: "key",
					version: 2
				}
			}
		})
		const targetUuid = testUuid("target")
		renameFile.mockResolvedValueOnce(renamed)
		moveFile.mockResolvedValueOnce({ ...renamed, parent: targetUuid })

		const result = await moveItems([item], targetUuid, undefined, new Map([[item.data.uuid, "report (1).pdf"]]))

		expect(result.failed).toEqual([])
		expect(renameFile).toHaveBeenCalledExactlyOnceWith(item.data, "report (1).pdf")
		expect(moveFile.mock.calls[0]?.[0]).toEqual(narrowItem(renamed).data)
	})

	it("names a Keep both item back when its move fails after the rename", async () => {
		seedRootUuid()
		const item = fileItem({ uuid: testUuid("back"), parent: OTHER_PARENT_UUID })
		const renamed = mockFile({
			uuid: testUuid("back"),
			meta: {
				type: "decoded",
				data: {
					name: "report (1).pdf",
					mime: "application/pdf",
					modified: 1_700_000_000_000n,
					size: 1_024n,
					key: "key",
					version: 2
				}
			}
		})
		renameFile.mockResolvedValueOnce(renamed).mockResolvedValueOnce(mockFile({ uuid: testUuid("back") }))
		moveFile.mockRejectedValueOnce(new Error("taken"))

		const result = await moveItems([item], testUuid("target"), undefined, new Map([[item.data.uuid, "report (1).pdf"]]))

		expect(result.failed).toHaveLength(1)
		expect(renameFile).toHaveBeenCalledTimes(2)
		expect(renameFile.mock.calls[1]?.[1]).toBe("report.pdf")
	})
})

describe("trashItems", () => {
	it("removes the item from every listing it was cached in — drive, favorites, and a differently-scoped drive listing", async () => {
		const item = dirItem({ uuid: testUuid("a") })
		const other = dirItem({ uuid: testUuid("other") })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [item, other])
		testQueryClient.setQueryData(favoritesListing(), [item])
		testQueryClient.setQueryData(driveListing(null), [item])
		trashDirectory.mockResolvedValueOnce(mockDir({ uuid: testUuid("a"), parent: "trash" }))

		const result = await trashItems([item])

		expect(result.succeeded).toEqual([item])
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))).toEqual([other])
		expect(testQueryClient.getQueryData<DriveItem[]>(favoritesListing())).toEqual([])
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(null))).toEqual([])
	})

	// The item does not merely vanish — it MOVES into the trash listing. Removing it there too (which the
	// fan-out above does on its own) leaves an already-open /trash blank until its next refetch.
	it("splices the trashed item INTO an already-fetched trash listing, carrying the SDK's post-trash shape", async () => {
		const item = fileItem({ uuid: testUuid("f") })
		testQueryClient.setQueryData(trashListing(), [])
		testQueryClient.setQueryData(driveListing(null), [item])
		trashFile.mockResolvedValueOnce(mockFile({ uuid: testUuid("f"), parent: "trash" }))

		await trashItems([item])

		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(null))).toEqual([])
		const trashed = testQueryClient.getQueryData<DriveItem[]>(trashListing())

		expect(trashed?.map(i => i.data.uuid)).toEqual([testUuid("f")])
		expect(trashed?.[0]?.data.parent).toBe("trash")
	})

	it("never conjures a trash listing nobody has opened", async () => {
		const item = fileItem({ uuid: testUuid("f") })
		trashFile.mockResolvedValueOnce(mockFile({ uuid: testUuid("f"), parent: "trash" }))

		await trashItems([item])

		expect(testQueryClient.getQueryData<DriveItem[]>(trashListing())).toBeUndefined()
	})

	it("dedups by uuid in the trash listing — trashing a row it already holds leaves exactly one", async () => {
		const item = fileItem({ uuid: testUuid("f") })
		testQueryClient.setQueryData(trashListing(), [item])
		trashFile.mockResolvedValueOnce(mockFile({ uuid: testUuid("f"), parent: "trash" }))

		await trashItems([item])

		expect(testQueryClient.getQueryData<DriveItem[]>(trashListing())?.map(i => i.data.uuid)).toEqual([testUuid("f")])
	})

	it("trashes a file via trashFile, not trashDirectory", async () => {
		const item = fileItem({ uuid: testUuid("f") })
		trashFile.mockResolvedValueOnce(mockFile({ uuid: testUuid("f") }))

		await trashItems([item])

		expect(trashFile).toHaveBeenCalledExactlyOnceWith(item.data)
		expect(trashDirectory).not.toHaveBeenCalled()
	})

	it("a rejected item is reported as failed and stays wherever it was cached", async () => {
		const item = dirItem({ uuid: testUuid("a") })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [item])
		const dto = sdkDto("Forbidden")
		trashDirectory.mockRejectedValueOnce(dto)

		const result = await trashItems([item])

		expect(result.failed).toEqual([{ item, error: dto }])
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))).toEqual([item])
	})
})

describe("restoreItems", () => {
	it("moves the item from the trash listing into its restored (root-normalized) destination — no self-clobber", async () => {
		seedRootUuid()
		const trashed = dirItem({ uuid: testUuid("a") })
		const siblingInTrash = dirItem({ uuid: testUuid("sibling") })
		testQueryClient.setQueryData(trashListing(), [trashed, siblingInTrash])
		testQueryClient.setQueryData(driveListing(null), [])
		restoreDirectory.mockResolvedValueOnce(mockDir({ uuid: testUuid("a"), parent: ROOT_UUID }))

		const result = await restoreItems([trashed])

		expect(result.succeeded).toEqual([trashed])
		expect(testQueryClient.getQueryData<DriveItem[]>(trashListing())).toEqual([siblingInTrash])
		const destination = testQueryClient.getQueryData<DriveItem[]>(driveListing(null))
		expect(destination?.map(i => i.data.uuid)).toEqual([testUuid("a")]) // present, not stripped back out
	})

	it("restoring into a directory nobody has read leaves it unread", async () => {
		seedRootUuid()
		const trashed = dirItem({ uuid: testUuid("a") })
		testQueryClient.setQueryData(trashListing(), [trashed])
		restoreDirectory.mockResolvedValueOnce(mockDir({ uuid: testUuid("a"), parent: OTHER_PARENT_UUID }))

		await restoreItems([trashed])

		expect(testQueryClient.getQueryData<DriveItem[]>(trashListing())).toEqual([])
		expect(testQueryClient.getQueryCache().find({ queryKey: driveListing(OTHER_PARENT_UUID), exact: true })).toBeUndefined()
	})

	// The server restores the shares, while trashing took the row out of the cached listing.
	it("marks a cached Shared by me root stale without reading it, and never creates one", async () => {
		const sharedOutRoot = driveListingQueryKey({ variant: "sharedOut", uuid: null })
		const items = [fileItem({ uuid: testUuid("f") }), fileItem({ uuid: testUuid("g") })]
		restoreFile.mockImplementation((file: File) => Promise.resolve(mockFile({ uuid: file.uuid })))

		await restoreItems(items)
		expect(testQueryClient.getQueryState(sharedOutRoot)).toBeUndefined()

		testQueryClient.setQueryData(sharedOutRoot, [])
		await restoreItems(items)

		expect(testQueryClient.getQueryState(sharedOutRoot)?.isInvalidated).toBe(true)
		expect(testQueryClient.getQueryState(sharedOutRoot)?.fetchStatus).toBe("idle")
	})

	// The server restores the shares of its contents after its answer, so a read soon after may miss them.
	it("marks the Shared by me root stale once more a while after the last directory restored, not after a file", async () => {
		vi.useFakeTimers()

		try {
			const sharedOutRoot = driveListingQueryKey({ variant: "sharedOut", uuid: null })
			const invalidated = (): boolean | undefined => testQueryClient.getQueryState(sharedOutRoot)?.isInvalidated
			const readAgain = (): void => {
				testQueryClient.setQueryData(sharedOutRoot, [])
			}

			restoreFile.mockImplementation((file: File) => Promise.resolve(mockFile({ uuid: file.uuid })))
			restoreDirectory.mockImplementation((dir: Dir) => Promise.resolve(mockDir({ uuid: dir.uuid })))

			readAgain()
			await restoreItems([fileItem({ uuid: testUuid("f") })])
			readAgain()
			await vi.advanceTimersByTimeAsync(60_000)
			expect(invalidated()).toBe(false)

			await restoreItems([dirItem({ uuid: testUuid("d1") })])
			await vi.advanceTimersByTimeAsync(20_000)
			await restoreItems([dirItem({ uuid: testUuid("d2") })])
			readAgain()
			await vi.advanceTimersByTimeAsync(20_000)
			expect(invalidated()).toBe(false)

			await vi.advanceTimersByTimeAsync(10_000)
			expect(invalidated()).toBe(true)

			readAgain()
			await vi.advanceTimersByTimeAsync(60_000)
			expect(invalidated()).toBe(false)

			await restoreItems([dirItem({ uuid: testUuid("d1") })])
			readAgain()
			discardListingPatches()
			await vi.advanceTimersByTimeAsync(60_000)
			expect(invalidated()).toBe(false)
		} finally {
			vi.useRealTimers()
		}
	})

	it("restores a file via restoreFile, not restoreDirectory", async () => {
		const item = fileItem({ uuid: testUuid("f") })
		restoreFile.mockResolvedValueOnce(mockFile({ uuid: testUuid("f"), parent: OTHER_PARENT_UUID }))

		await restoreItems([item])

		expect(restoreFile).toHaveBeenCalledExactlyOnceWith(item.data)
		expect(restoreDirectory).not.toHaveBeenCalled()
	})

	it("a failed restore is reported without touching either listing", async () => {
		const trashed = dirItem({ uuid: testUuid("a") })
		testQueryClient.setQueryData(trashListing(), [trashed])
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [])
		const dto = sdkDto("NotFound")
		restoreDirectory.mockRejectedValueOnce(dto)

		const result = await restoreItems([trashed])

		expect(result.failed).toEqual([{ item: trashed, error: dto }])
		expect(testQueryClient.getQueryData<DriveItem[]>(trashListing())).toEqual([trashed])
	})
})

describe("deleteItemsPermanently", () => {
	it("removes the item from every cached listing globally", async () => {
		const item = fileItem({ uuid: testUuid("f") })
		const other = fileItem({ uuid: testUuid("other") })
		testQueryClient.setQueryData(trashListing(), [item, other])
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [item])
		deleteFilePermanently.mockResolvedValueOnce(undefined)

		seedRootUuid()

		const result = await deleteItemsPermanently([item])

		expect(result.succeeded).toEqual([item])
		expect(accountInvalidated()).toBe(true)
		expect(testQueryClient.getQueryData<DriveItem[]>(trashListing())).toEqual([other])
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))).toEqual([])
	})

	it("deletes a directory via deleteDirectoryPermanently, not deleteFilePermanently", async () => {
		const item = dirItem({ uuid: testUuid("a") })
		deleteDirectoryPermanently.mockResolvedValueOnce(undefined)

		await deleteItemsPermanently([item])

		expect(deleteDirectoryPermanently).toHaveBeenCalledExactlyOnceWith(item.data)
		expect(deleteFilePermanently).not.toHaveBeenCalled()
	})

	it("a failed delete is reported without removing the item from its listing", async () => {
		const item = dirItem({ uuid: testUuid("a") })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [item])
		const dto = sdkDto("Forbidden")
		deleteDirectoryPermanently.mockRejectedValueOnce(dto)
		seedRootUuid()

		const result = await deleteItemsPermanently([item])

		expect(result.failed).toEqual([{ item, error: dto }])
		expect(accountInvalidated()).toBe(false)
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))).toEqual([item])
	})
})

describe("emptyTrash", () => {
	it("clears only the trash listing's exact key, leaving other variants untouched", async () => {
		const trashedItem = dirItem({ uuid: testUuid("a") })
		const driveItemFixture = dirItem({ uuid: testUuid("b") })
		testQueryClient.setQueryData(trashListing(), [trashedItem])
		testQueryClient.setQueryData(driveListing(null), [driveItemFixture])
		testQueryClient.setQueryData(favoritesListing(), [driveItemFixture])
		emptyTrashOp.mockResolvedValueOnce(undefined)
		seedRootUuid()

		const outcome = await emptyTrash()

		expect(outcome).toEqual({ status: "success" })
		expect(accountInvalidated()).toBe(true)
		expect(testQueryClient.getQueryData(trashListing())).toEqual([])
		expect(testQueryClient.getQueryData(driveListing(null))).toEqual([driveItemFixture])
		expect(testQueryClient.getQueryData(favoritesListing())).toEqual([driveItemFixture])
	})

	it("returns an error outcome and leaves the trash listing untouched on rejection", async () => {
		const trashedItem = dirItem({ uuid: testUuid("a") })
		testQueryClient.setQueryData(trashListing(), [trashedItem])
		const dto = sdkDto("Forbidden")
		emptyTrashOp.mockRejectedValueOnce(dto)
		seedRootUuid()

		const outcome = await emptyTrash()

		expect(outcome).toEqual({ status: "error", dto })
		expect(accountInvalidated()).toBe(false)
		expect(testQueryClient.getQueryData(trashListing())).toEqual([trashedItem])
	})
})

describe("toggleFavorite", () => {
	it("favoriting adds the item to the favorites listing and flips the flag everywhere else it's cached", async () => {
		const item = dirItem({ uuid: testUuid("a"), favorited: false })
		const other = dirItem({ uuid: testUuid("other"), favorited: false })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [item, other])
		testQueryClient.setQueryData(favoritesListing(), [])
		setFavorited.mockResolvedValueOnce({ type: "dir", ...mockDir({ uuid: testUuid("a"), favorited: true }) })

		const outcome = await toggleFavorite(item)

		expect(outcome.status).toBe("success")
		expect(setFavorited).toHaveBeenCalledExactlyOnceWith(item.data, true)
		expect(
			testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))?.find(i => i.data.uuid === testUuid("a"))?.data
				.favorited
		).toBe(true)
		expect(
			testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))?.find(i => i.data.uuid === testUuid("other"))?.data
				.favorited
		).toBe(false)
		expect(testQueryClient.getQueryData<DriveItem[]>(favoritesListing())?.map(i => i.data.uuid)).toEqual([testUuid("a")])
	})

	it("unfavoriting removes the item from the favorites listing", async () => {
		const item = dirItem({ uuid: testUuid("a"), favorited: true })
		const other = dirItem({ uuid: testUuid("other"), favorited: true })
		testQueryClient.setQueryData(favoritesListing(), [item, other])
		setFavorited.mockResolvedValueOnce({ type: "dir", ...mockDir({ uuid: testUuid("a"), favorited: false }) })

		await toggleFavorite(item)

		expect(setFavorited).toHaveBeenCalledExactlyOnceWith(item.data, false)
		expect(testQueryClient.getQueryData<DriveItem[]>(favoritesListing())?.map(i => i.data.uuid)).toEqual([testUuid("other")])
	})

	it("never conjures the favorites listing into existence when it has not been fetched yet", async () => {
		const item = fileItem({ uuid: testUuid("f"), favorited: false })
		setFavorited.mockResolvedValueOnce({ type: "file", ...mockFile({ uuid: testUuid("f"), favorited: true }) })

		await toggleFavorite(item)

		expect(testQueryClient.getQueryData(favoritesListing())).toBeUndefined()
	})

	it("works on a file via the tagged file arm", async () => {
		const item = fileItem({ uuid: testUuid("f"), favorited: false })
		setFavorited.mockResolvedValueOnce({ type: "file", ...mockFile({ uuid: testUuid("f"), favorited: true }) })

		const outcome = await toggleFavorite(item)

		expect(outcome.status).toBe("success")
		if (outcome.status === "success") {
			expect(outcome.item.type).toBe("file")
		}
	})

	it("returns an error outcome without patching any listing on rejection", async () => {
		const item = dirItem({ uuid: testUuid("a"), favorited: false })
		testQueryClient.setQueryData(favoritesListing(), [])
		const dto = sdkDto("Forbidden")
		setFavorited.mockRejectedValueOnce(dto)

		const outcome = await toggleFavorite(item)

		expect(outcome).toEqual({ status: "error", dto })
		expect(testQueryClient.getQueryData(favoritesListing())).toEqual([])
	})

	// Favorites aggregates across every directory (unlike every other upsert call site, which targets
	// a single drive-parent where the backend already enforces name-uniqueness) — two distinct items
	// from different parents legitimately share a name, so the add path must dedup on uuid alone.
	it("favoriting a same-named item does not evict other distinct-uuid favorites sharing that name from a different directory", async () => {
		const sharedMeta = {
			type: "decoded" as const,
			data: { name: "budget.xlsx", mime: "application/pdf", modified: 1n, size: 1n, key: "k", version: 2 as const }
		}
		const favoriteFromDirA = fileItem({ uuid: testUuid("fav-a"), parent: testUuid("dir-a"), favorited: true, meta: sharedMeta })
		const favoriteFromDirB = fileItem({ uuid: testUuid("fav-b"), parent: testUuid("dir-b"), favorited: true, meta: sharedMeta })
		testQueryClient.setQueryData(favoritesListing(), [favoriteFromDirA, favoriteFromDirB])
		const incoming = fileItem({ uuid: testUuid("fav-c"), parent: testUuid("dir-c"), favorited: false, meta: sharedMeta })
		setFavorited.mockResolvedValueOnce({
			type: "file",
			...mockFile({ uuid: testUuid("fav-c"), parent: testUuid("dir-c"), favorited: true, meta: sharedMeta })
		})

		await toggleFavorite(incoming)

		const favorites = testQueryClient.getQueryData<DriveItem[]>(favoritesListing())
		expect(favorites?.map(i => i.data.uuid).sort()).toEqual([testUuid("fav-a"), testUuid("fav-b"), testUuid("fav-c")].sort())
	})
})

describe("setFavoritedItems", () => {
	it("sets favorited=true on every item — a SET, not a per-item toggle — and patches each into the favorites listing", async () => {
		const a = dirItem({ uuid: testUuid("a"), favorited: false })
		const b = fileItem({ uuid: testUuid("b"), favorited: false })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [a, b])
		testQueryClient.setQueryData(favoritesListing(), [])
		setFavorited.mockResolvedValueOnce({ type: "dir", ...mockDir({ uuid: testUuid("a"), favorited: true }) })
		setFavorited.mockResolvedValueOnce({ type: "file", ...mockFile({ uuid: testUuid("b"), favorited: true }) })

		const result = await setFavoritedItems([a, b], true)

		expect(result.succeeded).toHaveLength(2)
		expect(result.failed).toEqual([])
		expect(setFavorited).toHaveBeenCalledWith(a.data, true)
		expect(setFavorited).toHaveBeenCalledWith(b.data, true)
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))?.map(i => i.data.favorited)).toEqual([true, true])
		expect(
			testQueryClient
				.getQueryData<DriveItem[]>(favoritesListing())
				?.map(i => i.data.uuid)
				.sort()
		).toEqual([testUuid("a"), testUuid("b")].sort())
	})

	it("sets favorited=false on every item regardless of each item's own current flag — the bar always passes an explicit target", async () => {
		const a = dirItem({ uuid: testUuid("a"), favorited: true })
		const b = fileItem({ uuid: testUuid("b"), favorited: true })
		testQueryClient.setQueryData(favoritesListing(), [a, b])
		setFavorited.mockResolvedValueOnce({ type: "dir", ...mockDir({ uuid: testUuid("a"), favorited: false }) })
		setFavorited.mockResolvedValueOnce({ type: "file", ...mockFile({ uuid: testUuid("b"), favorited: false }) })

		await setFavoritedItems([a, b], false)

		expect(setFavorited).toHaveBeenCalledWith(a.data, false)
		expect(setFavorited).toHaveBeenCalledWith(b.data, false)
		expect(testQueryClient.getQueryData<DriveItem[]>(favoritesListing())).toEqual([])
	})

	it("partial success: one item's rejection lands in failed without aborting or undoing the other's patch", async () => {
		const ok = dirItem({ uuid: testUuid("ok"), favorited: false })
		const bad = dirItem({ uuid: testUuid("bad"), favorited: false })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [ok, bad])
		testQueryClient.setQueryData(favoritesListing(), [])
		const dto = sdkDto("Forbidden")
		// items.map dispatches synchronously in array order (each callback's first `await` is the
		// setFavorited call itself), so [ok, bad] queues these two outcomes in the same order.
		setFavorited
			.mockResolvedValueOnce({ type: "dir", ...mockDir({ uuid: testUuid("ok"), favorited: true }) })
			.mockRejectedValueOnce(dto)

		const result = await setFavoritedItems([ok, bad], true)

		expect(result.succeeded).toEqual([ok])
		expect(result.failed).toEqual([{ item: bad, error: dto }])
		expect(
			testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))?.find(i => i.data.uuid === testUuid("ok"))?.data
				.favorited
		).toBe(true)
		expect(
			testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))?.find(i => i.data.uuid === testUuid("bad"))?.data
				.favorited
		).toBe(false)
		expect(testQueryClient.getQueryData<DriveItem[]>(favoritesListing())?.map(i => i.data.uuid)).toEqual([testUuid("ok")])
	})

	it("resolves to an empty split on an empty selection without calling the worker", async () => {
		const result = await setFavoritedItems([], true)

		expect(result).toEqual({ succeeded: [], failed: [] })
		expect(setFavorited).not.toHaveBeenCalled()
	})

	it("leaves toggleFavorite's own per-item behavior unaffected (still derives the target from the item's current flag)", async () => {
		const item = dirItem({ uuid: testUuid("a"), favorited: false })
		setFavorited.mockResolvedValueOnce({ type: "dir", ...mockDir({ uuid: testUuid("a"), favorited: true }) })

		await toggleFavorite(item)

		expect(setFavorited).toHaveBeenCalledExactlyOnceWith(item.data, true)
	})
})

describe("patchFavoritesListing", () => {
	it("is a no-op for an unfetched favorites listing", () => {
		patchFavoritesListing(true, dirItem({ uuid: testUuid("a"), favorited: true }), true)

		expect(testQueryClient.getQueryData(favoritesListing())).toBeUndefined()
	})
})

describe("setColor", () => {
	it("recolors a directory and refreshes it wherever it is cached, without adding it to listings that never had it", async () => {
		const dir = dirItem({ uuid: testUuid("a"), color: "default" })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [dir])
		testQueryClient.setQueryData(trashListing(), []) // never held this directory
		setDirectoryColor.mockResolvedValueOnce(mockDir({ uuid: testUuid("a"), color: "blue" }))

		const outcome = await setColor(dir, "blue")

		expect(outcome.status).toBe("success")
		expect(setDirectoryColor).toHaveBeenCalledExactlyOnceWith(dir.data, "blue")
		expect(
			testQueryClient
				.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))
				?.find((i): i is DirectoryItem => i.type === "directory")?.data.color
		).toBe("blue")
		expect(testQueryClient.getQueryData<DriveItem[]>(trashListing())).toEqual([])
	})

	it("returns an error outcome without patching on rejection", async () => {
		const dir = dirItem({ uuid: testUuid("a"), color: "default" })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [dir])
		const dto = sdkDto("Forbidden")
		setDirectoryColor.mockRejectedValueOnce(dto)

		const outcome = await setColor(dir, "blue")

		expect(outcome).toEqual({ status: "error", dto })
		expect(
			testQueryClient
				.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))
				?.find((i): i is DirectoryItem => i.type === "directory")?.data.color
		).toBe("default")
	})
})

// An action's result carries the colour of the row the action started from: a dialog may have held it while
// the directory was recoloured elsewhere, or a listing restored from disk may have shown it outdated. Only a
// listing read this session under the live socket vouches for a colour, which a move or restore echo keeps.
describe("directory colour a local action writes", () => {
	const DIR = testUuid("colored")
	const TARGET = testUuid("target")
	// The row the action started from, since recoloured blue elsewhere.
	const started = dirItem({ uuid: DIR, color: "red" })

	// Read from the server under the live socket, so every event since has reached its rows.
	async function readListing(variant: "drive" | "trash" | "favorites", uuid: string | null, dirs: Dir[]): Promise<void> {
		socketAuthenticated()
		listDirectory.mockResolvedValueOnce({ dirs, files: [] })

		await testQueryClient.query(driveListingQueryOptions(variant, uuid))
	}

	function colorIn(queryKey: ReturnType<typeof driveListingQueryKey>): string | undefined {
		const row = testQueryClient.getQueryData<DriveItem[]>(queryKey)?.find(item => item.data.uuid === DIR)

		return row?.type === "directory" ? row.data.color : undefined
	}

	function invalidated(queryKey: ReturnType<typeof driveListingQueryKey>): boolean | undefined {
		return testQueryClient.getQueryState(queryKey)?.isInvalidated
	}

	it("a rename keeps the colour each listing holds", async () => {
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [dirItem({ uuid: DIR, color: "blue" })])
		renameDirectory.mockResolvedValueOnce(mockDir({ uuid: DIR, color: "red", meta: { type: "decoded", data: { name: "New" } } }))

		await renameItem(started, "New")

		expect(colorIn(driveListing(OTHER_PARENT_UUID))).toBe("blue")
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))?.[0]?.data.decryptedMeta?.name).toBe("New")
	})

	it("a move takes the colour a current listing holds and leaves its destination current", async () => {
		seedRootUuid()
		await readListing("drive", OTHER_PARENT_UUID, [mockDir({ uuid: DIR, color: "blue" })])
		await readListing("drive", TARGET, [])
		moveDirectory.mockResolvedValueOnce(mockDir({ uuid: DIR, parent: TARGET, color: "red" }))

		await moveItems([started], TARGET)

		expect(colorIn(driveListing(TARGET))).toBe("blue")
		expect(invalidated(driveListing(TARGET))).toBe(false)
	})

	it("a move no current listing vouches for marks its destination stale, and a favorite keeps its colour", async () => {
		seedRootUuid()
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [started])
		testQueryClient.setQueryData(favoritesListing(), [dirItem({ uuid: DIR, color: "blue", favorited: true })])
		await readListing("drive", TARGET, [])
		moveDirectory.mockResolvedValueOnce(mockDir({ uuid: DIR, parent: TARGET, color: "red" }))

		await moveItems([started], TARGET)

		expect(invalidated(driveListing(TARGET))).toBe(true)
		expect(colorIn(favoritesListing())).toBe("blue")
	})

	it("a trash takes the colour a current listing holds, and the trash listing stays current", async () => {
		await readListing("drive", OTHER_PARENT_UUID, [mockDir({ uuid: DIR, color: "blue" })])
		await readListing("trash", null, [])
		trashDirectory.mockResolvedValueOnce(mockDir({ uuid: DIR, parent: "trash", color: "red" }))

		await trashItems([started])

		expect(colorIn(trashListing())).toBe("blue")
		expect(invalidated(trashListing())).toBe(false)
	})

	it("a trash no current listing vouches for stops the trash listing counting as current", async () => {
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [started])
		await readListing("trash", null, [])
		trashDirectory.mockResolvedValueOnce(mockDir({ uuid: DIR, parent: "trash", color: "red" }))

		await trashItems([started])

		expect(invalidated(trashListing())).toBe(true)
	})

	it("a restore takes the colour a current trash listing holds and leaves its destination current", async () => {
		seedRootUuid()
		await readListing("trash", null, [mockDir({ uuid: DIR, parent: "trash", color: "blue" })])
		await readListing("drive", OTHER_PARENT_UUID, [])
		restoreDirectory.mockResolvedValueOnce(mockDir({ uuid: DIR, color: "red" }))

		await restoreItems([started])

		expect(colorIn(driveListing(OTHER_PARENT_UUID))).toBe("blue")
		expect(invalidated(driveListing(OTHER_PARENT_UUID))).toBe(false)
	})

	it("a restore from a trash listing this session hasn't read marks its destination stale", async () => {
		seedRootUuid()
		testQueryClient.setQueryData(trashListing(), [started])
		await readListing("drive", OTHER_PARENT_UUID, [])
		restoreDirectory.mockResolvedValueOnce(mockDir({ uuid: DIR, color: "red" }))

		await restoreItems([started])

		expect(invalidated(driveListing(OTHER_PARENT_UUID))).toBe(true)
	})

	it("favoriting takes the colour a current listing holds, and each listing keeps its own", async () => {
		await readListing("drive", OTHER_PARENT_UUID, [mockDir({ uuid: DIR, color: "blue" })])
		await readListing("favorites", null, [])
		setFavorited.mockResolvedValueOnce({ type: "dir", ...mockDir({ uuid: DIR, color: "red", favorited: true }) })

		await toggleFavorite(started)

		expect(colorIn(driveListing(OTHER_PARENT_UUID))).toBe("blue")
		expect(colorIn(favoritesListing())).toBe("blue")
		expect(invalidated(favoritesListing())).toBe(false)
	})

	it("favoriting a directory no current listing holds stops Favorites counting as current", async () => {
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [started])
		await readListing("favorites", null, [])
		setFavorited.mockResolvedValueOnce({ type: "dir", ...mockDir({ uuid: DIR, color: "red", favorited: true }) })

		await toggleFavorite(started)

		expect(invalidated(favoritesListing())).toBe(true)
	})
})

// The Shared by me root lists an item once per receiver, each row unsharing its own receiver.
describe("an attribute change reaching a Shared by me row", () => {
	const DIR = testUuid("shared")
	const sharedOutRoot = driveListingQueryKey({ variant: "sharedOut", uuid: null })

	function sharedRoot(receiverId: number): Extract<DriveItem, { type: "sharedRootDirectory" }> {
		const raw: SharedRootDir = {
			inner: { uuid: DIR, color: "default", timestamp: 1_700_000_000_000n, meta: { type: "decoded", data: { name: "Old" } } },
			sharingRole: receiverRole(receiverId, `${String(receiverId)}@filen.io`),
			writeAccess: true
		}
		const item = narrowItem(raw)

		if (item.type !== "sharedRootDirectory") {
			throw new Error("expected a sharedRootDirectory arm")
		}

		return item
	}

	it("keeps every receiver's row shared through a rename, a favorite and a recolour", async () => {
		const alice = sharedRoot(1)
		const bob = sharedRoot(2)
		testQueryClient.setQueryData(sharedOutRoot, [alice, bob])
		renameDirectory.mockResolvedValueOnce(mockDir({ uuid: DIR, meta: { type: "decoded", data: { name: "New" } } }))
		setFavorited.mockResolvedValueOnce({ type: "dir", ...mockDir({ uuid: DIR, favorited: true }) })
		setDirectoryColor.mockResolvedValueOnce(mockDir({ uuid: DIR, color: "blue" }))

		await renameItem(alice, "New")
		await toggleFavorite(alice)
		await setColor(dirItem({ uuid: DIR }), "blue")

		const rows = testQueryClient.getQueryData<DriveItem[]>(sharedOutRoot)
		expect(rows).toHaveLength(2)
		expect(rows?.[0]).toMatchObject({
			type: "sharedRootDirectory",
			data: { sharingRole: alice.data.sharingRole, shareSource: alice.data.shareSource, favorited: true, color: "blue" }
		})
		expect(rows?.[1]).toMatchObject({
			type: "sharedRootDirectory",
			data: { sharingRole: bob.data.sharingRole, shareSource: bob.data.shareSource, favorited: true, color: "blue" }
		})
		expect(rows?.map(row => row.data.decryptedMeta?.name)).toEqual(["New", "New"])
	})

	it("never writes the parent and flag a shared root row synthesizes into the owned row", async () => {
		const owned = dirItem({ uuid: DIR, parent: OTHER_PARENT_UUID, favorited: true })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [owned])
		// The result carries the shape the change started from: the shared root row's own parent and flag.
		renameDirectory.mockResolvedValueOnce(
			mockDir({ uuid: DIR, parent: DIR, favorited: false, meta: { type: "decoded", data: { name: "New" } } })
		)

		await renameItem(sharedRoot(1), "New")

		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))?.[0]?.data).toMatchObject({
			parent: OTHER_PARENT_UUID,
			favorited: true,
			decryptedMeta: { name: "New" }
		})
	})
})

describe("restoreVersion", () => {
	it("replaces the old uuid with the rotated new one in the same (root-normalized) listing — no duplicate", async () => {
		seedRootUuid()
		const file = fileItem({ uuid: testUuid("old"), parent: ROOT_UUID })
		testQueryClient.setQueryData(driveListing(null), [file])
		const version = mockVersion()
		// A different name than `file`'s default, so upsertDriveItem's own name-collision dedup cannot
		// account for the old row's removal — proves the explicit old-uuid drop below is load-bearing.
		restoreFileVersionOp.mockResolvedValueOnce(
			mockFile({
				uuid: testUuid("new"),
				parent: ROOT_UUID,
				meta: {
					type: "decoded",
					data: { name: "restored.pdf", mime: "application/pdf", modified: 1n, size: 1n, key: "k", version: 2 }
				}
			})
		)

		// Written to disk at once, not after the patch pause: a reload right after must not restore the old uuid.
		const write = vi.spyOn(persister, "persistQuery").mockResolvedValue(undefined)
		onTestFinished(() => {
			write.mockRestore()
		})

		const outcome = await restoreVersion(file, version)

		expect(outcome.status).toBe("success")
		expect(restoreFileVersionOp).toHaveBeenCalledExactlyOnceWith(file.data, version)
		const patched = testQueryClient.getQueryData<DriveItem[]>(driveListing(null))
		expect(patched?.map(i => i.data.uuid)).toEqual([testUuid("new")])
		expect(write).toHaveBeenCalledOnce()
		expect((write.mock.calls[0]?.[0].state.data as DriveItem[] | undefined)?.map(i => i.data.uuid)).toEqual([testUuid("new")])
	})

	it("drops the old uuid even when the file is undecryptable (no name for the intrinsic dedup to match on)", async () => {
		seedRootUuid()
		const undecryptable = (() => {
			const item = narrowItem({ ...mockFile({ uuid: testUuid("old") }), meta: { type: "encrypted", data: "cipher" } })
			if (item.type !== "file") {
				throw new Error("expected a file arm")
			}
			return item
		})()
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [undecryptable])
		const version = mockVersion()
		// The restored version is decryptable under the (now current) key, unlike the stale row.
		restoreFileVersionOp.mockResolvedValueOnce(mockFile({ uuid: testUuid("new"), parent: OTHER_PARENT_UUID }))

		await restoreVersion(undecryptable, version)

		const patched = testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))
		expect(patched).toHaveLength(1)
		expect(patched?.[0]?.data.uuid).toBe(testUuid("new"))
	})

	it("returns an error outcome without patching the listing on rejection", async () => {
		seedRootUuid()
		const file = fileItem({ uuid: testUuid("old"), parent: OTHER_PARENT_UUID })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [file])
		const dto = sdkDto("NotFound")
		restoreFileVersionOp.mockRejectedValueOnce(dto)

		const outcome = await restoreVersion(file, mockVersion())

		expect(outcome).toEqual({ status: "error", dto })
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))).toEqual([file])
	})
})

// A file shared out on its own, as VersionsDialog holds it: its row names itself as its parent and has no stable id.
function sharedOutRoot(uuid: UuidStr): { row: DriveItem; file: FileItem } {
	const { size, region, bucket, timestamp, chunks, canMakeThumbnail, meta } = mockFile()
	const raw: SharedFile = {
		uuid,
		size,
		region,
		bucket,
		timestamp,
		chunks,
		canMakeThumbnail,
		meta,
		sharedTag: true,
		sharingRole: receiverRole(7, "bob@filen.io")
	}
	const row = narrowItem(raw)
	const base = asDirectoryOrFile(row)

	if (base.type !== "file") {
		throw new Error("expected a file arm")
	}

	return { row, file: base }
}

describe("versions of a file shared out on its own", () => {
	const sharedOutListing = driveListingQueryKey({ variant: "sharedOut", uuid: null })

	it("restoring one patches the directory the file is in, and the Shared by me root reads again without the old uuid", async () => {
		seedRootUuid()
		const { row, file } = sharedOutRoot(testUuid("old"))
		const own = fileItem({ uuid: testUuid("old") })
		testQueryClient.setQueryData(sharedOutListing, [row])
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [own])
		restoreFileVersionOp.mockResolvedValueOnce(mockFile({ uuid: testUuid("new") }))

		expect((await restoreVersion(file, mockVersion())).status).toBe("success")

		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))?.map(i => i.data.uuid)).toEqual([testUuid("new")])
		expect(testQueryClient.getQueryData(sharedOutListing)).toEqual([])
		expect(testQueryClient.getQueryState(sharedOutListing)?.isInvalidated).toBe(true)
	})

	it("refuses to delete the version a cached listing holds as the file itself", async () => {
		const { file } = sharedOutRoot(testUuid("old"))
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [fileItem({ uuid: testUuid("saved-since") })])
		deleteFileVersionOp.mockResolvedValue(undefined)

		expect((await deleteVersion(file, mockVersion({ uuid: testUuid("saved-since") }))).status).toBe("error")
		expect(deleteFileVersionOp).not.toHaveBeenCalled()
		expect((await deleteVersion(file, mockVersion())).status).toBe("success")
	})

	// Its row names the shared-out directory, whose own drive listing may never have been read.
	it("refuses the same for a file inside a shared-out directory", async () => {
		const role = receiverRole(7, "bob@filen.io")
		const nested = asDirectoryOrFile(narrowItem({ ...mockFile({ uuid: testUuid("old") }), sharingRole: role }))
		if (nested.type !== "file") {
			throw new Error("expected a file arm")
		}
		seedRootUuid()
		testQueryClient.setQueryData(driveListingQueryKey({ variant: "sharedOut", uuid: OTHER_PARENT_UUID }), [
			narrowItem({ ...mockFile({ uuid: testUuid("saved-since") }), sharingRole: role })
		])
		deleteFileVersionOp.mockResolvedValue(undefined)

		expect((await deleteVersion(nested, mockVersion({ uuid: testUuid("saved-since") }))).status).toBe("error")
		expect(deleteFileVersionOp).not.toHaveBeenCalled()
		expect((await deleteVersion(nested, mockVersion())).status).toBe("success")
	})
})

describe("deleteVersion", () => {
	it("calls deleteFileVersionOp with only the version, and leaves every listing untouched", async () => {
		const file = fileItem({ uuid: testUuid("f"), parent: OTHER_PARENT_UUID })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [file])
		const version = mockVersion()
		deleteFileVersionOp.mockResolvedValueOnce(undefined)
		seedRootUuid()

		const outcome = await deleteVersion(file, version)

		expect(outcome).toEqual({ status: "success" })
		expect(accountInvalidated()).toBe(true)
		expect(deleteFileVersionOp).toHaveBeenCalledExactlyOnceWith(version)
		expect(testQueryClient.getQueryData<DriveItem[]>(driveListing(OTHER_PARENT_UUID))).toEqual([file])
	})

	it("returns an error outcome on rejection", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const dto = sdkDto("NotFound")
		deleteFileVersionOp.mockRejectedValueOnce(dto)
		seedRootUuid()

		const outcome = await deleteVersion(file, mockVersion())

		expect(outcome).toEqual({ status: "error", dto })
		expect(accountInvalidated()).toBe(false)
	})

	// Defense-in-depth: deleteFileVersionOp deletes by the version's uuid alone, and the live
	// version's uuid IS the file's own current storage blob — the versions panel already disables
	// this per row, but a caller reaching this helper directly (bypassing that UI guard) must still
	// be refused before the worker is ever called.
	it("refuses to delete the file's own live version without calling the worker", async () => {
		const file = fileItem({ uuid: testUuid("live") })
		const liveVersion = mockVersion({ uuid: testUuid("live") })

		const outcome = await deleteVersion(file, liveVersion)

		expect(outcome).toEqual({
			status: "error",
			dto: {
				species: "plain",
				message: "This is the current version and can't be deleted.",
				label: "This is the current version and can't be deleted."
			}
		})
		expect(deleteFileVersionOp).not.toHaveBeenCalled()
	})

	// A file read before another device saved it again: its directory's refetched listing already holds the
	// newer, live uuid, which the version list offers as an ordinary version.
	it("refuses a version its file's directory listing holds as the live row, without calling the worker", async () => {
		const stale = fileItem({ uuid: testUuid("stale"), parent: OTHER_PARENT_UUID })
		const live = fileItem({ uuid: testUuid("newer"), parent: OTHER_PARENT_UUID })
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), [live])
		seedRootUuid()

		const outcome = await deleteVersion(stale, mockVersion({ uuid: testUuid("newer") }))

		expect(outcome.status).toBe("error")
		expect(deleteFileVersionOp).not.toHaveBeenCalled()
	})
})

describe("deleteVersions (bulk)", () => {
	it("deletes every version independently, succeeding for all of them", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const a = mockVersion({ uuid: testUuid("a") })
		const b = mockVersion({ uuid: testUuid("b") })
		deleteFileVersionOp.mockResolvedValue(undefined)

		const outcome = await deleteVersions(file, [a, b])

		expect(outcome.succeeded.map(v => v.uuid)).toEqual([testUuid("a"), testUuid("b")])
		expect(outcome.failed).toEqual([])
		expect(deleteFileVersionOp).toHaveBeenCalledTimes(2)
	})

	it("keeps one version's failure from aborting the rest — partial success", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const a = mockVersion({ uuid: testUuid("a") })
		const b = mockVersion({ uuid: testUuid("b") })
		deleteFileVersionOp.mockRejectedValueOnce(sdkDto("NotFound")).mockResolvedValueOnce(undefined)

		const outcome = await deleteVersions(file, [a, b])

		expect(outcome.succeeded.map(v => v.uuid)).toEqual([testUuid("b")])
		expect(outcome.failed.map(f => f.item.uuid)).toEqual([testUuid("a")])
	})

	// Defense-in-depth (mirrors deleteVersion's own guard): the file's own live version can never be
	// bulk-deleted either, even if a caller somehow includes it — the versions panel's selection UI
	// already keeps it out of `candidates`, but this proves the library boundary refuses it too.
	it("refuses the file's own live version within a bulk batch, without calling the worker for it", async () => {
		const file = fileItem({ uuid: testUuid("live") })
		const liveVersion = mockVersion({ uuid: testUuid("live") })
		const older = mockVersion({ uuid: testUuid("older") })
		deleteFileVersionOp.mockResolvedValueOnce(undefined)

		const outcome = await deleteVersions(file, [liveVersion, older])

		expect(outcome.succeeded.map(v => v.uuid)).toEqual([testUuid("older")])
		expect(outcome.failed.map(f => f.item.uuid)).toEqual([testUuid("live")])
		expect(deleteFileVersionOp).toHaveBeenCalledExactlyOnceWith(older)
	})
})

describe("createLink", () => {
	it("directory: calls createDirectoryLink with a Comlink-proxied callback and patches the link-status cache", async () => {
		const dir = dirItem({ uuid: testUuid("a") })
		const status = mockDirLink()
		createDirectoryLink.mockResolvedValueOnce(status)

		const outcome = await createLink(dir, vi.fn())

		expect(outcome).toEqual({ status: "success", link: { type: "directory", status } })
		expect(createDirectoryLink).toHaveBeenCalledTimes(1)
		expect(createDirectoryLink.mock.calls[0]?.[0]).toBe(dir.data)
		expect(testQueryClient.getQueryData(driveItemLinkStatusQueryKey(testUuid("a")))).toEqual({ type: "directory", status })
		expect(createFileLink).not.toHaveBeenCalled()
	})

	it("directory: reports the listing's bytes, then the items linked, through two proxied callbacks", async () => {
		const dir = dirItem({ uuid: testUuid("a") })
		createDirectoryLink.mockImplementationOnce(
			(_dir: Dir, onBytes: (a: number, b: number | undefined) => void, onItems: (done: number, total: number) => void) => {
				onBytes(0, undefined)
				onBytes(50, 100)
				onItems(0, 4)
				// A listing tick crossing after the first items report never takes the phase back.
				onBytes(100, 100)
				onItems(4, 4)
				return mockDirLink()
			}
		)
		const seen: DirectoryProgress[] = []

		await createLink(dir, progress => {
			seen.push(progress)
		})

		expect(seen).toEqual([
			{ phase: "reading", fraction: undefined },
			{ phase: "reading", fraction: 0.5 },
			{ phase: "items", done: 0, total: 4 },
			{ phase: "items", done: 4, total: 4 }
		])
	})

	it.each([
		["made", () => Promise.resolve(mockDirLink())],
		["refused", () => Promise.reject(new Error("refused"))]
	])("directory: ignores progress that arrives after the link was %s", async (_label, answer) => {
		const dir = dirItem({ uuid: testUuid("a") })
		let lateBytes: (a: number, b: number | undefined) => void = () => undefined
		let lateItems: (done: number, total: number) => void = () => undefined

		createDirectoryLink.mockImplementationOnce(
			(_dir: Dir, onBytes: (a: number, b: number | undefined) => void, onItems: (done: number, total: number) => void) => {
				lateBytes = onBytes
				lateItems = onItems

				return answer()
			}
		)
		const onProgress = vi.fn()

		await createLink(dir, onProgress)
		// The callbacks' own ports keep no order with the result's: their reports come in last.
		lateBytes(90, 100)
		lateItems(3, 4)

		expect(onProgress).not.toHaveBeenCalled()
	})

	// A tab closed part way leaves an active link without the items not yet added.
	it.each([
		["made", () => Promise.resolve(mockDirLink())],
		["refused", () => Promise.reject(new Error("refused"))]
	])("directory: holds the tab open until the link was %s", async (_label, answer) => {
		const held: boolean[] = []

		createDirectoryLink.mockImplementationOnce(() => {
			held.push(hasUnloadHold())

			return answer()
		})

		await createLink(dirItem({ uuid: testUuid("a") }), vi.fn())

		expect(held).toEqual([true])
		expect(hasUnloadHold()).toBe(false)
	})

	it("file: calls createFileLink (no progress callback), not createDirectoryLink", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const status = mockFileLink()
		createFileLink.mockResolvedValueOnce(status)

		const outcome = await createLink(file, vi.fn())

		expect(outcome).toEqual({ status: "success", link: { type: "file", status } })
		expect(createFileLink).toHaveBeenCalledExactlyOnceWith(file.data)
		expect(createDirectoryLink).not.toHaveBeenCalled()
		expect(testQueryClient.getQueryData(driveItemLinkStatusQueryKey(testUuid("f")))).toEqual({ type: "file", status })
	})

	it("returns an error outcome without patching the cache on rejection", async () => {
		const dir = dirItem({ uuid: testUuid("a") })
		const dto = sdkDto("Forbidden")
		createDirectoryLink.mockRejectedValueOnce(dto)

		const outcome = await createLink(dir, vi.fn())

		expect(outcome).toEqual({ status: "error", dto })
		expect(testQueryClient.getQueryData(driveItemLinkStatusQueryKey(testUuid("a")))).toBeUndefined()
	})
})

describe("updateLink", () => {
	it("directory: writes the edits onto the link as it now is, a password set elsewhere included", async () => {
		const dir = dirItem({ uuid: testUuid("a") })
		const current = mockDirLink({ password: { type: "hashed", data: "hash" }, enableDownload: false })
		const written = { ...current, expiration: "never" as const, enableDownload: true }
		getDirectoryLinkStatus.mockResolvedValueOnce(current)
		updateDirectoryLink.mockResolvedValueOnce(written)

		const outcome = await updateLink(dir, { type: "directory", status: mockDirLink() }, { downloadEnabled: true })

		expect(outcome).toEqual({ status: "success", link: { type: "directory", status: written } })
		expect(updateDirectoryLink).toHaveBeenCalledExactlyOnceWith(dir.data, written)
		expect(getDirectoryLinkStatus).toHaveBeenCalledOnce()
		expect(testQueryClient.getQueryData(driveItemLinkStatusQueryKey(testUuid("a")))).toEqual({ type: "directory", status: written })
	})

	it("file: writes the edits onto the link as it now is, not updateDirectoryLink", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const current = mockFileLink({ password: { type: "hashed", data: "hash" } })
		const written = { ...current, downloadable: false }
		getFileLinkStatus.mockResolvedValueOnce(current)
		updateFileLink.mockResolvedValueOnce(written)

		const outcome = await updateLink(file, { type: "file", status: mockFileLink() }, { downloadEnabled: false })

		expect(outcome).toEqual({ status: "success", link: { type: "file", status: written } })
		expect(updateFileLink).toHaveBeenCalledExactlyOnceWith(file.data, written)
		expect(updateDirectoryLink).not.toHaveBeenCalled()
	})

	it.each(["directory", "file"] as const)("%s: a link disabled elsewhere is not published again", async type => {
		const item = type === "directory" ? dirItem({ uuid: testUuid("a") }) : fileItem({ uuid: testUuid("a") })
		const held: DriveItemLinkStatus =
			type === "directory" ? { type: "directory", status: mockDirLink() } : { type: "file", status: mockFileLink() }
		const key = driveItemLinkStatusQueryKey(testUuid("a"))
		testQueryClient.setQueryData(key, held)
		testQueryClient.setQueryData(linksListing(), [item])
		getDirectoryLinkStatus.mockResolvedValue(undefined)
		getFileLinkStatus.mockResolvedValue(undefined)

		expect(await updateLink(item, held, { expiration: "1d" })).toEqual({ status: "gone" })
		expect(updateDirectoryLink).not.toHaveBeenCalled()
		expect(updateFileLink).not.toHaveBeenCalled()
		expect(testQueryClient.getQueryData(key)).toBeNull()
		expect(testQueryClient.getQueryData(linksListing())).toEqual([])
	})

	it("file: leaves a link that took the held one's place alone, and shows it", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const current = mockFileLink({ linkUuid: testUuid("other-link") })
		getFileLinkStatus.mockResolvedValueOnce(current)

		expect(await updateLink(file, { type: "file", status: mockFileLink() }, { expiration: "1d" })).toEqual({ status: "replaced" })
		expect(updateFileLink).not.toHaveBeenCalled()
		expect(testQueryClient.getQueryData(driveItemLinkStatusQueryKey(testUuid("f")))).toEqual({ type: "file", status: current })
	})

	it("reads the expiry the server set for a changed expiration, which the write doesn't return", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const current = mockFileLink({ expiration: "1h", expiresAt: 1n })
		const fresh = mockFileLink({ expiration: "30d", expiresAt: 30n })
		getFileLinkStatus.mockResolvedValueOnce(current).mockResolvedValueOnce(fresh)
		updateFileLink.mockImplementationOnce((_file: File, link: FilePublicLink) => Promise.resolve(link))

		const outcome = await updateLink(file, { type: "file", status: current }, { expiration: "30d" })

		expect(updateFileLink.mock.calls[0]?.[1]).toEqual(mockFileLink({ expiration: "30d" }))
		expect(outcome).toEqual({ status: "success", link: { type: "file", status: fresh } })
		expect(testQueryClient.getQueryData(driveItemLinkStatusQueryKey(testUuid("f")))).toEqual({ type: "file", status: fresh })
	})

	it("shows no expiry, rather than a failure, when reading it fails", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const current = mockFileLink({ expiration: "1h", expiresAt: 1n })
		const written = mockFileLink({ expiration: "30d" })
		const key = driveItemLinkStatusQueryKey(testUuid("f"))
		getFileLinkStatus.mockResolvedValueOnce(current).mockRejectedValueOnce(sdkDto("Reqwest"))
		updateFileLink.mockImplementationOnce((_file: File, link: FilePublicLink) => Promise.resolve(link))

		const outcome = await updateLink(file, { type: "file", status: current }, { expiration: "30d" })

		expect(outcome).toEqual({ status: "success", link: { type: "file", status: written } })
		expect(testQueryClient.getQueryState(key)).toMatchObject({ status: "success", data: { type: "file", status: written } })
	})

	it("reads no expiry again for an edit that keeps it, nor for a link that never expires", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const current = mockFileLink({ expiration: "1h", expiresAt: 1n })
		getFileLinkStatus.mockResolvedValue(current)
		updateFileLink.mockImplementation((_file: File, link: FilePublicLink) => Promise.resolve(link))

		await updateLink(file, { type: "file", status: current }, { downloadEnabled: false })
		await updateLink(file, { type: "file", status: current }, { expiration: "never" })

		expect(getFileLinkStatus).toHaveBeenCalledTimes(2)
	})

	// The server's link lookup finds no expired link, so its status can't be read any more, only written.
	it("directory: a link that expired since it was read is renewed as it was held", async () => {
		const dir = dirItem({ uuid: testUuid("a") })
		const held = mockDirLink({ expiration: "1h", expiresAt: 1n })
		const renewed = mockDirLink({ expiration: "30d", expiresAt: 30n })
		getDirectoryLinkStatus.mockRejectedValueOnce(linkNotFoundDto()).mockResolvedValueOnce(renewed)
		updateDirectoryLink.mockImplementationOnce((_dir: Dir, link: DirPublicLinkRW) => Promise.resolve(link))

		const outcome = await updateLink(dir, { type: "directory", status: held }, { expiration: "30d" })

		expect(updateDirectoryLink).toHaveBeenCalledExactlyOnceWith(dir.data, mockDirLink({ expiration: "30d" }))
		expect(outcome).toEqual({ status: "success", link: { type: "directory", status: renewed } })
	})

	it("file: a link that expired since it was read is renewed as it was held", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const held = mockFileLink({ expiration: "1h", expiresAt: 1n })
		const renewed = mockFileLink({ expiration: "30d", expiresAt: 30n })
		getFileLinkStatus.mockRejectedValueOnce(linkNotFoundDto()).mockResolvedValueOnce(renewed)
		updateFileLink.mockImplementationOnce((_file: File, link: FilePublicLink) => Promise.resolve(link))

		const outcome = await updateLink(file, { type: "file", status: held }, { expiration: "30d" })

		expect(updateFileLink).toHaveBeenCalledExactlyOnceWith(file.data, mockFileLink({ expiration: "30d" }))
		expect(outcome).toEqual({ status: "success", link: { type: "file", status: renewed } })
	})

	it("writes nothing from the held status when the link hasn't expired, or the read failed for another reason", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const live = mockFileLink({ expiration: "1h", expiresAt: BigInt(Date.now() + 60_000) })
		const expired = mockFileLink({ expiration: "1h", expiresAt: 1n })
		getFileLinkStatus.mockRejectedValueOnce(linkNotFoundDto()).mockRejectedValueOnce(sdkDto("Reqwest"))

		expect((await updateLink(file, { type: "file", status: live }, { expiration: "30d" })).status).toBe("error")
		expect((await updateLink(file, { type: "file", status: expired }, { expiration: "30d" })).status).toBe("error")
		expect(updateFileLink).not.toHaveBeenCalled()
	})

	it("a status read still under way when the write lands doesn't undo it", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const current = mockFileLink()
		const key = driveItemLinkStatusQueryKey(testUuid("f"))
		let landLate = (_status: unknown): void => undefined
		testQueryClient.setQueryData(key, { type: "file", status: current })
		const late = testQueryClient.query({
			queryKey: key,
			queryFn: () =>
				new Promise(resolve => {
					landLate = resolve
				}),
			staleTime: 0
		})
		getFileLinkStatus.mockResolvedValueOnce(current)
		updateFileLink.mockImplementationOnce((_file: File, link: FilePublicLink) => Promise.resolve(link))

		await updateLink(file, { type: "file", status: current }, { downloadEnabled: false })
		landLate({ type: "file", status: current })
		await late

		expect(testQueryClient.getQueryData(key)).toEqual({ type: "file", status: { ...current, downloadable: false } })
	})

	it("an item/link type mismatch is refused as an error without calling either worker op", async () => {
		const dir = dirItem({ uuid: testUuid("a") })

		const outcome = await updateLink(dir, { type: "file", status: mockFileLink() }, {})

		expect(outcome.status).toBe("error")
		expect(updateDirectoryLink).not.toHaveBeenCalled()
		expect(updateFileLink).not.toHaveBeenCalled()
	})

	it.each(["read", "write"])("returns an error outcome without patching the cache when the %s is rejected", async step => {
		const dir = dirItem({ uuid: testUuid("a") })
		const dto = sdkDto("NotFound")
		if (step === "read") {
			getDirectoryLinkStatus.mockRejectedValueOnce(dto)
		} else {
			getDirectoryLinkStatus.mockResolvedValueOnce(mockDirLink())
			updateDirectoryLink.mockRejectedValueOnce(dto)
		}

		const outcome = await updateLink(dir, { type: "directory", status: mockDirLink() }, {})

		expect(outcome).toEqual({ status: "error", dto })
		expect(testQueryClient.getQueryData(driveItemLinkStatusQueryKey(testUuid("a")))).toBeUndefined()
	})
})

describe("disableLink", () => {
	it("directory: calls removeDirectoryLink with only the directory (asymmetric — no link arg)", async () => {
		const dir = dirItem({ uuid: testUuid("a") })
		removeDirectoryLink.mockResolvedValueOnce(undefined)

		const outcome = await disableLink(dir, { type: "directory", status: mockDirLink() })

		expect(outcome).toEqual({ status: "success" })
		expect(removeDirectoryLink).toHaveBeenCalledExactlyOnceWith(dir.data)
		expect(removeFileLink).not.toHaveBeenCalled()
		expect(testQueryClient.getQueryData(driveItemLinkStatusQueryKey(testUuid("a")))).toBeNull()
	})

	it("file: calls removeFileLink with the file AND the live link object (asymmetric)", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const link = mockFileLink()
		removeFileLink.mockResolvedValueOnce(undefined)

		const outcome = await disableLink(file, { type: "file", status: link })

		expect(outcome).toEqual({ status: "success" })
		expect(removeFileLink).toHaveBeenCalledExactlyOnceWith(file.data, link)
		expect(removeDirectoryLink).not.toHaveBeenCalled()
		expect(testQueryClient.getQueryData(driveItemLinkStatusQueryKey(testUuid("f")))).toBeNull()
	})

	it("an item/link type mismatch is refused as an error without calling either worker op", async () => {
		const file = fileItem({ uuid: testUuid("f") })

		const outcome = await disableLink(file, { type: "directory", status: mockDirLink() })

		expect(outcome.status).toBe("error")
		expect(removeDirectoryLink).not.toHaveBeenCalled()
		expect(removeFileLink).not.toHaveBeenCalled()
	})

	it("returns an error outcome without patching the cache on rejection", async () => {
		const dir = dirItem({ uuid: testUuid("a") })
		const dto = sdkDto("Forbidden")
		removeDirectoryLink.mockRejectedValueOnce(dto)

		const outcome = await disableLink(dir, { type: "directory", status: mockDirLink() })

		expect(outcome).toEqual({ status: "error", dto })
		expect(testQueryClient.getQueryData(driveItemLinkStatusQueryKey(testUuid("a")))).toBeUndefined()
	})

	// A disabled link no longer belongs in the links-root aggregation; the single-item panel used
	// to leave a stale row behind until the listing's next refetch.
	it("drops the item from the links-root listing cache on success", async () => {
		const dir = dirItem({ uuid: testUuid("a") })
		testQueryClient.setQueryData(linksListing(), [dir, dirItem({ uuid: testUuid("keep") })])
		removeDirectoryLink.mockResolvedValueOnce(undefined)

		await disableLink(dir, { type: "directory", status: mockDirLink() })

		const remaining = testQueryClient.getQueryData<DriveItem[]>(linksListing())
		expect(remaining?.map(item => item.data.uuid)).toEqual([testUuid("keep")])
	})

	// A stale listing's rows don't count as current, which a plain cache write would undo.
	it("keeps a stale links-root listing stale when it drops the item", async () => {
		const dir = dirItem({ uuid: testUuid("a") })
		testQueryClient.setQueryData(linksListing(), [dir, dirItem({ uuid: testUuid("keep") })])
		void testQueryClient.invalidateQueries({ queryKey: linksListing(), refetchType: "none" })
		removeDirectoryLink.mockResolvedValueOnce(undefined)

		await disableLink(dir, { type: "directory", status: mockDirLink() })

		expect(testQueryClient.getQueryData<DriveItem[]>(linksListing())?.map(item => item.data.uuid)).toEqual([testUuid("keep")])
		expect(testQueryClient.getQueryState(linksListing())?.isInvalidated).toBe(true)
	})

	it("leaves the links-root listing untouched on rejection", async () => {
		const dir = dirItem({ uuid: testUuid("a") })
		testQueryClient.setQueryData(linksListing(), [dir])
		removeDirectoryLink.mockRejectedValueOnce(sdkDto("Forbidden"))

		await disableLink(dir, { type: "directory", status: mockDirLink() })

		expect(testQueryClient.getQueryData<DriveItem[]>(linksListing())?.map(item => item.data.uuid)).toEqual([testUuid("a")])
	})
})

describe("disableLinks (bulk)", () => {
	it("removes a directory's link without reading its status, and reads a file's only when none is held", async () => {
		const dir = dirItem({ uuid: testUuid("a") })
		const file = fileItem({ uuid: testUuid("f") })
		const link = mockFileLink()
		testQueryClient.setQueryData(linksListing(), [dir, file])
		getFileLinkStatus.mockResolvedValueOnce(link)
		removeDirectoryLink.mockResolvedValueOnce(undefined)
		removeFileLink.mockResolvedValueOnce(undefined)

		const outcome = await disableLinks([dir, file])

		expect(outcome.succeeded.map(item => item.data.uuid)).toEqual([testUuid("a"), testUuid("f")])
		expect(outcome.failed).toEqual([])
		expect(getDirectoryLinkStatus).not.toHaveBeenCalled()
		expect(removeDirectoryLink).toHaveBeenCalledExactlyOnceWith(dir.data)
		expect(removeFileLink).toHaveBeenCalledExactlyOnceWith(file.data, link)
		expect(testQueryClient.getQueryData<DriveItem[]>(linksListing())).toEqual([])
	})

	it("removes a file's link with the status the link panel already holds, reading none", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const link = mockFileLink()
		testQueryClient.setQueryData(driveItemLinkStatusQueryKey(testUuid("f")), { type: "file", status: link })
		removeFileLink.mockResolvedValueOnce(undefined)

		const outcome = await disableLinks([file])

		expect(outcome.succeeded).toEqual([file])
		expect(getFileLinkStatus).not.toHaveBeenCalled()
		expect(removeFileLink).toHaveBeenCalledExactlyOnceWith(file.data, link)
	})

	it("removes a file's link as it now is when the held one was replaced meanwhile", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const replaced = mockFileLink({ linkUuid: testUuid("replaced") })
		const current = mockFileLink()
		testQueryClient.setQueryData(driveItemLinkStatusQueryKey(testUuid("f")), { type: "file", status: replaced })
		removeFileLink.mockRejectedValueOnce(sdkDto("NotFound")).mockResolvedValueOnce(undefined)
		getFileLinkStatus.mockResolvedValueOnce(current)

		const outcome = await disableLinks([file])

		expect(outcome.succeeded).toEqual([file])
		expect(removeFileLink).toHaveBeenLastCalledWith(file.data, current)
	})

	it("surfaces a file's failed removal without trying the same link again", async () => {
		const file = fileItem({ uuid: testUuid("f") })
		const link = mockFileLink()
		const dto = sdkDto("Forbidden")
		testQueryClient.setQueryData(driveItemLinkStatusQueryKey(testUuid("f")), { type: "file", status: link })
		removeFileLink.mockRejectedValueOnce(dto)
		getFileLinkStatus.mockResolvedValueOnce(mockFileLink())

		const outcome = await disableLinks([file])

		expect(outcome.failed).toEqual([{ item: file, error: dto }])
		expect(removeFileLink).toHaveBeenCalledOnce()
	})

	it("treats an item that already lost its link as succeeded once its removal fails", async () => {
		const dir = dirItem({ uuid: testUuid("a") })
		testQueryClient.setQueryData(linksListing(), [dir])
		removeDirectoryLink.mockRejectedValueOnce(sdkDto("NotFound"))
		getDirectoryLinkStatus.mockResolvedValueOnce(null)

		const outcome = await disableLinks([dir])

		expect(outcome.succeeded).toEqual([dir])
		expect(removeDirectoryLink).toHaveBeenCalledOnce()
		expect(testQueryClient.getQueryData<DriveItem[]>(linksListing())).toEqual([])
	})

	it("keeps one item's failure from aborting the rest — partial success", async () => {
		const dir = dirItem({ uuid: testUuid("a") })
		const file = fileItem({ uuid: testUuid("f") })
		const dto = sdkDto("Forbidden")
		getDirectoryLinkStatus.mockResolvedValueOnce(mockDirLink())
		getFileLinkStatus.mockResolvedValueOnce(mockFileLink())
		removeDirectoryLink.mockRejectedValueOnce(dto)
		removeFileLink.mockResolvedValueOnce(undefined)

		const outcome = await disableLinks([dir, file])

		expect(outcome.succeeded.map(item => item.data.uuid)).toEqual([testUuid("f")])
		expect(outcome.failed).toEqual([{ item: dir, error: dto }])
		// A directory's removal takes no status, so a link still there is not tried again.
		expect(removeDirectoryLink).toHaveBeenCalledOnce()
	})
})

// Sanity: renameItem invalidates the ["drive", "names"] prefix, which must cover every per-uuid entry
// whatever its scope.
describe("names query key shape", () => {
	it.each(["drive", "sharedIn", "sharedOut"] as const)("a %s entry starts with the prefix renameItem invalidates", scope => {
		expect(driveNamesQueryKey(scope, "a").slice(0, 2)).toEqual(["drive", "names"])
	})
})

// Each item used to rewrite and re-render every listing holding it as its reply landed.
describe("bulk actions", () => {
	it("a bulk trash writes each listing it changes once", async () => {
		const items = ["a", "b", "c"].map(label => fileItem({ uuid: testUuid(label) }))
		testQueryClient.setQueryData(driveListing(OTHER_PARENT_UUID), items)
		testQueryClient.setQueryData(trashListing(), [])

		for (const item of items) {
			trashFile.mockResolvedValueOnce(mockFile({ uuid: item.data.uuid, parent: "trash" }))
		}

		const write = vi.spyOn(testQueryClient, "setQueryData")

		const outcome = await trashItems(items)

		expect(outcome.succeeded).toHaveLength(3)
		expect(write).toHaveBeenCalledTimes(2)
		expect(testQueryClient.getQueryData(driveListing(OTHER_PARENT_UUID))).toEqual([])
		expect(testQueryClient.getQueryData<DriveItem[]>(trashListing())?.map(item => item.data.uuid)).toEqual(
			items.map(item => item.data.uuid)
		)
	})
})
