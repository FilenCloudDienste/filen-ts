// What a version restore, a save, a restore from the trash, a rename, a move, an ended share and a bulk removal
// leave in the listings that hold the item and in the selection, here and through their socket events: the real
// mutations, socket handler, batcher and listing helpers over a real QueryClient. The SDK boundary is spied;
// nothing in here may list.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

type Raw = Record<string, unknown> & { uuid: string }

const h = vi.hoisted(() => ({
	sdk: {
		moveFile: vi.fn(),
		moveDir: vi.fn(),
		trashFile: vi.fn(),
		deleteFilePermanently: vi.fn(async () => {}),
		restoreFile: vi.fn(),
		restoreDir: vi.fn(),
		updateFileMetadata: vi.fn(),
		updateDirMetadata: vi.fn(),
		setDirColor: vi.fn(),
		restoreFileVersion: vi.fn(),
		removeSharedItem: vi.fn(async () => {})
	}
}))

vi.mock("expo-router", () => ({ useLocalSearchParams: vi.fn(), useNavigation: vi.fn() }))
vi.mock("@filen/sdk-rs", async () => {
	class Wrapped {
		inner: unknown[]

		constructor(value: unknown) {
			this.inner = [value]
		}
	}

	return {
		...(await import("@/tests/mocks/sdkRs")),
		ErrorKind: {},
		SharedRootItem: { Dir: Wrapped, File: Wrapped },
		AnyLinkedDir: { Dir: Wrapped },
		AnySharedDir: { Dir: Wrapped, Root: Wrapped },
		AnySharedDirWithContext: { new: (value: unknown) => value },
		CreatedTime: { Keep: { new: () => ({}) } }
	}
})
vi.mock("@/lib/auth", () => ({ default: { getSdkClients: async () => ({ authedSdkClient: h.sdk }) } }))
vi.mock("@/features/cameraUpload/cameraUpload", () => ({
	default: { getConfig: async () => ({ enabled: true, remoteDir: { inner: [{ uuid: "camroot" }] } }) }
}))
vi.mock("@/features/cameraUpload/remoteListing", () => ({ listCameraUploadRemote: vi.fn(), remoteWalkDropsEntries: vi.fn() }))
vi.mock("@/features/offline/offline", () => ({ default: {} }))
vi.mock("@/features/drive/utils", () => ({ linkPasswordState: vi.fn() }))
vi.mock("@/features/drive/queries/useDirectorySize.query", () => ({ markDirectorySizesStale: vi.fn() }))
vi.mock("@/lib/dotFilenDirectory", () => ({ clearDotFilenDirectoryMemo: vi.fn() }))
vi.mock("@/lib/sdkErrors", () => ({ unwrapSdkError: vi.fn() }))
vi.mock("@/hooks/useDrivePath", () => ({
	DRIVE_PATH_TYPES: ["drive", "sharedIn", "recents", "favorites", "trash", "sharedOut", "offline", "links", "photos", "linked"]
}))

// Raw files and directories here are already the rows' data; one that carries raw metadata is decrypted from it.
vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapParentUuid: (parent: unknown) => (typeof parent === "string" ? parent : null),
	normalParentUuidOf: (item: { data: { parent?: unknown } }) => (typeof item.data.parent === "string" ? item.data.parent : null),
	unwrapFileMeta: (file: unknown) => file,
	unwrapDirMeta: (dir: unknown) => dir,
	unwrappedFileIntoDriveItem: (data: { meta?: unknown }) => ({
		type: "file",
		data: data.meta ? { ...data, decryptedMeta: data.meta, undecryptable: false } : data
	}),
	unwrappedDirIntoDriveItem: (data: { meta?: unknown }) => ({
		type: "directory",
		data: data.meta ? { ...data, decryptedMeta: data.meta, undecryptable: false } : data
	})
}))

vi.mock("@/queries/client", async () => {
	const mock = await (await import("@/tests/mocks/queryClient")).createQueryClientMock()

	return {
		...mock,
		queryUpdater: { ...mock.queryUpdater, set: vi.fn(mock.queryUpdater.set) },
		preserveArrayIdentity: <T>(prev: T[], next: T[]): T[] =>
			prev.length === next.length && prev.every((item, i) => item === next[i]) ? prev : next
	}
})

