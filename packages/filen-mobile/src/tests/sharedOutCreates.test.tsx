// @vitest-environment happy-dom

// What is created, uploaded or moved inside a directory browsed from Shared with others: the real listing hook, patch
// helpers, uuid caches and unwraps against a real QueryClient, with the server's listing spied.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const h = vi.hoisted(() => ({ listSharedDir: vi.fn() }))

vi.mock("expo-router", () => ({ useLocalSearchParams: vi.fn(), useNavigation: vi.fn() }))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))
vi.mock("@filen/sdk-rs", async () => {
	const sdk = await import("@/tests/mocks/sdkRs")
	const plain = { instanceOf: () => false }

	return {
		...sdk,
		AnyFile: { ...sdk.AnyFile, ...plain },
		AnyNormalDir: { ...sdk.AnyNormalDir, ...plain },
		AnySharedDir: { ...sdk.AnySharedDir, ...plain },
		AnyDirWithContext: { ...sdk.AnyDirWithContext, ...plain },
		ErrorKind: {},
		FileMeta_Tags: { Decoded: "Decoded" },
		DirMeta_Tags: { Decoded: "Decoded" }
	}
})
vi.mock("@/lib/auth", () => ({ default: { getSdkClients: async () => ({ authedSdkClient: { listSharedDir: h.listSharedDir } }) } }))
vi.mock("@/lib/sdkErrors", () => ({ unwrapSdkError: () => null }))
vi.mock("@/features/drive/utils", () => ({ linkPasswordState: vi.fn(), linkedRootOf: vi.fn() }))
vi.mock("@/features/drive/clipboard", () => ({ cachedParentOf: vi.fn() }))
vi.mock("@/features/drive/socketCreateBatcher", () => ({ default: { flushNow: vi.fn() } }))
vi.mock("@/features/cameraUpload/cameraUpload", () => ({
	default: { getConfig: async () => ({ enabled: false }) },
	useCameraUploadConfig: vi.fn()
}))
vi.mock("@/features/cameraUpload/remoteListing", () => ({ listCameraUploadRemote: vi.fn(), remoteWalkDropsEntries: vi.fn() }))
vi.mock("@/features/offline/offline", () => ({ default: {} }))
vi.mock("@/queries/client", async () => ({
	...(await (await import("@/tests/mocks/queryClient")).createQueryClientMock()),
	preserveArrayIdentity: (_prev: unknown, next: unknown) => next
}))

import { renderHook, cleanup, act } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import { type ReactNode } from "react"
import { upsertItem } from "@filen/shared"
import { type Dir, type File, SharingRole, type SharedRootDir } from "@filen/sdk-rs"
import queryClient from "@/queries/client"
import cache from "@/lib/cache"
import { unwrapDirMeta, unwrapFileMeta, unwrappedDirIntoDriveItem, unwrappedFileIntoDriveItem } from "@/lib/sdkUnwrap"
import useDriveItemsQuery, {
	driveItemsQueryGet,
	driveItemsQueryKey,
	driveItemsQueryUpdateForNormalParent,
	driveItemsQueryUpsertManyForNormalParent,
	type UseDriveItemsQueryParams
} from "@/features/drive/queries/useDriveItems.query"
import { replaceSupersededVersion } from "@/features/drive/driveListingPatches"
import type { DriveItem } from "@/types"

const role = new SharingRole.Receiver({ email: "receiver", id: 7n })
const parent = { tag: "Uuid", inner: ["dir"] }

function sdkFile(uuid: string): File {
	return {
		uuid,
		stableUuid: `stable-${uuid}`,
		parent,
		meta: { tag: "Decoded", inner: [{ name: uuid, mime: "text/plain", size: 3n }] },
		size: 3n,
		chunks: 1n,
		region: "region",
		bucket: "bucket",
		timestamp: 1n,
		favorited: true,
		canMakeThumbnail: false
	} as unknown as File
}

