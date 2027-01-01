import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { Dir, File, FileMeta, NormalDirsAndFiles, SharedRootDir, SocketEvent, UserInfo, UuidStr } from "@filen/sdk-rs"

// The real sdk client module imports a Vite `?worker`, unresolvable under node vitest — the drive handler
// pulls it in transitively through queries/drive + lib/actions, so it's mocked down to the listing read
// (the handler only ever runs cache patchers, never a worker op; the colour tests read their source
// listings) and the version delete, which must not follow a restore. Mirrors driveActions.test's mock boundary.
const { listDirectory, deleteFileVersionOp } = vi.hoisted(() => ({
	listDirectory: vi.fn<(target: unknown) => Promise<NormalDirsAndFiles>>(),
	deleteFileVersionOp: vi.fn<() => Promise<void>>()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { listDirectory, deleteFileVersionOp } }))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

const { logWarn, logError } = vi.hoisted(() => ({ logWarn: vi.fn(), logError: vi.fn() }))

vi.mock("@/lib/log", () => ({ log: { warn: logWarn, error: logError, info: vi.fn(), debug: vi.fn() } }))

import { queryClient as testQueryClient } from "@/queries/client"
import { ACCOUNT_QUERY_KEY } from "@/queries/account"
import {
	batchListingPatches,
	discardListingPatches,
	driveListingQueryKey,
	driveListingQueryOptions,
	driveListingQueryUpdateGlobal,
	flushListingCreates,
	queueListingCreate
} from "@/features/drive/queries/drive"
import { deleteVersion, insertIntoTrashListing } from "@/features/drive/lib/actions"
import { reroutedRoute, subscribeBranchChanges } from "@/features/drive/lib/branchChanges"
import { asListed } from "@/features/drive/lib/clipboardRecheck"
import { cachedOwnParents } from "@/features/drive/lib/ownAncestry"
import { asDirectoryOrFile, narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import {
	applyItemDeleted,
	applyItemTrashed,
	flushDeferredRecents,
	handleDriveAuthSuccess,
	handleDriveEvent,
	handleDriveReconnecting,
	markDriveEventsMissed
} from "@/features/drive/lib/socketHandlers"
import { socketAuthenticated } from "@/lib/sdk/socketSession"
import { holdUploadEchoes } from "@/features/drive/lib/uploadEchoes"
import { useTransfersStore, type Transfer } from "@/features/transfers/store/useTransfersStore"
import { replayUnlandedPreviewEvents, subscribePreviewReconcile, type PreviewReconcileEvent } from "@/features/preview/lib/previewReconcile"
import { testUuid } from "@/tests/support/uuid"
import { mockSharedFile, mockSharedRootDir, receiverRole } from "@/tests/fixtures/sdk"

const ROOT_UUID = testUuid("root")
const PARENT_A = testUuid("parent-a")
const PARENT_B = testUuid("parent-b")
// The whole-life id every fixture file carries. A content edit moves the lineage to the successor row,
// whose uuid is what a `newUUID` announces; a user trash leaves `newUUID` undefined.
const STABLE_FILE = testUuid("stable-file")
const NEW_FILE = testUuid("new-file")
// What a `fileTrash` carrying `newUUID` really names: the trashed row's OWN freshly minted stable id, not
// the lineage's — the lineage left with the successor's fileNew, so a fileTrash naming it would let a
// stable-keyed consumer tombstone the live file (the SDK's FileTrash doc comment says exactly this, and
// its live socket test asserts the two differ). fileArchived is the opposite: there `stableUUID` IS the
// lineage's on a normal edit, so those fixtures keep STABLE_FILE.
const RETIRED_STABLE = testUuid("retired-stable")

function seedRootUuid(uuid: UuidStr = ROOT_UUID): void {
	testQueryClient.setQueryData<UserInfo>(ACCOUNT_QUERY_KEY, { rootDirUuid: uuid } as UserInfo)
}

function mockFile(overrides: Partial<File> = {}): File {
	return {
		uuid: testUuid("file"),
		stableUUID: STABLE_FILE,
		parent: PARENT_A,
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: {
			type: "decoded",
			data: { name: "report.pdf", mime: "application/pdf", modified: 1_700_000_000_000n, size: 1_024n, key: "k", version: 2 }
		},
		...overrides
	}
}

function mockDir(overrides: Partial<Dir> = {}): Dir {
	return {
		uuid: testUuid("dir"),
		parent: PARENT_A,
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name: "Documents" } },
		...overrides
	}
}

function driveEvt(inner: Extract<SocketEvent, { type: "drive" }>["inner"]): Extract<SocketEvent, { type: "drive" }> {
	return { type: "drive", inner, driveMessageId: 0n }
}

function seedListing(uuid: string | null, items: DriveItem[]): void {
	testQueryClient.setQueryData(driveListingQueryKey({ variant: "drive", uuid }), items)
}

function getListing(uuid: string | null): DriveItem[] {
	return testQueryClient.getQueryData<DriveItem[]>(driveListingQueryKey({ variant: "drive", uuid })) ?? []
}

function seedTrash(items: DriveItem[]): void {
	testQueryClient.setQueryData(driveListingQueryKey({ variant: "trash", uuid: null }), items)
}

function getTrash(): DriveItem[] | undefined {
	return testQueryClient.getQueryData<DriveItem[]>(driveListingQueryKey({ variant: "trash", uuid: null }))
}

function seedFavorites(items: DriveItem[]): void {
	testQueryClient.setQueryData(driveListingQueryKey({ variant: "favorites", uuid: null }), items)
}

function getFavorites(): DriveItem[] | undefined {
	return testQueryClient.getQueryData<DriveItem[]>(driveListingQueryKey({ variant: "favorites", uuid: null }))
}

function seedRecents(items: DriveItem[]): void {
	testQueryClient.setQueryData(driveListingQueryKey({ variant: "recents", uuid: null }), items)
}

function getRecents(): DriveItem[] | undefined {
	return testQueryClient.getQueryData<DriveItem[]>(driveListingQueryKey({ variant: "recents", uuid: null }))
}

function seedFlat(variant: "links" | "sharedOut", items: DriveItem[], uuid: string | null = null): void {
	testQueryClient.setQueryData(driveListingQueryKey({ variant, uuid }), items)
}

function getFlat(variant: "links" | "sharedOut", uuid: string | null = null): DriveItem[] | undefined {
	return testQueryClient.getQueryData<DriveItem[]>(driveListingQueryKey({ variant, uuid }))
}

function copyRow(status: Transfer["status"]): Transfer {
	return {
		id: "copy",
		direction: "copy",
		name: "2 items",
		size: 0,
		bytesTransferred: 0,
		status,
		paused: false,
		parentUuid: null,
		startedAt: 0
	}
}

// A read of a cached listing that stays under way until settled.
function readUnderWay(queryKey: ReturnType<typeof driveListingQueryKey>) {
	let resolve: (items: DriveItem[]) => void = () => undefined
	const pending = new Promise<DriveItem[]>(r => {
		resolve = r
	})
	const read = testQueryClient.query({ queryKey, queryFn: () => pending, staleTime: 0 })

	return {
		fetchStatus: () => testQueryClient.getQueryState(queryKey)?.fetchStatus,
		settle: async () => {
			resolve([])
			await read
		}
	}
}

beforeEach(() => {
	testQueryClient.clear()
	discardListingPatches()
	useDriveStore.setState({ selectedItems: [] })
	useTransfersStore.setState({ transfers: [], speedSamples: [] })
	flushDeferredRecents()
	vi.clearAllMocks()
})

// Creates land per parent once their window closes (queueListingCreate), and so does what follows an event within
// its window (batchSocketEventPatches); these tests read at once.
function handleCreated(inner: Extract<SocketEvent, { type: "drive" }>["inner"]): void {
	handleDriveEvent(driveEvt(inner))
	flushListingCreates()
}