import { queryClient, queryUpdater } from "@/queries/client"
import {
	driveItemsQueryKey,
	driveItemsQueryUpdateForRecents,
	driveItemsQueryUpsertManyForNormalParent,
	driveItemsQueryUpsertManyIntoPhotos
} from "@/features/drive/queries/useDriveItems.query"
import socketCreateBatcher, { SOCKET_CREATE_FLUSH_MS } from "@/features/drive/socketCreateBatcher"
import { handleDriveEvent, handleDriveMalformedEvent, type DriveSocketEvent } from "@/features/drive/socketHandlers"
import { deletePermanently, restore, restoreFileVersion, trash } from "@/features/drive/driveTrash"
import { move } from "@/features/drive/driveDirectory"
import { rename, setDirColor } from "@/features/drive/driveMetadata"
import { removeShare } from "@/features/drive/driveShare"
import useDriveStore from "@/features/drive/store/useDrive.store"
import cache from "@/lib/cache"
import type { DriveItem } from "@/types"
import type { FileVersion } from "@filen/sdk-rs"

type PathType = "drive" | "favorites" | "recents" | "links" | "trash" | "sharedOut" | "sharedIn" | "photos"

function key(type: PathType, uuid: string | null): unknown[] {
	return driveItemsQueryKey({ path: { type, uuid } } as Parameters<typeof driveItemsQueryKey>[0])
}

function file(uuid: string, overrides: Record<string, unknown> = {}): DriveItem {
	return {
		type: "file",
		data: { uuid, parent: "a", region: "r", favorited: true, decryptedMeta: { name: "name.txt" }, ...overrides }
	} as unknown as DriveItem
}

function dir(uuid: string, overrides: Record<string, unknown> = {}): DriveItem {
	return {
		type: "directory",
		data: { uuid, parent: "a", favorited: true, color: "blue", decryptedMeta: { name: uuid }, ...overrides }
	} as unknown as DriveItem
}

function shared(type: "sharedRootFile" | "sharedRootDirectory", uuid: string, role: "Sharer" | "Receiver", id: bigint): DriveItem {
	return {
		type,
		data: { uuid, decryptedMeta: { name: uuid }, sharingRole: { tag: role, inner: [{ id, email: `${id}@filen.io` }] } }
	} as unknown as DriveItem
}

function sharedChild(uuid: string): DriveItem {
	return {
		type: "sharedFile",
		data: { uuid, parent: "a", decryptedMeta: { name: uuid }, sharingRole: { tag: "Receiver", inner: [{ id: 1n, email: "1@filen.io" }] } }
	} as unknown as DriveItem
}

function raw(item: DriveItem): Raw {
	return { ...item.data } as unknown as Raw
}

// Holds rows as read listings do: cached.
function seed(type: PathType, uuid: string | null, items: DriveItem[]): void {
	for (const item of items) {
		cache.cacheDriveItem(item)
	}

	queryClient.setQueryData(key(type, uuid), items)
}

function rows(type: PathType, uuid: string | null): DriveItem[] {
	return queryClient.getQueryData<DriveItem[]>(key(type, uuid)) ?? []
}

function uuids(type: PathType, uuid: string | null): string[] {
	return rows(type, uuid).map(row => row.data.uuid)
}

function parents(type: PathType, uuid: string | null): unknown[] {
	return rows(type, uuid).map(row => (row.data as unknown as { parent: unknown }).parent)
}

function writes(type: PathType, uuid: string | null): number {
	const hash = JSON.stringify(key(type, uuid))

	return vi.mocked(queryUpdater.set).mock.calls.filter(call => JSON.stringify(call[0]) === hash).length
}

async function receive(tag: string, inner: unknown): Promise<void> {
	await handleDriveEvent({ event: { tag: "Drive", inner: [{ inner: { tag, inner: [inner] } }] } as unknown as DriveSocketEvent })
	await settle()
}

// The Photos patches wait for the camera-upload config.
async function settle(): Promise<void> {
	await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
	vi.useFakeTimers()
	queryClient.clear()
	cache.clear()
	cache.rootUuid = "root"
	cache.cacheDriveItem(dir("a", { parent: "root" }))
	cache.cacheDriveItem(dir("b", { parent: "root" }))
	cache.cacheDriveItem(dir("camroot", { parent: "root" }))
	useDriveStore.getState().clearSelectedItems()
	vi.clearAllMocks()
})

afterEach(() => {
	socketCreateBatcher.flushNow()
	vi.useRealTimers()
})