function sdkDir(uuid: string): Dir {
	return {
		uuid,
		parent,
		color: { tag: "Default" },
		timestamp: 1n,
		favorited: true,
		meta: { tag: "Decoded", inner: [{ name: uuid }] }
	} as unknown as Dir
}

const ownFile = (uuid: string): DriveItem => unwrappedFileIntoDriveItem(unwrapFileMeta(sdkFile(uuid)))
const ownDir = (uuid: string): DriveItem => unwrappedDirIntoDriveItem(unwrapDirMeta(sdkDir(uuid)))

// A shared listing reports neither stable ids nor favorites.
const listedFile = (uuid: string) => ({ ...sdkFile(uuid), stableUuid: undefined, favorited: false })
const listedDir = (uuid: string) => ({ inner: { ...sdkDir(uuid), favorited: false }, sharedTag: true })

function create(item: DriveItem, parentUuid = "dir"): void {
	cache.cacheDriveItem(item)
	driveItemsQueryUpdateForNormalParent({ parentUuid, updater: prev => upsertItem(prev, item) })
}

// A finished upload, and what the socket batcher does with its event.
function upload(uuid: string): void {
	const item = ownFile(uuid)

	cache.cacheDriveItem(item)
	driveItemsQueryUpsertManyForNormalParent({ parentUuid: "dir", items: [item] })
}

const listingParams = (uuid: string | null): UseDriveItemsQueryParams => ({ path: { type: "sharedOut", uuid } })
const uuids = (uuid: string | null = "dir") => driveItemsQueryGet(listingParams(uuid))?.map(row => row.data.uuid)

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>

async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 5))
	})
}

async function mountScreen() {
	const root = unwrappedDirIntoDriveItem(
		unwrapDirMeta({ inner: sdkDir("dir"), sharingRole: role, writeAccess: true } as unknown as SharedRootDir)
	)

	if (root.type !== "sharedRootDirectory") {
		throw new Error("not a shared root")
	}

	const shared = { kind: "root" as const, dir: root.data }
	const screen = renderHook(() => useDriveItemsQuery({ path: { type: "sharedOut", uuid: "dir", shared } }), { wrapper })

	await settle()

	return screen
}

beforeEach(() => {
	h.listSharedDir.mockReset().mockResolvedValue({ dirs: [], files: [listedFile("old")] })
	queryClient.clear()
	cache.clear()
	cache.rootUuid = "root"
})

afterEach(() => {
	cleanup()
})