describe("drive socket handlers — additions", () => {
	it("fileNew splices the file into its parent listing", () => {
		seedListing(PARENT_A, [])
		handleCreated({ type: "fileNew", file: mockFile() })

		expect(getListing(PARENT_A).map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	it("fileNew into the root collapses the real root uuid onto the null-keyed listing", () => {
		seedRootUuid()
		seedListing(null, [])
		handleCreated({ type: "fileNew", file: mockFile({ parent: ROOT_UUID }) })

		expect(getListing(null).map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	// The upload's own result lands the row and seeds its thumbnail from the local file; landed first, the echo's
	// row would download the file for it.
	it("fileNew of a name this tab is uploading there waits for that upload to settle", () => {
		seedListing(PARENT_A, [])
		seedRecents([])

		const release = holdUploadEchoes(PARENT_A, "Report.PDF")

		handleCreated({ type: "fileNew", file: mockFile() })

		expect(getListing(PARENT_A)).toEqual([])
		expect(getRecents()).toEqual([])

		release()
		flushListingCreates()

		expect(getListing(PARENT_A).map(i => i.data.uuid)).toEqual([testUuid("file")])
		expect(getRecents()?.map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	it("fileNew of another name, or of the name in another directory, lands while an upload runs", () => {
		seedListing(PARENT_A, [])
		seedListing(PARENT_B, [])

		const release = holdUploadEchoes(PARENT_A, "other.pdf")
		const releaseB = holdUploadEchoes(PARENT_B, "report.pdf")

		handleCreated({ type: "fileNew", file: mockFile() })

		expect(getListing(PARENT_A).map(i => i.data.uuid)).toEqual([testUuid("file")])
		release()
		releaseB()
		flushListingCreates()
		expect(getListing(PARENT_B)).toEqual([])
	})

	it("an echo held for two uploads of one name lands once both settled, and a release twice counts once", () => {
		seedListing(PARENT_A, [])

		const first = holdUploadEchoes(PARENT_A, "report.pdf")
		const second = holdUploadEchoes(PARENT_A, "report.pdf")

		handleCreated({ type: "fileNew", file: mockFile() })
		first()
		first()
		flushListingCreates()

		expect(getListing(PARENT_A)).toEqual([])

		second()
		flushListingCreates()

		expect(getListing(PARENT_A).map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	// Two uploads of one name: the second replaced the first's file on the server.
	function secondVersionOf(replaced: Extract<SocketEvent, { type: "drive" }>["inner"], secondEchoLate: boolean): void {
		const first = holdUploadEchoes(PARENT_A, "report.pdf")
		const second = holdUploadEchoes(PARENT_A, "report.pdf")
		const [v1, v2] = [mockFile(), mockFile({ uuid: NEW_FILE })]

		handleDriveEvent(driveEvt({ type: "fileNew", file: v1 }))
		queueListingCreate(PARENT_A, narrowItem(v1))
		first()
		handleDriveEvent(driveEvt(replaced))

		if (!secondEchoLate) {
			handleDriveEvent(driveEvt({ type: "fileNew", file: v2 }))
		}

		queueListingCreate(PARENT_A, narrowItem(v2))
		second()

		if (secondEchoLate) {
			handleDriveEvent(driveEvt({ type: "fileNew", file: v2 }))
		}

		flushListingCreates()
	}

	it.each([
		["archived", { type: "fileArchived", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: NEW_FILE }, false],
		[
			"archived, the second echo late",
			{ type: "fileArchived", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: NEW_FILE },
			true
		],
		["replaced without versioning", { type: "fileTrash", uuid: testUuid("file"), stableUUID: RETIRED_STABLE, newUUID: NEW_FILE }, false]
	] as const)("an echo held for a version since replaced never lands: %s", (_label, replaced, secondEchoLate) => {
		seedListing(PARENT_A, [])
		seedRecents([])
		secondVersionOf(replaced, secondEchoLate)

		expect(getListing(PARENT_A).map(i => i.data.uuid)).toEqual([NEW_FILE])
		expect(getRecents()?.map(i => i.data.uuid)).toEqual([NEW_FILE])
	})

	it("an echo held for a version since replaced never wins, whichever upload's result arrives first", () => {
		seedListing(PARENT_A, [])

		const first = holdUploadEchoes(PARENT_A, "report.pdf")
		const second = holdUploadEchoes(PARENT_A, "report.pdf")
		const [v1, v2] = [mockFile(), mockFile({ uuid: NEW_FILE })]

		handleDriveEvent(driveEvt({ type: "fileNew", file: v1 }))
		handleDriveEvent(driveEvt({ type: "fileArchived", uuid: v1.uuid, stableUUID: STABLE_FILE, newUUID: NEW_FILE }))
		handleDriveEvent(driveEvt({ type: "fileNew", file: v2 }))
		queueListingCreate(PARENT_A, narrowItem(v2))
		second()
		queueListingCreate(PARENT_A, narrowItem(v1))
		first()
		flushListingCreates()

		expect(getListing(PARENT_A).map(i => i.data.uuid)).toEqual([NEW_FILE])
	})

	it.each([
		["trashed", { type: "fileTrash", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: undefined }],
		["deleted", { type: "fileDeletedPermanent", uuid: testUuid("file"), stableUUID: STABLE_FILE, versioned: false }],
		["moved", { type: "fileMove", file: mockFile({ parent: PARENT_B }) }],
		[
			"superseded by a restored version",
			{ type: "fileArchiveRestored", currentUuid: testUuid("file"), file: mockFile({ uuid: NEW_FILE }) }
		]
	] as const)("a held echo of a file since %s never brings it back", (_label, gone) => {
		seedListing(PARENT_A, [])

		const release = holdUploadEchoes(PARENT_A, "report.pdf")

		handleDriveEvent(driveEvt({ type: "fileNew", file: mockFile() }))
		handleDriveEvent(driveEvt(gone))
		release()
		flushListingCreates()

		expect(getListing(PARENT_A).map(i => i.data.uuid)).not.toContain(testUuid("file"))
	})

	it("a held echo lands with the name and favorite its file got meanwhile", () => {
		seedListing(PARENT_A, [])

		const release = holdUploadEchoes(PARENT_A, "report.pdf")

		handleDriveEvent(driveEvt({ type: "fileNew", file: mockFile() }))
		handleDriveEvent(
			driveEvt({
				type: "fileMetadataChanged",
				uuid: testUuid("file"),
				metadata: {
					type: "decoded",
					data: { name: "renamed.pdf", mime: "application/pdf", modified: 1n, size: 1n, key: "k", version: 2 }
				}
			})
		)
		handleDriveEvent(driveEvt({ type: "itemFavorite", item: { type: "file", ...mockFile({ favorited: true }) } }))
		release()
		flushListingCreates()

		expect(getListing(PARENT_A).map(i => [i.data.decryptedMeta?.name, i.data.favorited])).toEqual([["renamed.pdf", true]])
	})

	it("fileNew into the root is held by an upload into the null-keyed root", () => {
		seedRootUuid()
		seedListing(null, [])

		const release = holdUploadEchoes(null, "report.pdf")

		handleCreated({ type: "fileNew", file: mockFile({ parent: ROOT_UUID }) })

		expect(getListing(null)).toEqual([])

		release()
		flushListingCreates()

		expect(getListing(null).map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	it("folderSubCreated splices the directory into its parent listing", () => {
		seedListing(PARENT_A, [])
		handleCreated({ type: "folderSubCreated", dir: mockDir() })

		expect(getListing(PARENT_A).map(i => i.data.uuid)).toEqual([testUuid("dir")])
	})

	it.each([
		["fileNew", () => driveEvt({ type: "fileNew", file: mockFile() })],
		["folderSubCreated", () => driveEvt({ type: "folderSubCreated", dir: mockDir() })],
		["fileRestore", () => driveEvt({ type: "fileRestore", file: mockFile() })],
		["folderRestore", () => driveEvt({ type: "folderRestore", dir: mockDir() })],
		["fileArchiveRestored", () => driveEvt({ type: "fileArchiveRestored", currentUuid: testUuid("old"), file: mockFile() })]
	])("%s never creates a listing for a parent nobody has read", (_label, buildEvent) => {
		handleDriveEvent(buildEvent())
		flushListingCreates()

		expect(testQueryClient.getQueryData(driveListingQueryKey({ variant: "drive", uuid: PARENT_A }))).toBeUndefined()
	})

	it("fileRestore removes the item everywhere then re-adds it to its parent (trash included)", () => {
		seedTrash([narrowItem(mockFile())])
		seedListing(PARENT_A, [])
		handleDriveEvent(driveEvt({ type: "fileRestore", file: mockFile() }))

		expect(getTrash()).toEqual([])
		expect(getListing(PARENT_A).map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	it("fileArchiveRestored drops both the restored uuid and the superseded current uuid before splicing", () => {
		const superseded = narrowItem(mockFile({ uuid: testUuid("old-current") }))
		seedListing(PARENT_A, [superseded])
		handleDriveEvent(driveEvt({ type: "fileArchiveRestored", currentUuid: testUuid("old-current"), file: mockFile() }))

		expect(getListing(PARENT_A).map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	it("folderRestore removes the directory everywhere then re-adds it to its parent (trash included)", () => {
		seedTrash([narrowItem(mockDir())])
		seedListing(PARENT_A, [])
		handleDriveEvent(driveEvt({ type: "folderRestore", dir: mockDir() }))

		expect(getTrash()).toEqual([])
		expect(getListing(PARENT_A).map(i => i.data.uuid)).toEqual([testUuid("dir")])
	})

	it.each([
		["fileRestore", () => driveEvt({ type: "fileRestore", file: mockFile() })],
		["folderRestore", () => driveEvt({ type: "folderRestore", dir: mockDir() })]
	])("%s marks the Shared by me root stale: the server restored the shares", (_label, buildEvent) => {
		const sharedOutRoot = driveListingQueryKey({ variant: "sharedOut", uuid: null })

		testQueryClient.setQueryData(sharedOutRoot, [])
		handleDriveEvent(buildEvent())

		expect(testQueryClient.getQueryState(sharedOutRoot)?.isInvalidated).toBe(true)
	})

	it("folderRestore splices into the NEW parent the payload carries, not the listing it came from", () => {
		seedListing(PARENT_A, [narrowItem(mockDir())])
		seedListing(PARENT_B, [])
		handleDriveEvent(driveEvt({ type: "folderRestore", dir: mockDir({ parent: PARENT_B }) }))

		expect(getListing(PARENT_A)).toEqual([])
		expect(getListing(PARENT_B).map(i => i.data.uuid)).toEqual([testUuid("dir")])
	})

	it("folderRestore into the root collapses the real root uuid onto the null-keyed listing", () => {
		seedRootUuid()
		seedListing(null, [])
		handleDriveEvent(driveEvt({ type: "folderRestore", dir: mockDir({ parent: ROOT_UUID }) }))

		expect(getListing(null).map(i => i.data.uuid)).toEqual([testUuid("dir")])
	})
})

describe("drive socket handlers — moves", () => {
	it("fileMove removes from wherever it was and adds to the new parent", () => {
		seedListing(PARENT_A, [narrowItem(mockFile())])
		seedListing(PARENT_B, [])
		handleDriveEvent(driveEvt({ type: "fileMove", file: mockFile({ parent: PARENT_B }) }))

		expect(getListing(PARENT_A)).toEqual([])
		expect(getListing(PARENT_B).map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	it("folderMove removes from wherever it was and adds to the new parent", () => {
		seedListing(PARENT_A, [narrowItem(mockDir())])
		seedListing(PARENT_B, [])
		handleDriveEvent(driveEvt({ type: "folderMove", dir: mockDir({ parent: PARENT_B }) }))

		expect(getListing(PARENT_A)).toEqual([])
		expect(getListing(PARENT_B).map(i => i.data.uuid)).toEqual([testUuid("dir")])
	})

	it("fileMove keeps a favorite in the cached Favorites listing with its new parent", () => {
		seedListing(PARENT_A, [narrowItem(mockFile({ favorited: true }))])
		seedFavorites([narrowItem(mockFile({ favorited: true }))])
		handleDriveEvent(driveEvt({ type: "fileMove", file: mockFile({ parent: PARENT_B, favorited: true }) }))

		expect(getFavorites()?.map(i => [i.data.uuid, i.data.parent])).toEqual([[testUuid("file"), PARENT_B]])
		expect(getListing(PARENT_A)).toEqual([])
	})

	it("fileMove keeps a recent and a linked row in place with the new parent", () => {
		seedRecents([narrowItem(mockFile())])
		seedFlat("links", [narrowItem(mockFile())])
		handleDriveEvent(driveEvt({ type: "fileMove", file: mockFile({ parent: PARENT_B }) }))

		expect(getRecents()?.map(i => i.data.parent)).toEqual([PARENT_B])
		expect(getFlat("links")?.map(i => i.data.parent)).toEqual([PARENT_B])
	})

	it("folderMove keeps a favorite directory in Favorites with its new parent", () => {
		seedFavorites([narrowItem(mockDir({ favorited: true }))])
		handleDriveEvent(driveEvt({ type: "folderMove", dir: mockDir({ parent: PARENT_B, favorited: true }) }))

		expect(getFavorites()?.map(i => [i.data.uuid, i.data.parent])).toEqual([[testUuid("dir"), PARENT_B]])
	})

	it("a move never adds the row to a flat listing that didn't hold it", () => {
		seedFavorites([])
		seedRecents([])
		handleDriveEvent(driveEvt({ type: "fileMove", file: mockFile({ parent: PARENT_B }) }))

		expect(getFavorites()).toEqual([])
		expect(getRecents()).toEqual([])
	})

	it("a move takes the row out of the trash", () => {
		seedTrash([narrowItem(mockFile())])
		handleDriveEvent(driveEvt({ type: "fileMove", file: mockFile({ parent: PARENT_B }) }))

		expect(getTrash()).toEqual([])
	})

	it("a move keeps a shared root row but drops it from a nested shared listing it left", () => {
		const row = narrowItem(mockFile())

		seedFlat("sharedOut", [row])
		seedFlat("sharedOut", [row], PARENT_A)
		handleDriveEvent(driveEvt({ type: "fileMove", file: mockFile({ parent: PARENT_B }) }))

		expect(getFlat("sharedOut")).toEqual([row])
		expect(getFlat("sharedOut", PARENT_A)).toEqual([])
	})
})

describe("drive socket handlers — favorites rejoin", () => {
	it("fileRestore of a favorited file puts it back in Favorites", () => {
		seedTrash([narrowItem(mockFile({ favorited: true }))])
		seedFavorites([])
		handleDriveEvent(driveEvt({ type: "fileRestore", file: mockFile({ favorited: true }) }))

		expect(getFavorites()?.map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	it("folderRestore of a favorited directory puts it back in Favorites", () => {
		seedFavorites([])
		handleDriveEvent(driveEvt({ type: "folderRestore", dir: mockDir({ favorited: true }) }))

		expect(getFavorites()?.map(i => i.data.uuid)).toEqual([testUuid("dir")])
	})

	it("an edited favorite's successor replaces it in Favorites", () => {
		seedFavorites([narrowItem(mockFile({ favorited: true }))])
		handleDriveEvent(driveEvt({ type: "fileArchived", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: NEW_FILE }))
		handleCreated({ type: "fileNew", file: mockFile({ uuid: NEW_FILE, favorited: true }) })

		expect(getFavorites()?.map(i => i.data.uuid)).toEqual([NEW_FILE])
	})

	it("fileArchiveRestored of a favorite swaps the restored version into Favorites", () => {
		seedFavorites([narrowItem(mockFile({ uuid: testUuid("old-current"), favorited: true }))])
		handleDriveEvent(
			driveEvt({ type: "fileArchiveRestored", currentUuid: testUuid("old-current"), file: mockFile({ favorited: true }) })
		)

		expect(getFavorites()?.map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	// The payload carries the flag the restored version had when it was superseded.
	it.each([true, false])("fileArchiveRestored keeps the favorite (%s) of the row it replaces over the payload's", favorited => {
		const current = narrowItem(mockFile({ uuid: testUuid("old-current"), favorited }))
		seedListing(PARENT_A, [current])
		seedFavorites(favorited ? [current] : [])

		const revised: boolean[] = []
		const unsubscribe = subscribePreviewReconcile(event => {
			if (event.type === "revised") {
				revised.push(event.revision.item.data.favorited)
			}
		})

		handleDriveEvent(
			driveEvt({ type: "fileArchiveRestored", currentUuid: testUuid("old-current"), file: mockFile({ favorited: !favorited }) })
		)
		unsubscribe()

		expect(getListing(PARENT_A).map(i => [i.data.uuid, i.data.favorited])).toEqual([[testUuid("file"), favorited]])
		expect(getFavorites()?.map(i => i.data.uuid)).toEqual(favorited ? [testUuid("file")] : [])
		expect(revised).toEqual([favorited])
	})

	it("fileArchiveRestored keeps the favorite of the row this client's own restore already put there", () => {
		seedListing(PARENT_A, [narrowItem(mockFile({ favorited: true }))])
		handleDriveEvent(driveEvt({ type: "fileArchiveRestored", currentUuid: testUuid("old-current"), file: mockFile() }))

		expect(getListing(PARENT_A).map(i => i.data.favorited)).toEqual([true])
	})

	it("fileArchiveRestored swaps the restored version into Recents, once, and adds no file Recents didn't list", () => {
		const other = narrowItem(mockFile({ uuid: testUuid("other") }))
		const superseded = narrowItem(mockFile({ uuid: testUuid("old-current") }))
		const restored = driveEvt({ type: "fileArchiveRestored", currentUuid: testUuid("old-current"), file: mockFile() })

		seedRecents([superseded, other])
		handleDriveEvent(restored)
		handleCreated(restored.inner)
		expect(getRecents()?.map(i => i.data.uuid)).toEqual([testUuid("file"), testUuid("other")])

		seedRecents([other])
		handleCreated(restored.inner)
		expect(getRecents()).toEqual([other])
	})

	// The guard on deleting a version reads the listing for the file's live one.
	it("a version restored elsewhere within an open window can't be deleted from then on", async () => {
		const current = narrowItem(mockFile({ uuid: testUuid("old-current") }))
		const file = asDirectoryOrFile(current)

		if (file.type !== "file") {
			throw new Error("not a file")
		}

		seedListing(PARENT_A, [current])
		handleDriveEvent(driveEvt({ type: "folderColorChanged", uuid: testUuid("dir"), color: "blue" }))
		handleDriveEvent(driveEvt({ type: "folderColorChanged", uuid: testUuid("dir"), color: "green" }))
		handleDriveEvent(driveEvt({ type: "fileArchiveRestored", currentUuid: testUuid("old-current"), file: mockFile() }))

		const { bucket, region, chunks, size, timestamp, uuid, meta } = mockFile()
		const outcome = await deleteVersion(file, {
			bucket,
			region,
			chunks,
			size,
			timestamp,
			uuid,
			metadata: meta,
			stableUUID: STABLE_FILE
		})

		expect(outcome.status).toBe("error")
		expect(deleteFileVersionOp).not.toHaveBeenCalled()
	})

	it("versions restored and replaced within one window leave only the last in Recents", () => {
		seedRecents([narrowItem(mockFile({ uuid: testUuid("v3") }))])
		handleDriveEvent(driveEvt({ type: "folderColorChanged", uuid: testUuid("dir"), color: "blue" }))
		handleDriveEvent(driveEvt({ type: "fileArchiveRestored", currentUuid: testUuid("v3"), file: mockFile({ uuid: testUuid("v1") }) }))
		handleDriveEvent(driveEvt({ type: "fileArchiveRestored", currentUuid: testUuid("v1"), file: mockFile({ uuid: testUuid("v2") }) }))
		flushListingCreates()

		expect(getRecents()?.map(i => i.data.uuid)).toEqual([testUuid("v2")])
	})

	it("a Recents read under way when versions are restored returns the last one", async () => {
		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		listDirectory.mockReturnValueOnce(pending.promise)

		const read = testQueryClient.query(driveListingQueryOptions("recents", null))

		handleDriveEvent(
			driveEvt({ type: "fileArchiveRestored", currentUuid: testUuid("old-current"), file: mockFile({ uuid: testUuid("v1") }) })
		)
		handleDriveEvent(driveEvt({ type: "fileArchiveRestored", currentUuid: testUuid("v1"), file: mockFile() }))
		pending.resolve({ dirs: [], files: [mockFile({ uuid: testUuid("old-current") })] })
		await read

		expect(getRecents()?.map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	it("a new file joins Recents", () => {
		seedRecents([])
		handleCreated({ type: "fileNew", file: mockFile() })

		expect(getRecents()?.map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	it("while a copy runs, new files leave Recents alone; it is re-read once after the last copy settles", () => {
		seedRecents([])
		useTransfersStore.setState({ transfers: [copyRow("copying"), { ...copyRow("copying"), id: "copy-2" }] })

		handleDriveEvent(driveEvt({ type: "fileNew", file: mockFile() }))
		handleCreated({ type: "fileNew", file: mockFile({ uuid: testUuid("file-2") }) })

		expect(getRecents()).toEqual([])

		const recentsQuery = () =>
			testQueryClient.getQueryCache().find({ queryKey: driveListingQueryKey({ variant: "recents", uuid: null }) })

		// One copy still runs: nothing yet.
		useTransfersStore.setState({ transfers: [copyRow("done"), { ...copyRow("copying"), id: "copy-2" }] })
		flushDeferredRecents()

		expect(recentsQuery()?.state.isInvalidated).toBe(false)

		useTransfersStore.setState({ transfers: [copyRow("done"), { ...copyRow("completedWithErrors"), id: "copy-2" }] })
		flushDeferredRecents()

		expect(recentsQuery()?.state.isInvalidated).toBe(true)
	})

	it("an extract running, or waiting for its turn, defers Recents the same way", () => {
		seedRecents([])
		useTransfersStore.setState({ transfers: [{ ...copyRow("extracting"), id: "extract", direction: "extract" }] })

		handleCreated({ type: "fileNew", file: mockFile() })

		expect(getRecents()).toEqual([])

		useTransfersStore.setState({ transfers: [{ ...copyRow("done"), id: "extract", direction: "extract" }] })
		flushDeferredRecents()

		expect(
			testQueryClient.getQueryCache().find({ queryKey: driveListingQueryKey({ variant: "recents", uuid: null }) })?.state
				.isInvalidated
		).toBe(true)
	})

	it("flushing with nothing deferred reads nothing", () => {
		seedRecents([])
		flushDeferredRecents()

		expect(
			testQueryClient.getQueryCache().find({ queryKey: driveListingQueryKey({ variant: "recents", uuid: null }) })?.state
				.isInvalidated
		).toBe(false)
	})

	it("an unfavorited new file leaves Favorites alone", () => {
		seedFavorites([])
		handleCreated({ type: "fileNew", file: mockFile() })

		expect(getFavorites()).toEqual([])
	})
})

describe("drive socket handlers — removals + selection purge", () => {
	it("fileTrash removes the row from every normal listing and purges the selection", () => {
		const item = narrowItem(mockFile())
		seedListing(PARENT_A, [item])
		seedFavorites([item])
		seedRecents([item])
		useDriveStore.setState({ selectedItems: [item] })

		handleDriveEvent(driveEvt({ type: "fileTrash", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: undefined }))

		expect(getListing(PARENT_A)).toEqual([])
		expect(getFavorites()).toEqual([])
		expect(getRecents()).toEqual([])
		expect(useDriveStore.getState().selectedItems).toEqual([])
	})

	it("fileDeletedPermanent removes the row from every listing and purges the selection", () => {
		const item = narrowItem(mockFile())
		seedListing(PARENT_A, [item])
		useDriveStore.setState({ selectedItems: [item] })

		handleDriveEvent(driveEvt({ type: "fileDeletedPermanent", uuid: testUuid("file"), stableUUID: STABLE_FILE, versioned: false }))

		expect(getListing(PARENT_A)).toEqual([])
		expect(useDriveStore.getState().selectedItems).toEqual([])
	})

	it("fileDeletedPermanent of a version leaves the live file alone — only an archived version died", () => {
		// Its uuid names the deleted VERSION. A listing cached before a content rotation still holds the old
		// uuid as the live row, so acting on this would make an existing file vanish until the next refetch.
		const item = narrowItem(mockFile())
		seedListing(PARENT_A, [item])
		useDriveStore.setState({ selectedItems: [item] })

		handleDriveEvent(
			driveEvt({ type: "fileDeletedPermanent", uuid: testUuid("file"), stableUUID: testUuid("stable"), versioned: true })
		)

		expect(getListing(PARENT_A).map(i => i.data.uuid)).toEqual([testUuid("file")])
		expect(useDriveStore.getState().selectedItems).toHaveLength(1)
	})

	it("folderDeletedPermanent removes the directory from every listing and purges the selection", () => {
		const item = narrowItem(mockDir())
		seedListing(PARENT_A, [item])
		seedTrash([item])
		useDriveStore.setState({ selectedItems: [item] })

		handleDriveEvent(driveEvt({ type: "folderDeletedPermanent", uuid: testUuid("dir") }))

		expect(getListing(PARENT_A)).toEqual([])
		expect(getTrash()).toEqual([])
		expect(useDriveStore.getState().selectedItems).toEqual([])
	})

	it("folderTrash removes the directory from every normal listing", () => {
		seedListing(PARENT_A, [narrowItem(mockDir())])
		handleDriveEvent(driveEvt({ type: "folderTrash", parent: PARENT_A, uuid: testUuid("dir") }))

		expect(getListing(PARENT_A)).toEqual([])
	})

	it("fileArchived strips the superseded row from every listing and purges the selection", () => {
		const item = narrowItem(mockFile())
		seedListing(PARENT_A, [item])
		seedRecents([item])
		useDriveStore.setState({ selectedItems: [item] })

		handleDriveEvent(driveEvt({ type: "fileArchived", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: NEW_FILE }))

		expect(getListing(PARENT_A)).toEqual([])
		expect(getRecents()).toEqual([])
		expect(useDriveStore.getState().selectedItems).toEqual([])
	})

	// A version rotation is not a trashing: the successor arrives as its own fileNew, so the superseded
	// uuid must never surface in the trash listing.
	it("fileArchived never adds the superseded row to the trash listing", () => {
		const item = narrowItem(mockFile())
		seedListing(PARENT_A, [item])
		seedTrash([])

		handleDriveEvent(driveEvt({ type: "fileArchived", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: NEW_FILE }))

		expect(getTrash()).toEqual([])
	})

	// The path an archive job's own "move originals to trash" takes for its sources, ahead of the echo.
	it("applyItemTrashed moves an item into the trash listing, and its echo leaves it there once", () => {
		const item = narrowItem(mockDir())
		seedListing(PARENT_A, [item])
		seedTrash([])
		useDriveStore.setState({ selectedItems: [item] })

		applyItemTrashed(testUuid("dir"), "directory")
		handleDriveEvent(driveEvt({ type: "folderTrash", parent: PARENT_A, uuid: testUuid("dir") }))

		expect(getListing(PARENT_A)).toEqual([])
		expect(getTrash()?.map(i => i.data.uuid)).toEqual([testUuid("dir")])
		expect(useDriveStore.getState().selectedItems).toEqual([])
	})

	it("applyItemDeleted strips the item from every listing, the trash included", () => {
		const item = narrowItem(mockFile())
		seedListing(PARENT_A, [item])
		seedTrash([item])

		applyItemDeleted(testUuid("file"))

		expect(getListing(PARENT_A)).toEqual([])
		expect(getTrash()).toEqual([])
	})

	it("deleteVersioned is logged and mutates nothing", () => {
		const item = narrowItem(mockFile())
		seedListing(PARENT_A, [item])
		useDriveStore.setState({ selectedItems: [item] })

		handleDriveEvent(driveEvt({ type: "deleteVersioned" }))

		expect(getListing(PARENT_A).map(i => i.data.uuid)).toEqual([testUuid("file")])
		expect(useDriveStore.getState().selectedItems).toEqual([item])
		expect(logWarn).toHaveBeenCalled()
	})
})

// The realtime echo of a trash (another device, another tab, or this tab's own action) must not make
// the item disappear from the ONE listing it just joined: a fan-out removal alone leaves an already-open
// /trash showing nothing until its next refetch.
describe("drive socket handlers — trash listing membership", () => {
	it("fileTrash moves the row INTO an already-fetched trash listing", () => {
		const item = narrowItem(mockFile())
		seedListing(PARENT_A, [item])
		seedTrash([])

		handleDriveEvent(driveEvt({ type: "fileTrash", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: undefined }))

		expect(getListing(PARENT_A)).toEqual([])
		expect(getTrash()?.map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	it("the echo of this client's own trash leaves the trash listing unwritten", () => {
		const trashed = narrowItem(mockFile({ parent: "trash" }))
		const listing = [trashed]
		seedTrash(listing)

		handleDriveEvent(driveEvt({ type: "fileTrash", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: undefined }))

		expect(getTrash()).toBe(listing)
	})

	// A bulk trash queues its patches for one write per listing; its own echoes must not land them early.
	it("the echoes of a bulk trash still running leave its patches queued for one write per listing", async () => {
		const [a, b] = [narrowItem(mockFile({ uuid: testUuid("a") })), narrowItem(mockFile({ uuid: testUuid("b") }))]
		const trashedA = narrowItem(mockFile({ uuid: testUuid("a"), parent: "trash" }))
		const trashedB = narrowItem(mockFile({ uuid: testUuid("b"), parent: "trash" }))
		seedListing(PARENT_A, [a, b])
		seedTrash([])
		const write = vi.spyOn(testQueryClient, "setQueryData")

		await batchListingPatches(async () => {
			for (const trashed of [trashedA, trashedB]) {
				await Promise.resolve()

				driveListingQueryUpdateGlobal({ type: "remove", uuid: trashed.data.uuid }, ({ variant }) => variant !== "trash")
				insertIntoTrashListing(trashed, true)
				handleDriveEvent(driveEvt({ type: "fileTrash", uuid: trashed.data.uuid, stableUUID: STABLE_FILE, newUUID: undefined }))
			}

			expect(write).not.toHaveBeenCalled()
		})

		expect(write).toHaveBeenCalledTimes(2)
		expect(getListing(PARENT_A)).toEqual([])
		expect(getTrash()).toEqual([trashedA, trashedB])
	})

	it("fileTrash leaves a row the trash listing already holds in place (a re-delivered echo never drops it)", () => {
		seedTrash([narrowItem(mockFile())])

		handleDriveEvent(driveEvt({ type: "fileTrash", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: undefined }))
		handleDriveEvent(driveEvt({ type: "fileTrash", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: undefined }))

		expect(getTrash()?.map(i => i.data.uuid)).toEqual([testUuid("file")])
	})

	it("fileTrash carrying newUUID never reaches the trash listing — it is a versioning-disabled edit", () => {
		// The SDK documents newUUID as "an edit on a versioning-disabled account, NOT a user trash action".
		// The superseded row still leaves its normal listing (its fileNew successor splices in beside it),
		// but showing a just-saved file in Trash would be plainly wrong.
		const item = narrowItem(mockFile())
		seedListing(PARENT_A, [item])
		seedTrash([])

		handleDriveEvent(driveEvt({ type: "fileTrash", uuid: testUuid("file"), stableUUID: RETIRED_STABLE, newUUID: NEW_FILE }))

		expect(getListing(PARENT_A)).toEqual([])
		expect(getTrash()).toEqual([])
	})

	it("folderTrash moves the directory INTO an already-fetched trash listing", () => {
		seedListing(PARENT_A, [narrowItem(mockDir())])
		seedTrash([])

		handleDriveEvent(driveEvt({ type: "folderTrash", parent: PARENT_A, uuid: testUuid("dir") }))

		expect(getTrash()?.map(i => i.data.uuid)).toEqual([testUuid("dir")])
	})

	it("never conjures a trash listing nobody has opened", () => {
		seedListing(PARENT_A, [narrowItem(mockFile())])

		handleDriveEvent(driveEvt({ type: "fileTrash", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: undefined }))

		expect(getTrash()).toBeUndefined()
	})

	it("applies the removal alone when no cached listing holds the trashed uuid", () => {
		seedTrash([])

		handleDriveEvent(
			driveEvt({ type: "fileTrash", uuid: testUuid("unknown"), stableUUID: testUuid("stable-unknown"), newUUID: undefined })
		)

		expect(getTrash()).toEqual([])
	})

	// The owner trashing a file they shared with this account removes it from the shared listing; it
	// never lands in THIS account's trash.
	it("never moves a shared-in row into this account's trash listing", () => {
		const shared = narrowItem({
			...mockFile({ stableUUID: undefined }),
			sharingRole: receiverRole(7, "sharer@filen.io")
		})
		testQueryClient.setQueryData(driveListingQueryKey({ variant: "sharedIn", uuid: null }), [shared])
		seedTrash([])

		handleDriveEvent(driveEvt({ type: "fileTrash", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: undefined }))

		expect(testQueryClient.getQueryData<DriveItem[]>(driveListingQueryKey({ variant: "sharedIn", uuid: null }))).toEqual([])
		expect(getTrash()).toEqual([])
	})

	// A cancelled read reverts and never retries on its own; the read applies the insert to its result.
	it("patches membership without cancelling a trash read under way", async () => {
		seedListing(PARENT_A, [narrowItem(mockFile())])
		seedTrash([])
		const read = readUnderWay(driveListingQueryKey({ variant: "trash", uuid: null }))

		handleDriveEvent(driveEvt({ type: "fileTrash", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: undefined }))

		expect(read.fetchStatus()).toBe("fetching")
		expect(getTrash()?.map(i => i.data.uuid)).toEqual([testUuid("file")])

		await read.settle()
	})
})

describe("drive socket handlers — batched creates", () => {
	// A copy or a many-file upload lands one create per item and its echo repeats it; each used to
	// rewrite and re-render the whole parent listing and Recents on its own.
	it("a burst of creates lands in one write per listing once its window closes", () => {
		seedListing(PARENT_A, [])
		seedRecents([])
		const write = vi.spyOn(testQueryClient, "setQueryData")

		for (let i = 0; i < 20; i++) {
			const file = mockFile({
				uuid: testUuid(`file${String(i)}`),
				meta: {
					type: "decoded",
					data: { name: `${String(i)}.pdf`, mime: "application/pdf", modified: 1n, size: 1n, key: "k", version: 2 }
				}
			})

			handleDriveEvent(driveEvt({ type: "fileNew", file }))
			handleDriveEvent(driveEvt({ type: "fileNew", file }))
		}

		handleDriveEvent(driveEvt({ type: "folderSubCreated", dir: mockDir() }))

		expect(write).not.toHaveBeenCalled()

		flushListingCreates()

		expect(write).toHaveBeenCalledTimes(2)
		expect(getListing(PARENT_A)).toHaveLength(21)
		expect(getRecents()).toHaveLength(20)
	})

	// An action on many files elsewhere sends an event per file.
	it("a burst of trashes, moves, new files and replaced versions writes a listing twice", () => {
		const labels = Array.from({ length: 40 }, (_, i) => `file${String(i)}`)
		const numbered = (label: string, overrides: Partial<File> = {}): File =>
			mockFile({
				uuid: testUuid(label),
				meta: {
					type: "decoded",
					data: { name: `${label}.pdf`, mime: "application/pdf", modified: 1n, size: 1n, key: "k", version: 2 }
				},
				...overrides
			})
		seedListing(
			PARENT_A,
			labels.map(label => narrowItem(numbered(label)))
		)
		seedListing(PARENT_B, [])
		seedTrash([])
		const write = vi.spyOn(testQueryClient, "setQueryData")

		for (const [index, label] of labels.entries()) {
			const uuid = testUuid(label)

			switch (index % 4) {
				case 0:
					handleDriveEvent(driveEvt({ type: "fileTrash", uuid, stableUUID: STABLE_FILE, newUUID: undefined }))
					break
				case 1:
					handleDriveEvent(driveEvt({ type: "fileMove", file: numbered(label, { parent: PARENT_B }) }))
					break
				case 2:
					handleDriveEvent(driveEvt({ type: "fileNew", file: numbered(label, { uuid: testUuid(`${label}-v2`) }) }))
					handleDriveEvent(driveEvt({ type: "fileArchived", uuid, stableUUID: STABLE_FILE, newUUID: testUuid(`${label}-v2`) }))
					break
				default:
					break
			}
		}

		// The first event's: the listing left, and the trash.
		expect(write).toHaveBeenCalledTimes(2)

		flushListingCreates()

		// One more of each, and the moves' destination.
		expect(write).toHaveBeenCalledTimes(5)

		const pick = (rest: number, suffix = ""): string[] =>
			labels.filter((_, index) => index % 4 === rest).map(label => testUuid(`${label}${suffix}`))

		expect(getTrash()?.map(i => i.data.uuid)).toEqual(pick(0))
		expect(getListing(PARENT_B).map(i => i.data.uuid)).toEqual(pick(1))
		expect(new Set(getListing(PARENT_A).map(i => i.data.uuid))).toEqual(new Set([...pick(2, "-v2"), ...pick(3)]))
	})

	// The queued row is what the trash insert is read from, and the trash must not be undone later.
	it("a trash right after a create moves the new row into the trash for good", () => {
		seedListing(PARENT_A, [])
		seedTrash([])

		handleDriveEvent(driveEvt({ type: "fileNew", file: mockFile() }))
		handleDriveEvent(driveEvt({ type: "fileTrash", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: undefined }))
		flushListingCreates()

		expect(getListing(PARENT_A)).toEqual([])
		expect(getTrash()?.map(i => i.data.uuid)).toEqual([testUuid("file")])
	})
})

// What is read once, or taken from a row on screen, while changes to the listings still wait for their window.
describe("drive socket handlers — a listing read behind queued changes", () => {
	const named = (label: string, parent: UuidStr): Dir =>
		mockDir({ uuid: testUuid(label), parent, meta: { type: "decoded", data: { name: label } } })

	// The routes the directory open at `path` is sent to, and whether each found its listings in step already.
	function followRoute(path: string[]): { path: string[]; listed: boolean }[] {
		const routes: { path: string[]; listed: boolean }[] = []

		onTestFinished(
			subscribeBranchChanges(change => {
				const next = reroutedRoute("drive", path, change, cachedOwnParents)

				if (next !== null) {
					const [uuid] = next.path.slice(-1)

					routes.push({
						path: next.path,
						listed: getListing(next.path.at(-2) ?? null).some(row => row.data.uuid === uuid)
					})
				}
			})
		)

		return routes
	}

	it("a directory created elsewhere and the open one moved into it at once gives the route both", () => {
		seedRootUuid()
		seedListing(null, [narrowItem(named("open", ROOT_UUID))])
		const routes = followRoute([testUuid("open")])

		handleDriveEvent(driveEvt({ type: "folderSubCreated", dir: named("created", ROOT_UUID) }))
		handleDriveEvent(driveEvt({ type: "folderMove", dir: named("open", testUuid("created")) }))

		expect(routes.map(route => route.path)).toEqual([[testUuid("created"), testUuid("open")]])
	})

	it("the open directory's new parent, itself moved within the window, gives its new place", () => {
		seedRootUuid()
		seedListing(
			null,
			["open", "parent", "above", "other"].map(label => narrowItem(named(label, ROOT_UUID)))
		)
		seedListing(testUuid("above"), [])
		seedListing(testUuid("parent"), [])
		const routes = followRoute([testUuid("open")])

		handleDriveEvent(driveEvt({ type: "folderMove", dir: named("other", testUuid("above")) }))
		handleDriveEvent(driveEvt({ type: "folderMove", dir: named("parent", testUuid("above")) }))
		handleDriveEvent(driveEvt({ type: "folderMove", dir: named("open", testUuid("parent")) }))

		expect(routes).toEqual([{ path: [testUuid("above"), testUuid("parent"), testUuid("open")], listed: true }])
	})

	it("a copy of a row whose replacement is queued is looked up before its paste", async () => {
		socketAuthenticated()
		listDirectory.mockResolvedValueOnce({ dirs: [], files: [mockFile()] })
		await testQueryClient.query(driveListingQueryOptions("drive", PARENT_A))
		const [row] = getListing(PARENT_A)

		if (row === undefined) {
			throw new Error("no row")
		}

		expect(asListed([row]).current).toBe(true)

		handleDriveEvent(driveEvt({ type: "folderSubCreated", dir: mockDir() }))
		handleDriveEvent(driveEvt({ type: "fileArchived", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: NEW_FILE }))
		handleDriveEvent(driveEvt({ type: "fileNew", file: mockFile({ uuid: NEW_FILE }) }))

		expect(asListed([row]).current).toBe(false)
	})

	it("a preview opened before a queued change lands is told of it, one opened after is not", () => {
		seedListing(PARENT_A, [narrowItem(mockFile())])

		handleDriveEvent(driveEvt({ type: "folderSubCreated", dir: mockDir() }))
		handleDriveEvent(driveEvt({ type: "fileArchived", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: NEW_FILE }))
		handleDriveEvent(driveEvt({ type: "fileNew", file: mockFile({ uuid: NEW_FILE }) }))

		const events: PreviewReconcileEvent[] = []
		onTestFinished(subscribePreviewReconcile(event => events.push(event)))

		replayUnlandedPreviewEvents()
		expect(events.map(event => (event.type === "revised" ? event.revision.item.data.uuid : event.type))).toEqual([NEW_FILE])

		flushListingCreates()
		replayUnlandedPreviewEvents()
		expect(events).toHaveLength(1)
	})
})

// The socket's directory move and restore payloads carry no colour: the SDK fills in the default.
describe("drive socket handlers — directory colour on move and restore", () => {
	function colorOf(items: DriveItem[] | undefined, uuid: string): string | undefined {
		const row = items?.find(item => item.data.uuid === uuid)

		return row?.type === "directory" ? row.data.color : undefined
	}

	function isInvalidated(uuid: string | null): boolean | undefined {
		return testQueryClient.getQueryState(driveListingQueryKey({ variant: "drive", uuid }))?.isInvalidated
	}

	function flatInvalidated(variant: "trash" | "favorites"): boolean | undefined {
		return testQueryClient.getQueryState(driveListingQueryKey({ variant, uuid: null }))?.isInvalidated
	}

	// Read from the server under the live socket, so every event since has reached its rows.
	async function readListing(variant: "drive" | "trash" | "favorites", uuid: string | null, dirs: Dir[]): Promise<void> {
		socketAuthenticated()
		listDirectory.mockResolvedValueOnce({ dirs, files: [] })

		await testQueryClient.query(driveListingQueryOptions(variant, uuid))
	}

	it("folderMove keeps the colour its current row holds, in the destination and in Favorites", async () => {
		const blue = mockDir({ color: "blue", favorited: true })
		await readListing("drive", PARENT_A, [blue])
		seedListing(PARENT_B, [])
		seedFavorites([narrowItem(blue)])

		handleDriveEvent(driveEvt({ type: "folderMove", dir: mockDir({ parent: PARENT_B, favorited: true }) }))

		expect(colorOf(getListing(PARENT_B), testUuid("dir"))).toBe("blue")
		expect(colorOf(getFavorites(), testUuid("dir"))).toBe("blue")
		expect(isInvalidated(PARENT_B)).toBe(false)
	})

	it("folderRestore keeps the colour of the row a current trash listing holds", async () => {
		await readListing("trash", null, [mockDir({ color: "green" })])
		seedListing(PARENT_A, [])

		handleDriveEvent(driveEvt({ type: "folderRestore", dir: mockDir() }))

		expect(colorOf(getListing(PARENT_A), testUuid("dir"))).toBe("green")
		expect(getTrash()).toEqual([])
		expect(isInvalidated(PARENT_A)).toBe(false)
	})

	// Restored from disk, it may predate a recolour made while the app was closed.
	it.each([
		[
			"folderMove",
			() => {
				seedListing(PARENT_A, [narrowItem(mockDir({ color: "red" }))])
			},
			() => driveEvt({ type: "folderMove", dir: mockDir({ parent: PARENT_B }) })
		],
		[
			"folderRestore",
			() => {
				seedTrash([narrowItem(mockDir({ color: "red" }))])
			},
			() => driveEvt({ type: "folderRestore", dir: mockDir({ parent: PARENT_B }) })
		]
	])("%s takes no colour from a listing this session hasn't read, and marks its destination stale", (_label, seedSource, buildEvent) => {
		seedSource()
		seedListing(PARENT_B, [])

		handleDriveEvent(buildEvent())

		expect(colorOf(getListing(PARENT_B), testUuid("dir"))).toBe("default")
		expect(isInvalidated(PARENT_B)).toBe(true)
	})

	// Its rows missed whatever changed while the socket was gone.
	it("folderMove takes no colour from a listing a socket drop left stale", async () => {
		await readListing("drive", PARENT_A, [mockDir({ color: "red" })])
		markDriveEventsMissed()
		seedListing(PARENT_B, [])

		handleDriveEvent(driveEvt({ type: "folderMove", dir: mockDir({ parent: PARENT_B }) }))

		expect(colorOf(getListing(PARENT_B), testUuid("dir"))).toBe("default")
		expect(isInvalidated(PARENT_B)).toBe(true)
	})

	// A trash echo carries only the uuid, so its row comes from whichever listing holds it.
	it("a trash listing given a row only an unread listing held lends no colour to the restore", async () => {
		seedListing(PARENT_A, [narrowItem(mockDir({ color: "red" }))])
		await readListing("trash", null, [])
		await readListing("drive", PARENT_B, [])

		handleDriveEvent(driveEvt({ type: "folderTrash", parent: PARENT_A, uuid: testUuid("dir") }))

		expect(colorOf(getTrash(), testUuid("dir"))).toBe("red")
		expect(flatInvalidated("trash")).toBe(true)

		handleCreated({ type: "folderRestore", dir: mockDir({ parent: PARENT_B }) })

		expect(colorOf(getListing(PARENT_B), testUuid("dir"))).toBe("default")
		expect(isInvalidated(PARENT_B)).toBe(true)
	})

	it("a trash listing given a current row stays current and lends its colour to the restore", async () => {
		// Cached first, so a search that stopped at the first row would take its colour.
		seedListing(PARENT_A, [narrowItem(mockDir({ color: "red" }))])
		await readListing("favorites", null, [mockDir({ color: "blue", favorited: true })])
		await readListing("trash", null, [])
		await readListing("drive", PARENT_B, [])

		handleDriveEvent(driveEvt({ type: "folderTrash", parent: PARENT_A, uuid: testUuid("dir") }))

		expect(colorOf(getTrash(), testUuid("dir"))).toBe("blue")
		expect(flatInvalidated("trash")).toBe(false)

		handleCreated({ type: "folderRestore", dir: mockDir({ parent: PARENT_B }) })

		expect(colorOf(getListing(PARENT_B), testUuid("dir"))).toBe("blue")
		expect(isInvalidated(PARENT_B)).toBe(false)
	})

	it("a file row from an unread listing leaves the trash listing current", async () => {
		seedListing(PARENT_A, [narrowItem(mockFile())])
		await readListing("trash", null, [])

		handleDriveEvent(driveEvt({ type: "fileTrash", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: undefined }))

		expect(getTrash()?.map(i => i.data.uuid)).toEqual([testUuid("file")])
		expect(flatInvalidated("trash")).toBe(false)
	})

	it("a favorite restored with no colour to keep leaves Favorites lending none to a later move", async () => {
		await readListing("favorites", null, [])
		await readListing("drive", PARENT_A, [])
		await readListing("drive", PARENT_B, [])

		handleDriveEvent(driveEvt({ type: "folderRestore", dir: mockDir({ favorited: true }) }))

		expect(colorOf(getFavorites(), testUuid("dir"))).toBe("default")
		expect(flatInvalidated("favorites")).toBe(true)

		handleDriveEvent(driveEvt({ type: "folderMove", dir: mockDir({ parent: PARENT_B, favorited: true }) }))

		expect(isInvalidated(PARENT_B)).toBe(true)
	})

	// A read under way applies the move to what it returns: writing the payload's default there would
	// overwrite the colour the server just returned, in a read that still counts.
	it("a colourless move leaves a Favorites read's server colour in place, which it then lends", async () => {
		const pending = Promise.withResolvers<NormalDirsAndFiles>()

		socketAuthenticated()
		listDirectory.mockReturnValueOnce(pending.promise)

		const read = testQueryClient.query(driveListingQueryOptions("favorites", null))

		handleDriveEvent(driveEvt({ type: "folderMove", dir: mockDir({ parent: PARENT_B, favorited: true }) }))
		pending.resolve({ dirs: [mockDir({ parent: PARENT_B, favorited: true, color: "blue" })], files: [] })
		await read

		expect(colorOf(getFavorites(), testUuid("dir"))).toBe("blue")

		await readListing("drive", PARENT_A, [])
		handleCreated({ type: "folderMove", dir: mockDir({ parent: PARENT_A, favorited: true }) })

		expect(colorOf(getListing(PARENT_A), testUuid("dir"))).toBe("blue")
		expect(isInvalidated(PARENT_A)).toBe(false)
	})

	it("a colourless move leaves each flat row its own colour", () => {
		seedFavorites([narrowItem(mockDir({ color: "green", favorited: true }))])
		seedFlat("links", [narrowItem(mockDir({ color: "purple" }))])

		handleDriveEvent(driveEvt({ type: "folderMove", dir: mockDir({ parent: PARENT_B, favorited: true }) }))

		expect(colorOf(getFavorites(), testUuid("dir"))).toBe("green")
		expect(colorOf(getFlat("links"), testUuid("dir"))).toBe("purple")
		expect(getFavorites()?.map(i => i.data.parent)).toEqual([PARENT_B])
	})

	// Nothing to take the colour from: the destination reads again rather than keep a guess.
	it.each([
		["folderMove", () => driveEvt({ type: "folderMove", dir: mockDir({ parent: PARENT_B }) })],
		["folderRestore", () => driveEvt({ type: "folderRestore", dir: mockDir({ parent: PARENT_B }) })]
	])("%s of a directory no listing holds marks its destination stale", (_label, buildEvent) => {
		seedListing(PARENT_B, [])

		handleDriveEvent(buildEvent())

		expect(getListing(PARENT_B).map(i => i.data.uuid)).toEqual([testUuid("dir")])
		expect(isInvalidated(PARENT_B)).toBe(true)
	})
})

describe("drive socket handlers — attribute patches", () => {
	it("folderColorChanged swaps the color in place on the matching directory row", () => {
		seedListing(PARENT_A, [narrowItem(mockDir())])
		handleDriveEvent(driveEvt({ type: "folderColorChanged", uuid: testUuid("dir"), color: "blue" }))

		const row = getListing(PARENT_A)[0]

		expect(row?.type === "directory" ? row.data.color : undefined).toBe("blue")
	})

	it("fileMetadataChanged re-narrows the owned file row from the fresh meta", () => {
		seedListing(PARENT_A, [narrowItem(mockFile())])
		const metadata: FileMeta = {
			type: "decoded",
			data: { name: "renamed.pdf", mime: "application/pdf", modified: 1_700_000_000_000n, size: 1_024n, key: "k", version: 2 }
		}

		handleDriveEvent(driveEvt({ type: "fileMetadataChanged", uuid: testUuid("file"), metadata }))

		expect(getListing(PARENT_A)[0]?.data.decryptedMeta?.name).toBe("renamed.pdf")
	})

	it("folderMetadataChanged re-narrows the owned directory row from the fresh meta", () => {
		seedListing(PARENT_A, [narrowItem(mockDir())])
		handleDriveEvent(
			driveEvt({ type: "folderMetadataChanged", uuid: testUuid("dir"), meta: { type: "decoded", data: { name: "Renamed" } } })
		)

		expect(getListing(PARENT_A)[0]?.data.decryptedMeta?.name).toBe("Renamed")
	})

	it("itemFavorite replaces the row in place with the freshly-flagged file", () => {
		seedListing(PARENT_A, [narrowItem(mockFile())])
		handleDriveEvent(driveEvt({ type: "itemFavorite", item: { type: "file", ...mockFile({ favorited: true }) } }))

		expect(getListing(PARENT_A)[0]?.data.favorited).toBe(true)
	})
})

// The Shared by me root lists an item once per receiver, each row unsharing its own receiver.
describe("drive socket handlers — itemFavorite on Shared by me rows", () => {
	function sharedRoot(receiverId: number): Extract<DriveItem, { type: "sharedRootDirectory" }> {
		const raw: SharedRootDir = {
			inner: {
				uuid: testUuid("dir"),
				color: "default",
				timestamp: 1_700_000_000_000n,
				meta: { type: "decoded", data: { name: "Documents" } }
			},
			sharingRole: receiverRole(receiverId, `${String(receiverId)}@filen.io`),
			writeAccess: true
		}

		const item = narrowItem(raw)

		if (item.type !== "sharedRootDirectory") {
			throw new Error("expected a sharedRootDirectory arm")
		}

		return item
	}

	it("refreshes only the flag and colour, keeping each receiver's shared row", () => {
		const alice = sharedRoot(1)
		const bob = sharedRoot(2)
		seedFlat("sharedOut", [alice, bob])

		handleDriveEvent(driveEvt({ type: "itemFavorite", item: { type: "normalDir", ...mockDir({ favorited: true, color: "blue" }) } }))

		const rows = getFlat("sharedOut")
		expect(rows?.map(row => row.type)).toEqual(["sharedRootDirectory", "sharedRootDirectory"])
		expect(rows?.[0]).toMatchObject({ data: { sharingRole: alice.data.sharingRole, favorited: true, color: "blue" } })
		expect(rows?.[1]).toMatchObject({ data: { sharingRole: bob.data.sharingRole, favorited: true, color: "blue" } })
	})

	it("leaves a listing whose row already carries the flag unwritten", () => {
		const listing = [narrowItem(mockFile({ favorited: true }))]
		seedListing(PARENT_A, listing)

		handleDriveEvent(driveEvt({ type: "itemFavorite", item: { type: "file", ...mockFile({ favorited: true }) } }))

		expect(getListing(PARENT_A)).toBe(listing)
	})
})

// Renames and colours made elsewhere reach the user's own items on Shared by me too, which list them as
// shared arms; each row keeps its arm, receiver and retained share source.
describe("drive socket handlers — attribute patches on Shared by me rows", () => {
	const renamedFile: FileMeta = {
		type: "decoded",
		data: { name: "renamed.pdf", mime: "application/pdf", modified: 1_700_000_000_000n, size: 1_024n, key: "k", version: 2 }
	}

	function sharedRootDir(): Extract<DriveItem, { type: "sharedRootDirectory" }> {
		const item = narrowItem(mockSharedRootDir({ inner: mockDir(), sharingRole: receiverRole(1, "1@filen.io") }))

		if (item.type !== "sharedRootDirectory") {
			throw new Error("expected a sharedRootDirectory arm")
		}

		return item
	}

	function sharedDir(): Extract<DriveItem, { type: "sharedDirectory" }> {
		const item = narrowItem({ inner: mockDir(), sharedTag: true, sharingRole: receiverRole(2, "2@filen.io") })

		if (item.type !== "sharedDirectory") {
			throw new Error("expected a sharedDirectory arm")
		}

		return item
	}

	function sharedRootFile(): Extract<DriveItem, { type: "sharedRootFile" }> {
		const item = narrowItem(mockSharedFile({ uuid: testUuid("file"), sharingRole: receiverRole(3, "3@filen.io") }))

		if (item.type !== "sharedRootFile") {
			throw new Error("expected a sharedRootFile arm")
		}

		return item
	}

	it("folderColorChanged recolours shared directory rows in place", () => {
		const root = sharedRootDir()
		const nested = sharedDir()
		seedFlat("sharedOut", [root])
		seedFlat("sharedOut", [nested], PARENT_A)

		handleDriveEvent(driveEvt({ type: "folderColorChanged", uuid: testUuid("dir"), color: "blue" }))

		expect(getFlat("sharedOut")?.[0]).toMatchObject({
			type: "sharedRootDirectory",
			data: { color: "blue", sharingRole: root.data.sharingRole, shareSource: root.data.shareSource }
		})
		expect(getFlat("sharedOut", PARENT_A)?.[0]).toMatchObject({
			type: "sharedDirectory",
			data: { color: "blue", sharingRole: nested.data.sharingRole, shareSource: nested.data.shareSource }
		})
	})

	it("folderMetadataChanged renames shared directory rows in place", () => {
		const root = sharedRootDir()
		const nested = sharedDir()
		seedFlat("sharedOut", [root])
		seedFlat("sharedOut", [nested], PARENT_A)

		handleDriveEvent(
			driveEvt({ type: "folderMetadataChanged", uuid: testUuid("dir"), meta: { type: "decoded", data: { name: "Renamed" } } })
		)

		expect(getFlat("sharedOut")?.[0]).toMatchObject({
			type: "sharedRootDirectory",
			data: {
				decryptedMeta: { name: "Renamed" },
				undecryptable: false,
				sharingRole: root.data.sharingRole,
				shareSource: root.data.shareSource
			}
		})
		expect(getFlat("sharedOut", PARENT_A)?.[0]).toMatchObject({
			type: "sharedDirectory",
			data: {
				decryptedMeta: { name: "Renamed" },
				undecryptable: false,
				sharingRole: nested.data.sharingRole,
				shareSource: nested.data.shareSource
			}
		})
	})

	it("fileMetadataChanged renames a shared root file row in place", () => {
		const row = sharedRootFile()
		seedFlat("sharedOut", [row])

		handleDriveEvent(driveEvt({ type: "fileMetadataChanged", uuid: testUuid("file"), metadata: renamedFile }))

		expect(getFlat("sharedOut")?.[0]).toMatchObject({
			type: "sharedRootFile",
			data: {
				meta: renamedFile,
				decryptedMeta: { name: "renamed.pdf" },
				undecryptable: false,
				sharingRole: row.data.sharingRole,
				shareSource: row.data.shareSource
			}
		})
	})

	it("an undecryptable meta leaves a shared row's displayed name alone", () => {
		const file = sharedRootFile()
		const dir = sharedRootDir()
		const listing = [file, dir]
		seedFlat("sharedOut", listing)

		handleDriveEvent(driveEvt({ type: "fileMetadataChanged", uuid: testUuid("file"), metadata: { type: "encrypted", data: "x" } }))
		handleDriveEvent(driveEvt({ type: "folderMetadataChanged", uuid: testUuid("dir"), meta: { type: "encrypted", data: "x" } }))

		expect(getFlat("sharedOut")).toBe(listing)
	})
})

describe("drive socket handlers — favorites membership", () => {
	it("itemFavorite ADDS a newly-favorited file to a cached favorites listing", () => {
		seedFavorites([])
		handleDriveEvent(driveEvt({ type: "itemFavorite", item: { type: "file", ...mockFile({ favorited: true }) } }))

		expect(getFavorites()?.map(item => item.data.uuid)).toEqual([testUuid("file")])
	})

	it("itemFavorite ADDS a newly-favorited directory to a cached favorites listing", () => {
		seedFavorites([])
		handleDriveEvent(driveEvt({ type: "itemFavorite", item: { type: "normalDir", ...mockDir({ favorited: true }) } }))

		expect(getFavorites()?.map(item => item.data.uuid)).toEqual([testUuid("dir")])
	})

	it("itemFavorite REMOVES an unfavorited item from the favorites listing", () => {
		seedFavorites([narrowItem(mockFile({ favorited: true }))])
		handleDriveEvent(driveEvt({ type: "itemFavorite", item: { type: "file", ...mockFile({ favorited: false }) } }))

		expect(getFavorites()).toEqual([])
	})

	it("itemFavorite never conjures the favorites listing when it was never fetched", () => {
		handleDriveEvent(driveEvt({ type: "itemFavorite", item: { type: "file", ...mockFile({ favorited: true }) } }))

		expect(getFavorites()).toBeUndefined()
	})

	it("itemFavorite dedups by uuid — a re-delivered event leaves exactly one row", () => {
		seedFavorites([])
		handleDriveEvent(driveEvt({ type: "itemFavorite", item: { type: "file", ...mockFile({ favorited: true }) } }))
		handleDriveEvent(driveEvt({ type: "itemFavorite", item: { type: "file", ...mockFile({ favorited: true }) } }))

		expect(getFavorites()?.map(item => item.data.uuid)).toEqual([testUuid("file")])
	})

	it("itemFavorite patches membership without cancelling a favorites read under way", async () => {
		seedFavorites([])
		const read = readUnderWay(driveListingQueryKey({ variant: "favorites", uuid: null }))

		handleDriveEvent(driveEvt({ type: "itemFavorite", item: { type: "file", ...mockFile({ favorited: true }) } }))

		expect(read.fetchStatus()).toBe("fetching")
		expect(getFavorites()?.map(item => item.data.uuid)).toEqual([testUuid("file")])

		await read.settle()
	})

	it("itemFavorite still replaces the row in place in every other cached listing", () => {
		seedListing(PARENT_A, [narrowItem(mockFile())])
		seedFavorites([])
		handleDriveEvent(driveEvt({ type: "itemFavorite", item: { type: "file", ...mockFile({ favorited: true }) } }))

		expect(getListing(PARENT_A).map(item => item.data.uuid)).toEqual([testUuid("file")])
		expect(getListing(PARENT_A)[0]?.data.favorited).toBe(true)
	})
})

describe("drive socket handlers — recents insertion", () => {
	it("fileNew appends the file to a cached recents listing", () => {
		seedRecents([])
		handleCreated({ type: "fileNew", file: mockFile() })

		expect(getRecents()?.map(item => item.data.uuid)).toEqual([testUuid("file")])
	})

	it("fileNew never conjures a recents listing that was never fetched", () => {
		handleCreated({ type: "fileNew", file: mockFile() })

		expect(getRecents()).toBeUndefined()
	})

	it("fileNew dedups by uuid in recents on a re-delivered event", () => {
		seedRecents([])
		handleDriveEvent(driveEvt({ type: "fileNew", file: mockFile() }))
		handleCreated({ type: "fileNew", file: mockFile() })

		expect(getRecents()?.map(item => item.data.uuid)).toEqual([testUuid("file")])
	})

	// Recents runs staleTime 0 and refetches on mount/focus. A refetch snapshotted before the upload was
	// server-visible gets the insert applied to what it returns (driveListingRequestCount.test.ts).
	it("fileNew patches recents without cancelling a recents read under way", async () => {
		seedRecents([])
		const read = readUnderWay(driveListingQueryKey({ variant: "recents", uuid: null }))

		handleCreated({ type: "fileNew", file: mockFile() })

		expect(read.fetchStatus()).toBe("fetching")
		expect(getRecents()?.map(item => item.data.uuid)).toEqual([testUuid("file")])

		await read.settle()
	})
})

describe("drive socket handlers — trash-empty + unhandled", () => {
	it("trashEmpty clears a cached trash listing", () => {
		seedTrash([narrowItem(mockFile())])
		handleDriveEvent(driveEvt({ type: "trashEmpty" }))

		expect(getTrash()).toEqual([])
	})

	it("trashEmpty conjures no phantom slice when trash was never opened", () => {
		handleDriveEvent(driveEvt({ type: "trashEmpty" }))

		expect(getTrash()).toBeUndefined()
	})

	it("deleteAll is logged and skipped (no cache mutation)", () => {
		seedListing(PARENT_A, [narrowItem(mockFile())])
		handleDriveEvent(driveEvt({ type: "deleteAll" }))

		expect(getListing(PARENT_A).length).toBe(1)
		expect(logWarn).toHaveBeenCalled()
	})
})

describe("drive socket handlers — a drop with changes still queued", () => {
	it("lands them before the reads that follow, never over what those return", async () => {
		seedListing(PARENT_A, [])
		seedListing(PARENT_B, [narrowItem(mockFile({ parent: PARENT_B }))])

		handleDriveEvent(driveEvt({ type: "folderColorChanged", uuid: testUuid("dir"), color: "blue" }))
		handleDriveEvent(driveEvt({ type: "fileMove", file: mockFile() }))
		handleDriveReconnecting()

		expect(getListing(PARENT_A).map(i => i.data.uuid)).toEqual([testUuid("file")])

		// Trashed elsewhere during the gap.
		listDirectory.mockResolvedValueOnce({ dirs: [], files: [] })
		handleDriveAuthSuccess()
		await testQueryClient.query({ ...driveListingQueryOptions("drive", PARENT_A), staleTime: 0 })
		flushListingCreates()

		expect(getListing(PARENT_A)).toEqual([])
	})
})

describe("drive socket handlers — open-preview reconcile signals", () => {
	// Dispatches one drive event with a preview-reconcile subscriber attached and returns whatever signals
	// it emitted (empty when the event has no open-preview relevance).
	function captureReconcile(inner: Extract<SocketEvent, { type: "drive" }>["inner"]): PreviewReconcileEvent[] {
		const events: PreviewReconcileEvent[] = []
		const unsubscribe = subscribePreviewReconcile(event => events.push(event))

		try {
			handleDriveEvent(driveEvt(inner))
		} finally {
			unsubscribe()
		}

		return events
	}

	it("fileTrash emits a removed signal for the trashed uuid", () => {
		expect(captureReconcile({ type: "fileTrash", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: undefined })).toEqual([
			{ type: "removed", uuid: testUuid("file") }
		])
	})

	it("fileTrash carrying newUUID emits NO reconcile signal — same reasoning as fileArchived", () => {
		// A versioning-disabled save is fileArchived's twin. Emitting a removal would yank the just-saved
		// file out of an open preview the instant the socket echoed the user's own save.
		expect(captureReconcile({ type: "fileTrash", uuid: testUuid("file"), stableUUID: RETIRED_STABLE, newUUID: NEW_FILE })).toEqual([])
	})

	it("fileMove emits a moved signal carrying the file at its new location", () => {
		const events = captureReconcile({ type: "fileMove", file: mockFile({ parent: PARENT_B }) })

		expect(events.map(event => event.type)).toEqual(["moved"])
		expect(events[0]?.type === "moved" ? events[0].item.data.uuid : "").toBe(testUuid("file"))
	})

	it("fileNew emits a revised signal, so a preview of the same lineage can follow it", () => {
		const events = captureReconcile({ type: "fileNew", file: mockFile({ uuid: NEW_FILE }) })

		expect(events.map(event => event.type)).toEqual(["revised"])
		expect(events[0]?.type === "revised" ? events[0].revision.item.data.uuid : "").toBe(NEW_FILE)
		expect(events[0]?.type === "revised" ? events[0].revision.previousUuid : "").toBeUndefined()
	})

	it("fileDeletedPermanent emits a removed signal", () => {
		expect(
			captureReconcile({ type: "fileDeletedPermanent", uuid: testUuid("file"), stableUUID: STABLE_FILE, versioned: false })
		).toEqual([{ type: "removed", uuid: testUuid("file") }])
	})

	it("fileDeletedPermanent of a version emits nothing — one archived version died, not the file", () => {
		// The SDK: "Absent for archived-version-only deletes — never treat the file as gone then." The uuid
		// names the deleted VERSION; an open preview legitimately still holds a pre-rotation uuid, so a
		// removal here would close a preview of a file that still exists.
		expect(
			captureReconcile({ type: "fileDeletedPermanent", uuid: testUuid("file"), stableUUID: testUuid("stable"), versioned: true })
		).toEqual([])
	})

	it("fileArchived emits NO reconcile signal — the file lives on under its version-rotated successor", () => {
		// A save on an OPEN preview archives the old uuid (its successor arrives as fileNew). Emitting a
		// removal here would yank the just-saved file's slot out of the frozen pager the instant the
		// socket echoed the user's own save — the exact regression this pin guards: the editor keeps
		// serving fresh bytes through its saved-uuid aliases, so the open slot must survive the archive.
		expect(captureReconcile({ type: "fileArchived", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: NEW_FILE })).toEqual([])
	})

	it("fileArchived without a successor (move-with-replace retired the lineage) emits a removal", () => {
		expect(captureReconcile({ type: "fileArchived", uuid: testUuid("file"), stableUUID: STABLE_FILE, newUUID: undefined })).toEqual([
			{ type: "removed", uuid: testUuid("file") }
		])
	})

	// The successor's fileNew carries no uuid it replaced: a slot without a stable id is found by the one its other event names.
	it("a content save names the uuid it retired, with or without versioning, whichever of its two events lands first", () => {
		const cases = [
			["fileArchived", STABLE_FILE],
			["fileTrash", RETIRED_STABLE]
		] as const

		for (const [type, stableUUID] of cases) {
			const successor = testUuid(`${type}-next`)
			const later = testUuid(`${type}-later`)
			const revisions = (inner: Extract<SocketEvent, { type: "drive" }>["inner"]) =>
				captureReconcile(inner).map(event =>
					event.type === "revised"
						? [event.revision.item.data.uuid, event.revision.retiredUuid, event.revision.previousUuid, event.revision.repeat]
						: event.type
				)

			expect(revisions({ type, uuid: testUuid("file"), stableUUID, newUUID: successor })).toEqual([])
			expect(revisions({ type: "fileNew", file: mockFile({ uuid: successor }) })).toEqual([
				[successor, testUuid("file"), undefined, undefined]
			])

			expect(revisions({ type: "fileNew", file: mockFile({ uuid: later }) })).toEqual([[later, undefined, undefined, undefined]])
			expect(revisions({ type, uuid: successor, stableUUID, newUUID: later })).toEqual([[later, successor, undefined, true]])
			// Paired once.
			expect(revisions({ type, uuid: successor, stableUUID, newUUID: later })).toEqual([])
		}
	})

	it("fileRestore emits a restored signal (the item leaves the trash preview)", () => {
		expect(captureReconcile({ type: "fileRestore", file: mockFile() })).toEqual([{ type: "restored", uuid: testUuid("file") }])
	})

	it("folderRestore emits a restored signal (the directory leaves the trash listing)", () => {
		expect(captureReconcile({ type: "folderRestore", dir: mockDir() })).toEqual([{ type: "restored", uuid: testUuid("dir") }])
	})

	it("folderDeletedPermanent emits a removed signal", () => {
		expect(captureReconcile({ type: "folderDeletedPermanent", uuid: testUuid("dir") })).toEqual([
			{ type: "removed", uuid: testUuid("dir") }
		])
	})

	it("fileArchiveRestored emits a revised signal naming the superseded uuid", () => {
		const events = captureReconcile({ type: "fileArchiveRestored", currentUuid: testUuid("old-current"), file: mockFile() })

		expect(events.length).toBe(1)
		const event = events[0]

		expect(event?.type).toBe("revised")
		expect(event?.type === "revised" ? event.revision.previousUuid : "").toBe(testUuid("old-current"))
		expect(event?.type === "revised" ? event.revision.item.data.uuid : "").toBe(testUuid("file"))
	})

	it("fileMetadataChanged emits a fileMeta signal carrying the fresh meta (rename title)", () => {
		const metadata: FileMeta = {
			type: "decoded",
			data: { name: "renamed.pdf", mime: "application/pdf", modified: 1_700_000_000_000n, size: 1_024n, key: "k", version: 2 }
		}

		expect(captureReconcile({ type: "fileMetadataChanged", uuid: testUuid("file"), metadata })).toEqual([
			{ type: "fileMeta", uuid: testUuid("file"), meta: metadata }
		])
	})

	it("folderMetadataChanged emits a folderMeta signal", () => {
		expect(
			captureReconcile({ type: "folderMetadataChanged", uuid: testUuid("dir"), meta: { type: "decoded", data: { name: "Renamed" } } })
		).toEqual([{ type: "folderMeta", uuid: testUuid("dir"), meta: { type: "decoded", data: { name: "Renamed" } } }])
	})

	// The first connect can come long after a file was opened: a version saved elsewhere before it was never announced.
	it("every authSuccess emits a resync signal, the session's first one and one ending a drop", () => {
		const events: PreviewReconcileEvent[] = []
		const unsubscribe = subscribePreviewReconcile(event => events.push(event))

		try {
			handleDriveAuthSuccess()
			expect(events).toEqual([{ type: "resync" }])

			handleDriveReconnecting()
			handleDriveAuthSuccess()
			expect(events).toEqual([{ type: "resync" }, { type: "resync" }])
		} finally {
			unsubscribe()
		}
	})

	it("itemFavorite emits the new flag, for an open preview's star", () => {
		expect(captureReconcile({ type: "itemFavorite", item: { type: "file", ...mockFile({ favorited: true }) } })).toEqual([
			{ type: "favorited", uuid: testUuid("file"), favorited: true }
		])
	})
})