describe("a version restore", () => {
	// The restored version was archived under an older name, before the file became a favourite.
	const head = file("head", { decryptedMeta: { name: "renamed.txt" } })
	const restored = file("old", { decryptedMeta: { name: "before.txt" } })
	const echo = { currentUuid: "head", file: raw(file("old", { decryptedMeta: { name: "before.txt" }, favorited: false })) }

	const local = async () => {
		h.sdk.restoreFileVersion.mockResolvedValue(raw(restored))
		await restoreFileVersion({ item: head, version: { uuid: "old" } as unknown as FileVersion })
		await settle()
	}
	const remote = () => receive("FileArchiveRestored", echo)

	beforeEach(() => {
		seed("drive", "a", [head, file("other", { decryptedMeta: { name: "other.txt" } })])
		seed("favorites", null, [head])
		seed("recents", null, [head])
		seed("links", null, [head])
		seed("photos", "camroot", [head])
		seed("sharedOut", null, [shared("sharedRootFile", "head", "Receiver", 1n)])
		seed("sharedOut", "a", [sharedChild("head"), sharedChild("other")])
	})

	it.each([
		["done here", [local]],
		["done elsewhere", [remote]],
		["done here, its event after the reply", [local, remote]],
		["done here, its event before the reply", [remote, local]]
	])("%s takes the superseded row's place everywhere, once", async (_name, steps) => {
		for (const step of steps) {
			await step()
		}

		expect(uuids("drive", "a").sort()).toEqual(["old", "other"])
		expect(uuids("favorites", null)).toEqual(["old"])
		expect(uuids("recents", null)).toEqual(["old"])
		expect(uuids("photos", "camroot")).toEqual(["old"])
		// The server ends the shares and the link of the superseded uuid.
		expect(uuids("links", null)).toEqual([])
		expect(uuids("sharedOut", null)).toEqual([])
		expect(uuids("sharedOut", "a")).toEqual(["other"])

		for (const [type, uuid] of [
			["drive", "a"],
			["favorites", null],
			["photos", "camroot"]
		] as const) {
			expect(rows(type, uuid).find(row => row.data.uuid === "old")).toMatchObject({ data: { favorited: true } })
		}
	})

	it("of a photo leaves one tile, under the camera-upload directory too", async () => {
		const photo = file("photo", { parent: "camroot" })

		seed("photos", "camroot", [photo])
		await receive("FileArchiveRestored", { currentUuid: "photo", file: raw(file("photo-old", { parent: "camroot" })) })

		expect(uuids("photos", "camroot")).toEqual(["photo-old"])
	})
})

describe("a save of a favourite", () => {
	const v1 = file("v1", { stableUuid: "s1" })
	const other = file("other", { stableUuid: "s2", decryptedMeta: { name: "other.txt" } })
	const saved = (overrides: Record<string, unknown> = {}) => receive("FileNew", { file: raw(file("v2", { stableUuid: "s1", ...overrides })) })

	beforeEach(() => {
		seed("drive", "a", [v1, other])
		seed("favorites", null, [v1, other])
	})

	it("keeps it in Favorites under its new uuid", async () => {
		await receive("FileArchived", { uuid: "v1", newUuid: "v2" })
		await saved()
		socketCreateBatcher.flushNow()

		expect(uuids("favorites", null)).toEqual(["other", "v2"])
		expect(uuids("drive", "a")).toEqual(["other", "v2"])
	})

	// The upload adds the new version to these listings when it is answered.
	it.each([
		["before", ["reply", "FileArchived", "FileNew"]],
		["between", ["FileArchived", "reply", "FileNew"]],
		["after", ["FileArchived", "FileNew", "reply"]]
	])("leaves only the new version in every listing, its reply %s its events", async (_name, steps) => {
		const old = file("v1", { stableUuid: "s1", parent: "camroot" })
		const next = file("v2", { stableUuid: "s1", parent: "camroot" })

		for (const [type, uuid] of [
			["drive", "camroot"],
			["favorites", null],
			["recents", null],
			["links", null],
			["photos", "camroot"]
		] as const) {
			seed(type, uuid, [old])
		}

		queryClient.setQueryData(key("sharedOut", null), [shared("sharedRootFile", "v1", "Receiver", 1n)])

		for (const step of steps) {
			if (step === "FileArchived") {
				await receive("FileArchived", { uuid: "v1", newUuid: "v2" })
			} else if (step === "FileNew") {
				await receive("FileNew", { file: raw(next) })
			} else {
				cache.cacheDriveItem(next)
				driveItemsQueryUpsertManyForNormalParent({ parentUuid: "camroot", items: [next] })
				driveItemsQueryUpsertManyIntoPhotos([{ parentUuid: "camroot", item: next }])
				driveItemsQueryUpdateForRecents({ updater: prev => [...prev.filter(row => row.data.uuid !== "v2"), next] })
			}
		}

		socketCreateBatcher.flushNow()
		await settle()

		expect(uuids("drive", "camroot")).toEqual(["v2"])
		expect(uuids("favorites", null)).toEqual(["v2"])
		expect(uuids("recents", null)).toEqual(["v2"])
		expect(uuids("photos", "camroot")).toEqual(["v2"])
		// The server ends the shares and the link of the superseded uuid.
		expect(uuids("links", null)).toEqual([])
		expect(uuids("sharedOut", null)).toEqual([])
	})

	it("without versioning, which starts it unfavourited, leaves it out", async () => {
		await receive("FileTrash", { uuid: "v1", newUuid: "v2" })
		await saved({ favorited: false })
		socketCreateBatcher.flushNow()

		expect(uuids("favorites", null)).toEqual(["other"])
	})

	it("keeps a favourite made between the save and its queued event", async () => {
		await saved({ favorited: false })
		seed("favorites", null, [other, file("v2", { stableUuid: "s1" })])
		vi.mocked(queryUpdater.set).mockClear()
		socketCreateBatcher.flushNow()

		expect(uuids("favorites", null)).toEqual(["other", "v2"])
		expect(writes("favorites", null)).toBe(0)
	})

	it("writes Favorites once for a window's files, and not for files that are no favourites", async () => {
		const create = (uuid: string, favorited: boolean) =>
			receive("FileNew", { file: raw(file(uuid, { stableUuid: `s-${uuid}`, favorited, decryptedMeta: { name: uuid } })) })

		await create("n1", false)
		socketCreateBatcher.flushNow()
		expect(writes("favorites", null)).toBe(0)

		await create("n2", true)
		await create("n3", false)
		await create("n4", true)
		socketCreateBatcher.flushNow()

		expect(writes("favorites", null)).toBe(1)
		expect(uuids("favorites", null)).toEqual(["v1", "other", "n2", "n4"])
	})

	it("leaves a Favorites listing nobody read unread", async () => {
		queryClient.removeQueries({ queryKey: key("favorites", null), exact: true })
		await saved()
		socketCreateBatcher.flushNow()

		expect(queryClient.getQueryData(key("favorites", null))).toBeUndefined()
	})
})