describe("a directory browsed from Shared with others", () => {
	it("shows a new file and a new directory at once, as the server lists them", async () => {
		const { result } = await mountScreen()

		await act(async () => {
			create(ownFile("file"))
			create(ownDir("sub"))
		})
		await settle()

		const patched = result.current.data

		expect(patched?.map(row => row.type)).toEqual(["sharedFile", "sharedFile", "sharedDirectory"])
		expect(h.listSharedDir).toHaveBeenCalledTimes(1)

		h.listSharedDir.mockResolvedValue({ dirs: [listedDir("sub")], files: [listedFile("old"), listedFile("file")] })

		await act(async () => {
			await result.current.refetch()
		})

		const byUuid = (rows: DriveItem[] | undefined) => [...(rows ?? [])].sort((a, b) => a.data.uuid.localeCompare(b.data.uuid))

		expect(byUuid(patched)).toEqual(byUuid(result.current.data))
	})

	it("asks the server for nothing during a long upload, whose files arrive one by one", async () => {
		await mountScreen()

		for (let f = 0; f < 30; f++) {
			upload(`up${f}`)
			await settle()
			upload(`up${f}`)
			await settle()
		}

		expect(h.listSharedDir).toHaveBeenCalledTimes(1)
		expect(uuids()).toEqual(["old", ...Array.from({ length: 30 }, (_, f) => `up${f}`)])
	})

	it("shows the first item of an empty directory", async () => {
		h.listSharedDir.mockResolvedValue({ dirs: [], files: [] })
		await mountScreen()

		await act(async () => {
			create(ownFile("file"))
		})

		expect(driveItemsQueryGet(listingParams("dir"))).toMatchObject([{ type: "sharedFile", data: { uuid: "file", sharingRole: role } }])
	})

	it("shows what was added while it was read for the first time", async () => {
		const answer = Promise.withResolvers<unknown>()

		h.listSharedDir.mockReturnValueOnce(answer.promise)

		const { result } = await mountScreen()

		upload("file")
		create(ownDir("sub"))
		// The server's snapshot is older than both.
		answer.resolve({ dirs: [], files: [listedFile("old")] })
		await settle()

		expect(result.current.data?.map(row => [row.type, row.data.uuid])).toEqual([
			["sharedFile", "old"],
			["sharedFile", "file"],
			["sharedDirectory", "sub"]
		])
		expect(h.listSharedDir).toHaveBeenCalledTimes(1)
	})

	it("keeps the new items' own rows in the caches, and knows how to list a new directory", async () => {
		await mountScreen()
		create(ownDir("sub"))
		// As the socket batcher does during a copy into a directory nobody read in the drive.
		driveItemsQueryUpsertManyForNormalParent({ parentUuid: "dir", items: [ownFile("copied")] })

		expect(cache.uuidToAnyDriveItem.get("sub")?.type).toBe("directory")
		expect(cache.fileUuidToNormalFile.get("copied")?.stableUuid).toBe("stable-copied")

		renderHook(() => useDriveItemsQuery({ path: { type: "sharedOut", uuid: "sub" } }), { wrapper })
		await settle()

		expect(h.listSharedDir).toHaveBeenLastCalledWith(expect.objectContaining({ tag: "Dir" }), role, expect.anything())
		expect(uuids("sub")).toEqual(["old"])
	})

	it("loses a moved item, and swaps a file for its new version", async () => {
		await mountScreen()
		driveItemsQueryUpdateForNormalParent({ parentUuid: "dir", updater: prev => prev.filter(row => row.data.uuid !== "old") })

		expect(uuids()).toEqual([])

		const renamed = (uuid: string): DriveItem =>
			unwrappedFileIntoDriveItem(
				unwrapFileMeta({ ...sdkFile(uuid), meta: { tag: "Decoded", inner: [{ name: "a.txt" }] } } as unknown as File)
			)

		create(renamed("v1"))
		create(renamed("v2"))

		expect(uuids()).toEqual(["v2"])
		expect(h.listSharedDir).toHaveBeenCalledTimes(1)
	})

	it("loses a file whose version was restored, which is in no share", async () => {
		await mountScreen()
		queryClient.setQueryData(driveItemsQueryKey({ path: { type: "drive", uuid: "dir" } }), [ownFile("old")])

		const restored = ownFile("restored")

		cache.cacheDriveItem(restored)
		replaceSupersededVersion({ previousUuid: "old", item: restored, parentUuid: "dir" })
		driveItemsQueryUpdateForNormalParent({ parentUuid: "dir", updater: prev => upsertItem(prev, restored), sharedOut: false })

		expect(uuids()).toEqual([])
		expect(driveItemsQueryGet({ path: { type: "drive", uuid: "dir" } })?.map(row => row.data.uuid)).toEqual(["restored"])
	})

	it("leaves unread listings unread, and the drive root's and Shared with others itself alone", async () => {
		queryClient.setQueryData(driveItemsQueryKey(listingParams(null)), [])
		queryClient.setQueryData(driveItemsQueryKey(listingParams("root")), [])
		create(ownFile("a"), "unread")
		create(ownFile("b"), "root")

		expect(uuids("unread")).toBeUndefined()
		expect(uuids("root")).toEqual([])
		expect(uuids(null)).toEqual([])
	})

	it("never takes an own row while its role is unknown", () => {
		queryClient.setQueryData(driveItemsQueryKey(listingParams("dir")), [])
		create(ownFile("file"))

		expect(uuids()).toEqual([])
	})
})