describe("a restore from the trash", () => {
	const trashedFile = file("f", { parent: null })
	const trashedDir = dir("d", { parent: null, color: "red" })

	const restoreHere = async (item: DriveItem) => {
		h.sdk.restoreFile.mockResolvedValue(raw({ ...item, data: { ...item.data, parent: "a" } } as unknown as DriveItem))
		h.sdk.restoreDir.mockResolvedValue(raw({ ...item, data: { ...item.data, parent: "a" } } as unknown as DriveItem))
		await restore({ item })
	}
	// The SDK fills in the default colour: the event carries none.
	const restoreElsewhere = (item: DriveItem) =>
		item.type === "file"
			? receive("FileRestore", { file: { ...raw(item), parent: "a" } })
			: receive("FolderRestore", { dir: { ...raw(item), parent: "a", color: "default" } })

	beforeEach(() => {
		seed("drive", "a", [])
		seed("favorites", null, [])
		seed("trash", null, [trashedFile, trashedDir])
	})

	it.each([
		["a file, here", trashedFile, [restoreHere]],
		["a file, elsewhere", trashedFile, [restoreElsewhere]],
		["a file, here and through its event", trashedFile, [restoreHere, restoreElsewhere]],
		["a directory, here", trashedDir, [restoreHere]],
		["a directory, elsewhere", trashedDir, [restoreElsewhere]],
		["a directory, here and through its event", trashedDir, [restoreHere, restoreElsewhere]]
	])("puts a favourite back into Favorites: %s", async (_name, item, steps) => {
		for (const step of steps) {
			await step(item)
		}

		expect(uuids("favorites", null)).toEqual([item.data.uuid])
		expect(uuids("drive", "a")).toEqual([item.data.uuid])
		expect(uuids("trash", null)).not.toContain(item.data.uuid)
	})

	it.each([restoreHere, restoreElsewhere])("adds nothing else to Favorites", async run => {
		await run(file("plain", { parent: null, favorited: false }))
		await run(dir("plaindir", { parent: null, favorited: false }))

		expect(uuids("favorites", null)).toEqual([])
		expect(writes("favorites", null)).toBe(0)
	})

	it("of a directory elsewhere keeps its colour", async () => {
		await restoreElsewhere(trashedDir)

		expect(rows("drive", "a")).toMatchObject([{ data: { parent: "a", color: "red" } }])
		expect(rows("favorites", null)).toMatchObject([{ data: { color: "red" } }])
		expect(cache.getNormalDir("d")).toMatchObject({ parent: "a", color: "red" })
	})
})

describe("a rename", () => {
	const meta = { name: "after" }
	const role = (id: bigint) => ({ tag: "Receiver", inner: [{ id, email: `${id}@filen.io` }] })
	const before = { decryptedMeta: { name: "before" }, undecryptable: false }

	function sharedRow(type: "sharedRootFile" | "sharedFile" | "sharedRootDirectory" | "sharedDirectory", id: bigint): DriveItem {
		const isFile = type === "sharedRootFile" || type === "sharedFile"

		return {
			type,
			data: {
				uuid: "x",
				...before,
				...(isFile ? { meta: { name: "before" } } : { inner: { uuid: "x", color: "blue", meta: { name: "before" } } }),
				sharingRole: role(id)
			}
		} as unknown as DriveItem
	}

	const own = {
		file: file("x", { ...before, meta: { name: "before" } }),
		directory: dir("x", { ...before, meta: { name: "before" } })
	}

	const here = async (item: DriveItem) => {
		h.sdk.updateFileMetadata.mockResolvedValue({ ...raw(item), meta })
		h.sdk.updateDirMetadata.mockResolvedValue({ ...raw(item), meta })
		await rename({ item, newName: "after" })
	}
	const elsewhere = (item: DriveItem) =>
		item.type === "file"
			? receive("FileMetadataChanged", { uuid: "x", metadata: meta })
			: receive("FolderMetadataChanged", { uuid: "x", meta })

	it.each([
		["here", "file", here],
		["here", "directory", here],
		["elsewhere", "file", elsewhere],
		["elsewhere", "directory", elsewhere]
	] as const)("%s gives a %s's shared-out rows the new name and nothing else", async (_where, type, run) => {
		const item = own[type]
		const root = type === "file" ? "sharedRootFile" : "sharedRootDirectory"
		const child = type === "file" ? "sharedFile" : "sharedDirectory"

		seed("sharedOut", null, [sharedRow(root, 1n), sharedRow(root, 2n)])
		seed("sharedOut", "a", [sharedRow(child, 1n)])
		seed("drive", "a", [item])
		seed("recents", null, [item])

		await run(item)

		const named = (row: DriveItem) => ({
			...row,
			data: {
				...row.data,
				decryptedMeta: meta,
				undecryptable: false,
				...("inner" in row.data ? { inner: { ...row.data.inner, meta } } : { meta })
			}
		})

		expect(rows("sharedOut", null)).toEqual([named(sharedRow(root, 1n)), named(sharedRow(root, 2n))])
		expect(rows("sharedOut", "a")).toEqual([named(sharedRow(child, 1n))])
		expect(rows("drive", "a")).toMatchObject([{ type, data: { uuid: "x", decryptedMeta: meta } }])
		expect(rows("recents", null)).toMatchObject([{ type, data: { uuid: "x", decryptedMeta: meta } }])
		// Own screens of the item take it from here.
		expect(cache.uuidToAnyDriveItem.get("x")).toMatchObject({ type, data: { decryptedMeta: meta } })
	})

	it("and a new colour leave a shared-out directory's row what it is", async () => {
		seed("sharedOut", null, [sharedRow("sharedRootDirectory", 1n)])
		seed("drive", "a", [own.directory])
		h.sdk.setDirColor.mockResolvedValue({ ...raw(own.directory), color: "red" })
		await setDirColor({ item: own.directory, color: "red" as unknown as Parameters<typeof setDirColor>[0]["color"] })

		expect(rows("sharedOut", null)).toEqual([sharedRow("sharedRootDirectory", 1n)])
		expect(rows("drive", "a")).toMatchObject([{ data: { color: "red" } }])
	})
})

describe("the selection", () => {
	const select = (...items: DriveItem[]) => useDriveStore.getState().setSelectedItems(items)
	const selected = () => useDriveStore.getState().selectedItems.map(item => item.data.uuid)
	const other = file("other", { decryptedMeta: { name: "other.txt" } })

	it.each([
		["file", file("m"), () => receive("FileMove", { file: raw(file("m", { parent: "b" })) })],
		["directory", dir("m"), () => receive("FolderMove", { dir: raw(dir("m", { parent: "b" })) })]
	])("loses a %s moved elsewhere", async (_name, item, moveIt) => {
		seed("drive", "a", [item, other])
		select(item, other)
		await moveIt()

		expect(uuids("drive", "a")).toEqual(["other"])
		expect(selected()).toEqual(["other"])
	})

	it.each([
		["file", file("m"), () => receive("FileMove", { file: raw(file("m", { parent: "b" })) })],
		["directory", dir("m"), () => receive("FolderMove", { dir: raw(dir("m", { parent: "b" })) })]
	])("keeps a %s whose move takes it from no listing: its old parent is unknown", async (_name, item, moveIt) => {
		seed("drive", "a", [item])
		cache.forgetItem("m")
		select(item)
		await moveIt()

		expect(uuids("drive", "a")).toEqual(["m"])
		expect(selected()).toEqual(["m"])
	})

	it("keeps an item whose event repeats the parent it is under already", async () => {
		const item = file("m", { parent: "b" })

		seed("drive", "b", [item])
		select(item)
		await receive("FileMove", { file: raw(item) })

		expect(uuids("drive", "b")).toEqual(["m"])
		expect(selected()).toEqual(["m"])
	})

	// A permanent delete of the selected would take the restored item with it.
	it.each([
		["file", file("r", { parent: null }), () => receive("FileRestore", { file: raw(file("r")) })],
		["directory", dir("r", { parent: null }), () => receive("FolderRestore", { dir: raw(dir("r")) })]
	])("in the trash loses a %s restored elsewhere", async (_name, item, restoreIt) => {
		seed("trash", null, [item, other])
		select(item, other)
		await restoreIt()

		expect(uuids("trash", null)).toEqual(["other"])
		expect(selected()).toEqual(["other"])
	})

	it("loses what an emptied trash held, and only that", async () => {
		const gone = [file("t1", { parent: null }), dir("t2", { parent: null })]

		seed("trash", null, gone)
		select(...gone, other)
		await receive("TrashEmpty", undefined)

		expect(uuids("trash", null)).toEqual([])
		expect(selected()).toEqual(["other"])
	})

	it("is cleared by a delete-all", async () => {
		select(other)
		await receive("DeleteAll", undefined)

		expect(selected()).toEqual([])
	})
})

describe("a move", () => {
	const newParent = { tag: "Dir", inner: [{ uuid: "b" }] } as unknown as Parameters<typeof move>[0]["newParent"]

	it("leaves a file in Favorites, Recents, Links and Photos under its new parent, so it can be moved back", async () => {
		cache.cacheDriveItem(dir("b", { parent: "camroot" }))

		const item = file("f")

		for (const type of ["favorites", "recents", "links"] as const) {
			seed(type, null, [item])
		}

		seed("photos", "camroot", [item])
		h.sdk.moveFile.mockResolvedValue(raw(file("f", { parent: "b" })))

		await move({ item, newParent })
		await settle()

		for (const type of ["favorites", "recents", "links"] as const) {
			expect(parents(type, null)).toEqual(["b"])
		}

		expect(parents("photos", "camroot")).toEqual(["b"])

		const [row] = rows("favorites", null)

		if (!row) {
			throw new Error("the row left Favorites")
		}

		h.sdk.moveFile.mockResolvedValue(raw(file("f")))
		await move({ item: row, newParent: { tag: "Dir", inner: [{ uuid: "a" }] } as unknown as typeof newParent })

		expect(h.sdk.moveFile).toHaveBeenCalledTimes(2)
	})

	it.each([
		["file", file("m", { parent: "camroot" }), () => receive("FileMove", { file: raw(file("m", { parent: "b" })) })],
		["directory", dir("m", { parent: "camroot" }), () => receive("FolderMove", { dir: raw(dir("m", { parent: "b", color: "default" })) })]
	])("of a %s writes the roots and Photos once, not again for its own event", async (_name, item, echo) => {
		seed("favorites", null, [item])
		seed("photos", "camroot", [item])
		h.sdk.moveFile.mockResolvedValue(raw(file("m", { parent: "b" })))
		h.sdk.moveDir.mockResolvedValue(raw(dir("m", { parent: "b" })))
		await move({ item, newParent })
		await settle()

		const written = [writes("favorites", null), writes("photos", "camroot")]
		const held = rows("favorites", null)

		expect(written[0]).toBe(1)
		expect(parents("favorites", null)).toEqual(["b"])

		await echo()

		expect([writes("favorites", null), writes("photos", "camroot")]).toEqual(written)
		expect(rows("favorites", null)).toBe(held)
	})

	it("elsewhere does the same, and adds the file to no root that lacks it", async () => {
		seed("favorites", null, [file("f")])
		seed("recents", null, [])

		await receive("FileMove", { file: raw(file("f", { parent: "b" })) })

		expect(parents("favorites", null)).toEqual(["b"])
		expect(rows("recents", null)).toEqual([])
	})

	it.each([
		["b", []],
		["album", ["album"]],
		// Not known to lie outside: it stays until the grid's next read.
		["unlisted", ["unlisted"]]
	])("of a photo to %s leaves the grid only when that is outside the camera-upload directory", async (parent, expected) => {
		cache.cacheDriveItem(dir("album", { parent: "camroot" }))
		seed("photos", "camroot", [file("photo", { parent: "camroot" }), file("other", { parent: "camroot" })])
		await receive("FileMove", { file: raw(file("photo", { parent })) })

		expect(parents("photos", "camroot")).toEqual([...expected, "camroot"])
	})

	it("of a photo out of the camera-upload directory and back shows it in the grid again", async () => {
		seed("photos", "camroot", [file("photo", { parent: "camroot" })])
		await receive("FileMove", { file: raw(file("photo", { parent: "b" })) })
		await receive("FileMove", { file: raw(file("photo", { parent: "camroot" })) })

		expect(parents("photos", "camroot")).toEqual(["camroot"])
	})

	it.each(["b", "unlisted"])("of a file from outside the camera-upload directory to %s does not go through the grid", async parent => {
		const readUuid = vi.fn(() => "photo")
		const photo = file("photo", { parent: "camroot" })

		Object.defineProperty(photo.data, "uuid", { get: readUuid })
		seed("photos", "camroot", [photo])
		cache.cacheDriveItem(file("elsewhere"))
		h.sdk.moveFile.mockResolvedValue(raw(file("here", { parent })))
		readUuid.mockClear()

		await move({ item: file("here"), newParent })
		await receive("FileMove", { file: raw(file("elsewhere", { parent })) })

		expect(readUuid).not.toHaveBeenCalled()
	})

	it("leaves the shared-out row alone", async () => {
		const row = shared("sharedRootFile", "f", "Receiver", 1n)

		seed("sharedOut", null, [row])
		await receive("FileMove", { file: raw(file("f", { parent: "b" })) })

		expect(rows("sharedOut", null)).toEqual([row])
	})

	// The SDK fills in the default colour: the event carries none.
	it.each([true, false])("of a directory elsewhere keeps its colour (cached: %s)", async cached => {
		seed("favorites", null, [dir("d")])
		seed("drive", "b", [])

		if (!cached) {
			cache.forgetItem("d")
		}

		await receive("FolderMove", { dir: raw(dir("d", { parent: "b", color: "default" })) })

		expect(rows("favorites", null)).toMatchObject([{ data: { parent: "b", color: "blue" } }])

		if (cached) {
			expect(rows("drive", "b")).toMatchObject([{ data: { color: "blue" } }])
		}

		expect(cache.getNormalDir("d")).toMatchObject({ parent: "b", color: "blue" })
	})
})

describe("stopping a share", () => {
	it.each(["sharedRootFile", "sharedRootDirectory"] as const)("with one receiver keeps the others' rows (%s)", async type => {
		const alice = shared(type, "x", "Receiver", 1n)
		const bob = shared(type, "x", "Receiver", 2n)

		seed("sharedOut", null, [bob, alice, shared(type, "y", "Receiver", 1n)])
		await removeShare({ item: alice })

		expect(uuids("sharedOut", null)).toEqual(["x", "y"])
		expect(rows("sharedOut", null)[0]).toBe(bob)
		expect(cache.uuidToAnyDriveItem.get("x")).toBe(bob)

		if (type === "sharedRootDirectory") {
			expect(cache.directoryUuidToAnySharedDirWithContext.get("x")?.shareInfo).toBe((bob.data as { sharingRole: unknown }).sharingRole)
		}

		await removeShare({ item: bob })

		expect(uuids("sharedOut", null)).toEqual(["y"])
	})

	it("keeps the user's own file known, so a later remote trash still takes it out of its directory", async () => {
		seed("drive", "a", [file("f")])
		seed("trash", null, [])
		seed("sharedOut", null, [shared("sharedRootFile", "f", "Receiver", 1n)])
		await removeShare({ item: shared("sharedRootFile", "f", "Receiver", 1n) })

		expect(cache.uuidToAnyDriveItem.get("f")?.type).toBe("file")

		await receive("FileTrash", { uuid: "f" })

		expect(uuids("drive", "a")).toEqual([])
		expect(uuids("trash", null)).toEqual(["f"])
	})

	it("keeps the user's own directory known, without its share context", async () => {
		seed("drive", "a", [dir("d")])
		seed("sharedOut", null, [shared("sharedRootDirectory", "d", "Receiver", 1n)])
		await removeShare({ item: shared("sharedRootDirectory", "d", "Receiver", 1n) })

		expect(cache.getNormalDir("d")?.uuid).toBe("d")
		expect(cache.uuidToAnyDriveItem.get("d")?.type).toBe("directory")
		expect(cache.directoryUuidToAnySharedDirWithContext.has("d")).toBe(false)
	})

	it("forgets an item someone else shared, once left", async () => {
		const item = shared("sharedRootDirectory", "theirs", "Sharer", 3n)

		seed("sharedIn", null, [item])
		await removeShare({ item })

		expect(uuids("sharedIn", null)).toEqual([])
		expect(cache.uuidToAnyDriveItem.has("theirs")).toBe(false)
		expect(cache.directoryUuidToAnySharedDirWithContext.has("theirs")).toBe(false)
	})
})

describe("a run of removals", () => {
	const items = Array.from({ length: 100 }, (_, i) => file(`f${i}`, { decryptedMeta: { name: `${i}.txt` } }))
	const kept = file("kept", { decryptedMeta: { name: "kept.txt" } })
	const all = items.map(item => item.data.uuid)

	beforeEach(() => {
		seed("drive", "a", [...items, kept])
		seed("trash", null, [])
		seed("photos", "camroot", [...items, kept])
		h.sdk.trashFile.mockImplementation(async (data: Raw) => ({ ...data }))
	})

	it("trashed elsewhere writes each listing twice: the first at once, the rest when the window closes", async () => {
		for (const item of items) {
			void handleDriveEvent({
				event: { tag: "Drive", inner: [{ inner: { tag: "FileTrash", inner: [{ uuid: item.data.uuid }] } }] } as unknown as DriveSocketEvent
			})
		}

		await settle()
		expect(uuids("drive", "a")).toHaveLength(100)

		await vi.advanceTimersByTimeAsync(SOCKET_CREATE_FLUSH_MS)

		expect(uuids("drive", "a")).toEqual(["kept"])
		expect(uuids("photos", "camroot")).toEqual(["kept"])
		expect(uuids("trash", null)).toEqual(all)

		for (const [type, uuid] of [
			["drive", "a"],
			["photos", "camroot"],
			["trash", null]
		] as const) {
			expect(writes(type, uuid)).toBe(2)
		}
	})

	it("trashed here, their events first, ends the same", async () => {
		for (const item of items) {
			await receive("FileTrash", { uuid: item.data.uuid })
		}

		await Promise.all(items.map(item => trash({ item })))
		socketCreateBatcher.flushNow()
		await settle()

		expect(uuids("drive", "a")).toEqual(["kept"])
		expect(uuids("trash", null)).toEqual(all)
		expect(writes("drive", "a")).toBe(2)
	})

	it("deleted for good leaves the trash and the caches, whatever else is written meanwhile", async () => {
		seed("trash", null, [...items, kept])
		await Promise.all(items.map(item => deletePermanently({ item: { ...item, data: { ...item.data, parent: null } } as unknown as DriveItem })))

		// A write in between caches the rows still listed again.
		queryClient.setQueryData(key("trash", null), (prev: DriveItem[] | undefined) => [...(prev ?? [])])
		socketCreateBatcher.flushNow()

		expect(uuids("trash", null)).toEqual(["kept"])
		expect(items.filter(item => cache.uuidToAnyDriveItem.has(item.data.uuid))).toEqual([])
		expect(writes("trash", null)).toBe(2)
	})

	it.each([
		["here", async (restored: DriveItem) => {
			h.sdk.restoreFile.mockResolvedValue(raw(restored))
			await restore({ item: restored })
		}],
		["elsewhere", (restored: DriveItem) => receive("FileRestore", { file: raw(restored) })]
	])("does not take out what is restored right after, %s", async (_name, restoreIt) => {
		// Opens the window, so the next removal waits in it.
		await receive("FileTrash", { uuid: "f0" })
		await receive("FileTrash", { uuid: "f1" })
		await restoreIt(file("f1", { decryptedMeta: { name: "1.txt" } }))
		await vi.advanceTimersByTimeAsync(SOCKET_CREATE_FLUSH_MS)

		expect(uuids("drive", "a")).toContain("f1")
		expect(uuids("trash", null)).toEqual(["f0"])
	})

	it("does not take out what a listing read after an unreadable event holds again", async () => {
		await receive("FileTrash", { uuid: "f0" })
		await receive("FileTrash", { uuid: "f1" })
		// The event the socket could not read restored it.
		handleDriveMalformedEvent()

		expect(uuids("drive", "a")).not.toContain("f1")

		seed("drive", "a", [file("f1"), kept])
		await vi.advanceTimersByTimeAsync(SOCKET_CREATE_FLUSH_MS)

		expect(uuids("drive", "a")).toEqual(["f1", "kept"])
	})

	// A row read from the trash has no parent directory.
	it.each([
		["FileDeletedPermanent", file("gone", { parent: null })],
		["FolderDeletedPermanent", dir("gone", { parent: null })]
	])("deleted for good from the trash elsewhere leaves it (%s)", async (tag, item) => {
		seed("trash", null, [item, kept])
		await receive(tag, { uuid: "gone" })

		expect(uuids("trash", null)).toEqual(["kept"])
	})

	it("trashed then deleted for good within a window is not in the trash", async () => {
		await receive("FileTrash", { uuid: "f0" })
		await receive("FileTrash", { uuid: "f1" })
		await receive("FileDeletedPermanent", { uuid: "f1" })
		await vi.advanceTimersByTimeAsync(SOCKET_CREATE_FLUSH_MS)

		expect(uuids("trash", null)).toEqual(["f0"])
	})
})
