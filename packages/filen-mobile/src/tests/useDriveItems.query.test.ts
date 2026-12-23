import { vi, describe, it, expect, beforeEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const {
	mockQueryUpdaterSet,
	mockGetCachedQuery,
	mockFetchQuery,
	mockGetQueryState,
	mockQueryUpdaterGet,
	mockGetSdkClients,
	mockOfflineListFiles,
	mockOfflineListDirectories,
	mockOfflineHasIndexedDirectory,
	mockCameraUploadGetConfig,
	mockCacheRootUuid,
	cacheDirectoryUuidToAnyNormalDir,
	cacheDirectoryUuidToAnySharedDirWithContext,
	cacheUuidToAnyDriveItem,
	cacheFileUuidToNormalFile,
	cacheLinkedRootByLinkUuid
} = vi.hoisted(() => {
	const cacheDirectoryUuidToAnyNormalDir = new Map<string, unknown>()
	const cacheDirectoryUuidToAnySharedDirWithContext = new Map<string, unknown>()
	const cacheUuidToAnyDriveItem = new Map<string, unknown>()
	const cacheFileUuidToNormalFile = new Map<string, unknown>()
	const cacheLinkedRootByLinkUuid = new Map<string, { meta: unknown; rootUuid: string }>()

	return {
		mockQueryUpdaterSet: vi.fn(),
		mockGetCachedQuery: vi.fn((): unknown => undefined),
		mockFetchQuery: vi.fn(),
		mockQueryUpdaterGet: vi.fn().mockReturnValue(undefined),
		// Defaults to "the listing row already exists and holds []" — the pre-existing baseline for
		// every optimistic-update test here. The row-creation skip is pinned by its own tests below,
		// which flip this to undefined.
		mockGetQueryState: vi.fn((): { data: unknown } | undefined => ({ data: [] })),
		mockGetSdkClients: vi.fn().mockResolvedValue({
			authedSdkClient: {
				root: vi.fn().mockReturnValue({ uuid: "root-uuid" }),
				listDir: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
				listDirRecursive: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
				listFavorites: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
				listRecents: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
				listInSharedRoot: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
				listOutShared: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
				listSharedDir: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
				listTrash: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
				listLinkedItems: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
				listLinkedDir: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
				getDirPublicLinkInfo: vi.fn().mockResolvedValue({
					link: {
						linkUuid: "l-uuid",
						linkKey: "key",
						linkKeyVersion: 1,
						salt: "salt",
						enableDownload: true,
						password: undefined
					},
					root: { inner: { uuid: "root-u" }, linkedTag: true }
				})
			}
		}),
		mockOfflineListFiles: vi.fn().mockResolvedValue([]),
		mockOfflineListDirectories: vi.fn().mockResolvedValue({ directories: [], files: [] }),
		mockOfflineHasIndexedDirectory: vi.fn().mockResolvedValue(false),
		mockCameraUploadGetConfig: vi.fn().mockResolvedValue({ enabled: false, remoteDir: null }),
		mockCacheRootUuid: { value: null as string | null },
		cacheDirectoryUuidToAnyNormalDir,
		cacheDirectoryUuidToAnySharedDirWithContext,
		cacheUuidToAnyDriveItem,
		cacheFileUuidToNormalFile,
		cacheLinkedRootByLinkUuid
	}
})

vi.mock("expo-router", () => ({
	useLocalSearchParams: vi.fn().mockReturnValue({}),
	useNavigation: vi.fn().mockReturnValue({})
}))

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

vi.mock("@/queries/client", () => ({
	queryUpdater: {
		set: mockQueryUpdaterSet,
		get: mockQueryUpdaterGet
	},
	queryClient: {
		getQueryState: mockGetQueryState,
		fetchQuery: mockFetchQuery
	},
	getCachedQuery: mockGetCachedQuery,
	// Real implementation, not a passthrough: driveItemsQueryUpdate returns through it, so a stub
	// would let these updater-forwarding assertions pass against behaviour production never runs.
	// Its own contract is unit-tested in client.test.ts.
	preserveArrayIdentity: <T,>(prev: T[], next: T[]): T[] => {
		if (prev === next || prev.length !== next.length) {
			return next
		}

		for (let i = 0; i < prev.length; i++) {
			if (prev[i] !== next[i]) {
				return next
			}
		}

		return prev
	}
}))

vi.mock("@/lib/cache", () => {
	// The real cache.ts helpers reconstruct AnyX values via the SDK; here we only replicate WHICH
	// maps/keys each seeds (what these fetchData tests assert), with the DriveItem as a placeholder
	// value. The real helpers' value construction + dispatch are unit-tested in cache.test.ts.
	type MockItem = {
		type?: string
		data: { uuid: string; sharingRole?: unknown; decryptedMeta?: { name?: string } | null }
	}

	const cacheNewFile = (file: { uuid: string }, driveItem: MockItem) => {
		cacheUuidToAnyDriveItem.set(file.uuid, driveItem)
		cacheFileUuidToNormalFile.set(file.uuid, file)
	}
	const cacheNewNormalDir = (dir: { uuid: string }, driveItem: MockItem) => {
		cacheUuidToAnyDriveItem.set(dir.uuid, driveItem)
		cacheDirectoryUuidToAnyNormalDir.set(dir.uuid, driveItem)
	}
	const cacheNewSharedDir = (_dir: unknown, driveItem: MockItem, opts: { sharedOut: boolean }) => {
		const uuid = driveItem.data.uuid

		cacheUuidToAnyDriveItem.set(uuid, driveItem)
		cacheDirectoryUuidToAnySharedDirWithContext.set(uuid, driveItem)

		if (opts.sharedOut) {
			cacheDirectoryUuidToAnyNormalDir.set(uuid, driveItem)
		}
	}
	const cacheNewSharedRootDir = (_dir: unknown, driveItem: MockItem) => {
		const uuid = driveItem.data.uuid

		cacheUuidToAnyDriveItem.set(uuid, driveItem)
		cacheDirectoryUuidToAnySharedDirWithContext.set(uuid, driveItem)
	}
	const cacheNewSharedFile = (file: unknown, driveItem: MockItem, opts: { sharedOut: boolean }) => {
		const uuid = driveItem.data.uuid

		cacheUuidToAnyDriveItem.set(uuid, driveItem)

		if (opts.sharedOut) {
			cacheFileUuidToNormalFile.set(uuid, file)
		}
	}
	const cacheNewLinkedDir = (_dir: unknown, driveItem: MockItem, _meta: unknown) => {
		cacheUuidToAnyDriveItem.set(driveItem.data.uuid, driveItem)
	}
	const cacheDriveItemReference = (driveItem: MockItem) => {
		cacheUuidToAnyDriveItem.set(driveItem.data.uuid, driveItem)
	}
	// Mirrors the real cacheDriveItem dispatcher: pick the helper from the item's own type.
	const cacheDriveItem = (item: MockItem) => {
		switch (item.type) {
			case "file":
				cacheNewFile(item.data, item)
				break
			case "directory":
				cacheNewNormalDir(item.data, item)
				break
			case "sharedDirectory":
				if (item.data.sharingRole) {
					cacheNewSharedDir(item.data, item, { sharedOut: false })
				} else {
					cacheDriveItemReference(item)
				}
				break
			case "sharedRootDirectory":
				cacheNewSharedRootDir(item.data, item)
				break
			case "sharedFile":
				cacheNewSharedFile(item.data, item, { sharedOut: false })
				break
			case "sharedRootFile":
				cacheDriveItemReference(item)
				break
		}
	}

	return {
		default: {
			get rootUuid() {
				return mockCacheRootUuid.value
			},
			directoryUuidToAnyNormalDir: cacheDirectoryUuidToAnyNormalDir,
			directoryUuidToAnySharedDirWithContext: cacheDirectoryUuidToAnySharedDirWithContext,
			directoryUuidToAnyLinkedDirWithMeta: new Map(),
			linkedRootByLinkUuid: cacheLinkedRootByLinkUuid,
			uuidToAnyDriveItem: cacheUuidToAnyDriveItem,
			fileUuidToNormalFile: cacheFileUuidToNormalFile,
			cacheNewFile,
			cacheNewNormalDir,
			cacheNewSharedDir,
			cacheNewSharedRootDir,
			cacheNewSharedFile,
			cacheNewLinkedDir,
			cacheDriveItemReference,
			cacheDriveItem
		}
	}
})

vi.mock("@/features/offline/offline", () => ({
	default: {
		listFiles: mockOfflineListFiles,
		listDirectories: mockOfflineListDirectories,
		hasIndexedDirectory: mockOfflineHasIndexedDirectory
	}
}))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: mockGetSdkClients
	}
}))

vi.mock("@/features/cameraUpload/cameraUpload", () => ({
	default: {
		getConfig: mockCameraUploadGetConfig
	}
}))

vi.mock("@/lib/utils", () => ({}))

vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapDirMeta: vi.fn().mockImplementation((dir: unknown) => ({
		uuid: ((dir as Record<string, unknown>)?.["uuid"] as string) ?? "dir-uuid",
		meta: { name: "Dir" },
		shared: false,
		linked: false,
		root: false,
		dir
	})),
	unwrapFileMeta: vi.fn().mockImplementation((file: unknown) => ({
		file: { uuid: ((file as Record<string, unknown>)?.["uuid"] as string) ?? "file-uuid", ...(file as object) },
		meta: { name: "File" },
		shared: false,
		linked: false,
		root: false
	})),
	unwrappedDirIntoDriveItem: vi.fn().mockImplementation((unwrapped: unknown) => ({
		type: "directory",
		data: {
			uuid: ((unwrapped as Record<string, unknown>)?.["uuid"] as string) ?? "dir-uuid",
			size: 0n,
			undecryptable: false,
			// Faithful to the real builder: the unwrapped meta becomes the item's decryptedMeta, which is
			// where the cache helpers read the directory name from.
			decryptedMeta: ((unwrapped as Record<string, unknown>)?.["meta"] as { name?: string } | null) ?? null
		}
	})),
	unwrappedFileIntoDriveItem: vi.fn().mockImplementation((unwrapped: unknown) => {
		const file = (unwrapped as Record<string, unknown>)?.["file"] as Record<string, unknown>

		return {
			type: "file",
			data: {
				uuid: (file?.["uuid"] as string) ?? "file-uuid",
				size: 0n,
				undecryptable: false,
				decryptedMeta: null
			}
		}
	})
}))

vi.mock("@/lib/sdkErrors", () => ({
	unwrapSdkError: vi.fn().mockReturnValue(null)
}))

vi.mock("@filen/sdk-rs", () => ({
	FileMeta_Tags: { Decoded: "Decoded" },
	AnyNormalDir: {
		Root: class {
			tag = "Root"
			inner: unknown[]
			constructor(v: unknown) {
				this.inner = [v]
			}
		},
		Dir: class {
			tag = "Dir"
			inner: unknown[]
			constructor(v: unknown) {
				this.inner = [v]
			}
		}
	},
	AnyDirWithContext: {
		Normal: class {
			tag = "Normal"
			inner: unknown[]
			constructor(v: unknown) {
				this.inner = [v]
			}
		},
		Shared: class {
			tag = "Shared"
			inner: unknown[]
			constructor(v: unknown) {
				this.inner = [v]
			}
		},
		Linked: class {
			tag = "Linked"
			inner: unknown[]
			constructor(v: unknown) {
				this.inner = [v]
			}
		}
	},
	AnySharedDir: {
		Dir: class {
			tag = "Dir"
			inner: unknown[]
			constructor(v: unknown) {
				this.inner = [v]
			}
		},
		Root: class {
			tag = "Root"
			inner: unknown[]
			constructor(v: unknown) {
				this.inner = [v]
			}
		}
	},
	AnySharedDirWithContext: {
		new: (v: unknown) => v
	},
	AnyLinkedDir: {
		Root: class {
			tag = "Root"
			inner: unknown[]
			constructor(v: unknown) {
				this.inner = [v]
			}
		},
		Dir: class {
			tag = "Dir"
			inner: unknown[]
			constructor(v: unknown) {
				this.inner = [v]
			}
		}
	},
	AnyLinkedDirWithContext: {
		new: (v: unknown) => v
	},
	SharingRole: {},
	NonRootDir_Tags: {
		Normal: "Normal"
	},
	ErrorKind: {
		WrongPassword: "WrongPassword"
	}
}))

import {
	driveItemsQueryUpdate,
	driveItemsQueryUpdateForNormalParent,
	driveItemsQueryUpdateRoot,
	driveItemsQueryFindFileInNormalParent,
	driveItemsQueryReadNormalParent,
	fetchData,
	driveItemsQueryGet,
	BASE_QUERY_KEY,
	DriveDirectoryNotFoundError
} from "@/features/drive/queries/useDriveItems.query"
import { unwrapDirMeta, unwrapFileMeta, type UnwrapDirMetaResult, type UnwrapFileMetaResult } from "@/lib/sdkUnwrap"
import { unwrapSdkError } from "@/lib/sdkErrors"
import socketCreateBatcher from "@/features/drive/socketCreateBatcher"
import { type DriveItem } from "@/types"
import cache from "@/lib/cache"

beforeEach(() => {
	mockQueryUpdaterSet.mockClear()
	mockGetQueryState.mockReset()
	mockGetQueryState.mockReturnValue({ data: [] })
	mockQueryUpdaterGet.mockReset()
	mockQueryUpdaterGet.mockReturnValue(undefined)
	mockOfflineListFiles.mockReset()
	mockOfflineListFiles.mockResolvedValue([])
	mockOfflineListDirectories.mockReset()
	mockOfflineListDirectories.mockResolvedValue({ directories: [], files: [] })
	mockOfflineHasIndexedDirectory.mockReset()
	mockOfflineHasIndexedDirectory.mockResolvedValue(false)
	mockCameraUploadGetConfig.mockReset()
	mockCameraUploadGetConfig.mockResolvedValue({ enabled: false, remoteDir: null })
	mockGetSdkClients.mockReset()
	mockGetSdkClients.mockResolvedValue({
		authedSdkClient: {
			root: vi.fn().mockReturnValue({ uuid: "root-uuid" }),
			listDir: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
			listDirRecursive: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
			listFavorites: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
			listRecents: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
			listInSharedRoot: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
			listOutShared: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
			listSharedDir: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
			listTrash: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
			listLinkedItems: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
			listLinkedDir: vi.fn().mockResolvedValue({ dirs: [], files: [] }),
			getDirPublicLinkInfo: vi.fn().mockResolvedValue({
				link: { linkUuid: "l-uuid", linkKey: "key", linkKeyVersion: 1, salt: "salt", enableDownload: true, password: undefined },
				root: { inner: { uuid: "root-u" }, linkedTag: true }
			})
		}
	})
	mockCacheRootUuid.value = null
	vi.mocked(unwrapSdkError).mockReturnValue(null)
	vi.mocked(unwrapDirMeta).mockImplementation(
		(dir: unknown) =>
			({
				uuid: ((dir as Record<string, unknown>)?.["uuid"] as string) ?? "dir-uuid",
				meta: { name: "Dir" },
				shared: false,
				linked: false,
				root: false,
				dir
			}) as unknown as UnwrapDirMetaResult
	)
	vi.mocked(unwrapFileMeta).mockImplementation(
		(file: unknown) =>
			({
				file: { uuid: ((file as Record<string, unknown>)?.["uuid"] as string) ?? "file-uuid", ...(file as object) },
				meta: { name: "File" },
				shared: false,
				linked: false,
				root: false
			}) as unknown as UnwrapFileMetaResult
	)
	cacheDirectoryUuidToAnyNormalDir.clear()
	cacheDirectoryUuidToAnySharedDirWithContext.clear()
	cacheUuidToAnyDriveItem.clear()
	cacheFileUuidToNormalFile.clear()
	cacheLinkedRootByLinkUuid.clear()
})

// ─── removeVolatileParamsForKey (indirectly, via driveItemsQueryGet key) ────

describe("removeVolatileParamsForKey (via driveItemsQueryGet)", () => {
	it("strips selectOptions from path before building the query key", () => {
		const paramsWithOptions = {
			path: {
				type: "drive" as const,
				uuid: "abc-123",
				selectOptions: { someOption: true }
			}
		}

		driveItemsQueryGet(paramsWithOptions as Parameters<typeof driveItemsQueryGet>[0])

		const call = mockQueryUpdaterGet.mock.calls.at(-1)!
		const key = call[0] as unknown[]
		const params = key[1] as Record<string, unknown>
		const path = params["path"] as Record<string, unknown>

		expect(path).not.toHaveProperty("selectOptions")
		expect(path["uuid"]).toBe("abc-123")
		expect(path["type"]).toBe("drive")
	})

	it("returns original object when no selectOptions present (structural equivalence)", () => {
		const params = {
			path: { type: "drive" as const, uuid: "abc-123" }
		}

		driveItemsQueryGet(params)

		const call = mockQueryUpdaterGet.mock.calls.at(-1)!
		const key = call[0] as unknown[]
		const capturedPath = (key[1] as Record<string, unknown>)["path"] as Record<string, unknown>

		expect(capturedPath["uuid"]).toBe("abc-123")
		expect(capturedPath["type"]).toBe("drive")
		expect(capturedPath).not.toHaveProperty("selectOptions")
	})

	it("stripped result query key matches params without selectOptions", () => {
		const withOptions = {
			path: { type: "drive" as const, uuid: "xyz-456", selectOptions: { foo: "bar" } }
		}
		const withoutOptions = {
			path: { type: "drive" as const, uuid: "xyz-456" }
		}

		driveItemsQueryGet(withOptions as Parameters<typeof driveItemsQueryGet>[0])
		const keyWith = mockQueryUpdaterGet.mock.calls.at(-1)![0]

		driveItemsQueryGet(withoutOptions)
		const keyWithout = mockQueryUpdaterGet.mock.calls.at(-1)![0]

		expect(keyWith).toEqual(keyWithout)
	})

	it("strips the `shared` nav context so the key matches a context-free `{ type, uuid }` key", () => {
		// The `shared` payload is a fetch-only hint; it must never enter the persisted key, or a
		// shared subdirectory listing would be keyed differently from the `{ type, uuid }` keys the
		// updaters write (and would never converge with them).
		const withShared = {
			path: {
				type: "sharedIn" as const,
				uuid: "shared-uuid",
				shared: { kind: "root", dir: { uuid: "shared-uuid" } }
			}
		}
		const withoutShared = {
			path: { type: "sharedIn" as const, uuid: "shared-uuid" }
		}

		driveItemsQueryGet(withShared as Parameters<typeof driveItemsQueryGet>[0])
		const keyWith = mockQueryUpdaterGet.mock.calls.at(-1)![0]

		driveItemsQueryGet(withoutShared)
		const keyWithout = mockQueryUpdaterGet.mock.calls.at(-1)![0]

		expect(keyWith).toEqual(keyWithout)

		const strippedPath = (keyWith as unknown[])[1] as Record<string, Record<string, unknown>>
		expect(strippedPath["path"]).not.toHaveProperty("shared")
	})
})

// ─── driveItemsQueryUpdateRoot ──────────────────────────────────────────────

describe("driveItemsQueryUpdateRoot", () => {
	it("patches the virtual root listing keyed uuid: null", () => {
		const ITEM = { type: "file", data: { uuid: "item-1" } } as unknown as DriveItem

		driveItemsQueryUpdateRoot("trash", [ITEM])

		const calls = mockQueryUpdaterSet.mock.calls.filter(c => (c[0] as unknown[])[0] === BASE_QUERY_KEY)

		expect(calls).toHaveLength(1)
		expect(((calls[0]?.[0] as unknown[])[1] as Record<string, unknown>)["path"]).toEqual({ type: "trash", uuid: null })
	})
})

// ─── driveItemsQueryUpdateForNormalParent ───────────────────────────────────

describe("driveItemsQueryUpdateForNormalParent", () => {
	const ITEM = { type: "file", data: { uuid: "item-1" } } as unknown as DriveItem

	it("patches the directory's drive, favorites and links listings when parentUuid does not match cache.rootUuid", () => {
		mockCacheRootUuid.value = "root-uuid-999"

		driveItemsQueryUpdateForNormalParent({ parentUuid: "other-uuid", updater: [ITEM] })

		const calls = mockQueryUpdaterSet.mock.calls.filter(c => (c[0] as unknown[])[0] === BASE_QUERY_KEY)
		const paths = calls.map(c => ((c[0] as unknown[])[1] as Record<string, unknown>)["path"])

		expect(paths).toEqual([
			{ type: "drive", uuid: "other-uuid" },
			{ type: "favorites", uuid: "other-uuid" },
			{ type: "links", uuid: "other-uuid" }
		])
	})

	it("calls driveItemsQueryUpdate twice when parentUuid matches cache.rootUuid", () => {
		mockCacheRootUuid.value = "root-uuid-abc"

		driveItemsQueryUpdateForNormalParent({ parentUuid: "root-uuid-abc", updater: [ITEM] })

		const calls = mockQueryUpdaterSet.mock.calls.filter(c => (c[0] as unknown[])[0] === BASE_QUERY_KEY)

		expect(calls).toHaveLength(2)

		const paths = calls.map(c => ((c[0] as unknown[])[1] as Record<string, unknown>)?.["path"])
		const uuids = paths.map(p => (p as Record<string, unknown>)?.["uuid"])

		expect(uuids).toContain("root-uuid-abc")
		expect(uuids).toContain(null)
	})

	it("patches the directory's three listings, never the null root key, when cache.rootUuid is null", () => {
		mockCacheRootUuid.value = null

		driveItemsQueryUpdateForNormalParent({ parentUuid: "some-parent", updater: [ITEM] })

		const calls = mockQueryUpdaterSet.mock.calls.filter(c => (c[0] as unknown[])[0] === BASE_QUERY_KEY)
		const uuids = calls.map(c => (((c[0] as unknown[])[1] as Record<string, unknown>)["path"] as Record<string, unknown>)["uuid"])

		expect(uuids).toEqual(["some-parent", "some-parent", "some-parent"])
	})

	it("forwards the resolved update to both calls when root match occurs", () => {
		mockCacheRootUuid.value = "root-uuid-xyz"

		const updater = (prev: unknown[]) => [...prev, { data: { uuid: "1" } }]

		driveItemsQueryUpdateForNormalParent({
			parentUuid: "root-uuid-xyz",
			updater: updater as unknown as (prev: DriveItem[]) => DriveItem[]
		})

		const calls = mockQueryUpdaterSet.mock.calls.filter(c => (c[0] as unknown[])[0] === BASE_QUERY_KEY)

		expect(calls).toHaveLength(2)

		// The updater is applied against the cached listing here, not handed onward — queryUpdater.set
		// receives the resolved array so the row-creation decision can inspect it first.
		expect(calls[0]![1]).toEqual([{ data: { uuid: "1" } }])
		expect(calls[1]![1]).toEqual([{ data: { uuid: "1" } }])
	})

	it("seeds cache.uuidToAnyDriveItem for each item in the optimistic update (notes/chats analog)", () => {
		mockCacheRootUuid.value = null

		const item = { type: "file", data: { uuid: "opt-seed-1" } } as unknown as DriveItem

		driveItemsQueryUpdateForNormalParent({ parentUuid: "some-parent", updater: [item] })

		// cacheDriveItem dispatches on the item's own type, so a file also lands in fileUuidToNormalFile.
		expect(cacheUuidToAnyDriveItem.get("opt-seed-1")).toBe(item)
		expect(cacheFileUuidToNormalFile.has("opt-seed-1")).toBe(true)
	})

	// Socket events and local writes alike: a listing nobody has read stays unread, even when the update
	// carries items — its first read lands it whole instead of flashing the patched rows alone.
	it("does not create a listing row when the query is absent, whatever the update carries", () => {
		mockCacheRootUuid.value = null
		mockGetQueryState.mockReturnValue(undefined)

		const updater = vi.fn(() => [ITEM])

		driveItemsQueryUpdateForNormalParent({ parentUuid: "never-opened", updater })

		expect(updater).not.toHaveBeenCalled()
		expect(mockQueryUpdaterSet.mock.calls.filter(c => (c[0] as unknown[])[0] === BASE_QUERY_KEY)).toHaveLength(0)
		expect(cacheUuidToAnyDriveItem.has("item-1")).toBe(false)
	})

	it("leaves a pending, data-less query to its read", () => {
		mockCacheRootUuid.value = null
		mockGetQueryState.mockReturnValue({ data: undefined })

		driveItemsQueryUpdateForNormalParent({ parentUuid: "pending-dir", updater: [ITEM] })

		expect(mockQueryUpdaterSet.mock.calls.filter(c => (c[0] as unknown[])[0] === BASE_QUERY_KEY)).toHaveLength(0)
	})

	it("writes nothing when the updater changes nothing", () => {
		mockCacheRootUuid.value = null
		mockGetQueryState.mockReturnValue({ data: [ITEM] })

		driveItemsQueryUpdateForNormalParent({ parentUuid: "read-dir", updater: prev => prev.filter(i => i.data.uuid !== "absent") })

		expect(mockQueryUpdaterSet.mock.calls.filter(c => (c[0] as unknown[])[0] === BASE_QUERY_KEY)).toHaveLength(0)
	})
})

// ─── updateListing cache pass ───────────────────────────────────────────────

describe("updateListing cache pass: rows the write introduced, not rows it kept", () => {
	function fileItem(uuid: string, parent: string, name = uuid): DriveItem {
		return { type: "file", data: { uuid, parent, decryptedMeta: { name } } } as unknown as DriveItem
	}

	it("an append keeps a fresher cache entry for an unchanged row and caches the new row", () => {
		const stale = fileItem("x", "A")
		const fresh = fileItem("x", "B")
		const added = fileItem("y", "B")

		cache.cacheDriveItem(fresh)
		mockGetQueryState.mockReturnValue({ data: [stale] })

		driveItemsQueryUpdateForNormalParent({ parentUuid: "some-parent", updater: prev => [...prev, added] })

		expect(cacheUuidToAnyDriveItem.get("x")).toBe(fresh)
		expect(cacheFileUuidToNormalFile.get("x")).toBe(fresh.data)
		expect(cacheUuidToAnyDriveItem.get("y")).toBe(added)
		expect(cacheFileUuidToNormalFile.get("y")).toBe(added.data)
	})

	it("re-caches an unchanged row whose uuid was forgotten", () => {
		const kept = fileItem("x", "A")

		mockGetQueryState.mockReturnValue({ data: [kept] })

		driveItemsQueryUpdateForNormalParent({ parentUuid: "some-parent", updater: prev => [...prev, fileItem("y", "A")] })

		expect(cacheUuidToAnyDriveItem.get("x")).toBe(kept)
		expect(cacheFileUuidToNormalFile.get("x")).toBe(kept.data)
	})

	it("re-caches an unchanged row whose derived view is missing (a uuid-only reference from elsewhere)", () => {
		const kept = fileItem("x", "A")

		cache.cacheDriveItemReference(kept)
		mockGetQueryState.mockReturnValue({ data: [kept] })

		driveItemsQueryUpdateForNormalParent({ parentUuid: "some-parent", updater: prev => [...prev, fileItem("y", "A")] })

		expect(cacheFileUuidToNormalFile.get("x")).toBe(kept.data)
	})

	it("caches a row a map replaced", () => {
		const before = fileItem("x", "A", "old")
		const after = fileItem("x", "A", "new")

		cache.cacheDriveItem(before)
		mockGetQueryState.mockReturnValue({ data: [before] })

		driveItemsQueryUpdateForNormalParent({
			parentUuid: "some-parent",
			updater: prev => prev.map(item => (item.data.uuid === "x" ? after : item))
		})

		expect(cacheUuidToAnyDriveItem.get("x")).toBe(after)
		expect(cacheFileUuidToNormalFile.get("x")).toBe(after.data)
	})

	it("re-caches an unchanged row the cache holds under another item type", () => {
		const dir = { type: "directory", data: { uuid: "d", parent: "A" } } as unknown as DriveItem
		const sharedOut = { type: "sharedDirectory", data: { uuid: "d", sharingRole: {} } } as unknown as DriveItem

		cache.cacheDriveItem(sharedOut)
		mockGetQueryState.mockReturnValue({ data: [dir] })

		driveItemsQueryUpdateForNormalParent({ parentUuid: "some-parent", updater: prev => [...prev, fileItem("y", "A")] })

		expect(cacheUuidToAnyDriveItem.get("d")).toBe(dir)
		expect(cacheDirectoryUuidToAnyNormalDir.get("d")).toBe(dir)
	})

	it("a filter does not rewrite the rows it kept", () => {
		const a = fileItem("a", "A")
		const b = fileItem("b", "A")
		const c = fileItem("c", "A")

		for (const item of [a, b, c]) {
			cache.cacheDriveItem(item)
		}

		mockGetQueryState.mockReturnValue({ data: [a, b, c] })

		const spy = vi.spyOn(cache, "cacheDriveItem")

		try {
			driveItemsQueryUpdateForNormalParent({ parentUuid: "some-parent", updater: prev => prev.filter(item => item !== b) })

			expect(spy).not.toHaveBeenCalled()
			expect(mockQueryUpdaterSet.mock.calls.filter(call => (call[0] as unknown[])[0] === BASE_QUERY_KEY).at(-1)?.[1]).toEqual([
				a,
				c
			])
		} finally {
			spy.mockRestore()
		}
	})

	it("an offline listing references a new row and leaves an unchanged row's same-type entry alone", () => {
		const kept = fileItem("x", "A")
		const fresh = fileItem("x", "B")
		const added = fileItem("y", "A")

		cache.cacheDriveItem(fresh)
		mockGetQueryState.mockReturnValue({ data: [kept] })

		driveItemsQueryUpdate({ params: { path: { type: "offline", uuid: "" } }, updater: prev => [...prev, added] })

		expect(cacheUuidToAnyDriveItem.get("x")).toBe(fresh)
		expect(cacheUuidToAnyDriveItem.get("y")).toBe(added)
		expect(cacheFileUuidToNormalFile.has("y")).toBe(false)
	})
})

// ─── fetchData offline branch ───────────────────────────────────────────────

describe("fetchData — offline branch", () => {
	it("calls listFiles and listDirectories(undefined) when parent is null (uuid absent)", async () => {
		await fetchData({ path: { type: "offline", uuid: "" } })

		expect(mockOfflineListFiles).toHaveBeenCalledWith()
		expect(mockOfflineListDirectories).toHaveBeenCalledWith(undefined)
	})

	it("returns empty array when both listFiles and listDirectories return nothing", async () => {
		const result = await fetchData({ path: { type: "offline", uuid: "" } })

		expect(result).toEqual([])
	})

	it("returns dirs from listDirectories and files from listFiles when parent is null", async () => {
		const fileItem = { type: "file", data: { uuid: "f-1", size: 0n, undecryptable: false, decryptedMeta: null } }
		const dirItem = { type: "directory", data: { uuid: "d-1", size: 0n, undecryptable: false, decryptedMeta: null } }

		mockOfflineListFiles.mockResolvedValue([{ item: fileItem }])
		mockOfflineListDirectories.mockResolvedValue({ directories: [{ item: dirItem }], files: [] })

		const result = await fetchData({ path: { type: "offline", uuid: "" } })

		expect(result).toHaveLength(2)
		expect(result.some(i => (i as typeof dirItem).data.uuid === "d-1")).toBe(true)
		expect(result.some(i => (i as typeof fileItem).data.uuid === "f-1")).toBe(true)
	})

	it("does NOT call listFiles and passes { kind: 'uuid', uuid } to listDirectories when the uuid is indexed", async () => {
		mockOfflineHasIndexedDirectory.mockResolvedValue(true)

		const fileItem = { type: "file", data: { uuid: "f-2", size: 0n, undecryptable: false, decryptedMeta: null } }
		const dirItem = { type: "directory", data: { uuid: "d-2", size: 0n, undecryptable: false, decryptedMeta: null } }

		mockOfflineListDirectories.mockResolvedValue({ directories: [{ item: dirItem }], files: [{ item: fileItem }] })

		await fetchData({ path: { type: "offline", uuid: "parent-uuid" } })

		expect(mockOfflineHasIndexedDirectory).toHaveBeenCalledWith("parent-uuid")
		expect(mockOfflineListFiles).not.toHaveBeenCalled()
		expect(mockOfflineListDirectories).toHaveBeenCalledWith({ kind: "uuid", uuid: "parent-uuid" })
	})

	it("returns files from offlineDirectories.files (not listFiles) when the uuid is indexed", async () => {
		mockOfflineHasIndexedDirectory.mockResolvedValue(true)

		const fileItem = { type: "file", data: { uuid: "f-3", size: 0n, undecryptable: false, decryptedMeta: null } }

		mockOfflineListDirectories.mockResolvedValue({ directories: [], files: [{ item: fileItem }] })

		const result = await fetchData({ path: { type: "offline", uuid: "parent-uuid-2" } })

		expect(result).toHaveLength(1)
		expect((result[0] as typeof fileItem).data.uuid).toBe("f-3")
	})

	it("populates cache.uuidToAnyDriveItem for each returned item", async () => {
		const fileItem = { type: "file", data: { uuid: "f-cache", size: 0n, undecryptable: false, decryptedMeta: null } }

		mockOfflineListFiles.mockResolvedValue([{ item: fileItem }])

		await fetchData({ path: { type: "offline", uuid: "" } })

		expect(cacheUuidToAnyDriveItem.get("f-cache")).toBeDefined()
	})

	it("mixed dirs and files are all pushed into the items array", async () => {
		const dirs = [
			{ item: { type: "directory", data: { uuid: "dir-a", size: 0n, undecryptable: false, decryptedMeta: null } } },
			{ item: { type: "directory", data: { uuid: "dir-b", size: 0n, undecryptable: false, decryptedMeta: null } } }
		]
		const files = [{ item: { type: "file", data: { uuid: "file-a", size: 0n, undecryptable: false, decryptedMeta: null } } }]

		mockOfflineListDirectories.mockResolvedValue({ directories: dirs, files: [] })
		mockOfflineListFiles.mockResolvedValue(files)

		const result = await fetchData({ path: { type: "offline", uuid: "" } })

		expect(result).toHaveLength(3)
	})

	it("throws DriveDirectoryNotFoundError when a provided uuid is not indexed (no silent root fallback)", async () => {
		// A provided non-root uuid absent from the offline index must NOT silently list the
		// offline root — it must surface as not-found.
		mockOfflineHasIndexedDirectory.mockResolvedValue(false)
		mockOfflineListFiles.mockResolvedValue([])
		mockOfflineListDirectories.mockResolvedValue({ directories: [], files: [] })

		await expect(fetchData({ path: { type: "offline", uuid: "non-existent-uuid" } })).rejects.toBeInstanceOf(
			DriveDirectoryNotFoundError
		)

		expect(mockOfflineHasIndexedDirectory).toHaveBeenCalledWith("non-existent-uuid")

		// Neither the root listing nor the subdir listing runs for a not-indexed uuid.
		expect(mockOfflineListFiles).not.toHaveBeenCalled()
		expect(mockOfflineListDirectories).not.toHaveBeenCalled()
	})

	it("indexed uuid lists the subdir; not-indexed uuid throws not-found (paths are distinct)", async () => {
		// Indexed — lists the subdir via { kind: "uuid", uuid }; listFiles (root files) must NOT run
		mockOfflineHasIndexedDirectory.mockResolvedValue(true)

		await fetchData({ path: { type: "offline", uuid: "some-uuid" } })

		expect(mockOfflineListFiles).not.toHaveBeenCalled()
		expect(mockOfflineListDirectories).toHaveBeenCalledWith({ kind: "uuid", uuid: "some-uuid" })

		// Reset for the not-indexed check
		mockOfflineListFiles.mockClear()
		mockOfflineListDirectories.mockClear()
		mockOfflineListFiles.mockResolvedValue([])
		mockOfflineListDirectories.mockResolvedValue({ directories: [], files: [] })

		// Same uuid but no longer indexed — now throws not-found (no root fallback)
		mockOfflineHasIndexedDirectory.mockResolvedValue(false)

		await expect(fetchData({ path: { type: "offline", uuid: "some-uuid" } })).rejects.toBeInstanceOf(DriveDirectoryNotFoundError)

		expect(mockOfflineListFiles).not.toHaveBeenCalled()
		expect(mockOfflineListDirectories).not.toHaveBeenCalled()
	})
})

// ─── fetchData drive branch — non-root uuid cache miss resolves by-uuid ───

describe("fetchData — drive branch non-root uuid cache miss", () => {
	it("resolves a provided non-root uuid via getDirOptional and lists THAT dir (not root)", async () => {
		const resolvedDir = { uuid: "missed-uuid" }
		const mockRoot = vi.fn().mockReturnValue({ uuid: "root-uuid" })
		const mockGetDirOptional = vi.fn().mockResolvedValue(resolvedDir)
		const mockListDir = vi.fn().mockResolvedValue({ dirs: [], files: [] })

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				root: mockRoot,
				getDirOptional: mockGetDirOptional,
				listDir: mockListDir
			}
		})

		// uuid is provided, not the root uuid, and absent from the cache
		mockCacheRootUuid.value = "root-uuid"
		expect(cacheDirectoryUuidToAnyNormalDir.has("missed-uuid")).toBe(false)

		await fetchData({ path: { type: "drive", uuid: "missed-uuid" } })

		// Resolved by uuid…
		expect(mockGetDirOptional).toHaveBeenCalledWith("missed-uuid", undefined)

		// …and listed THAT dir, never the root. AnyNormalDir.Dir wraps the resolved
		// dir as { inner: [resolvedDir] }; the root would wrap root() instead.
		expect(mockListDir).toHaveBeenCalledTimes(1)
		const listedParent = mockListDir.mock.calls[0]![0] as { tag: string; inner: unknown[] }
		expect(listedParent.tag).toBe("Dir")
		expect(listedParent.inner[0]).toBe(resolvedDir)
		expect(mockRoot).not.toHaveBeenCalled()
	})

	it("throws DriveDirectoryNotFoundError when getDirOptional returns undefined (no silent root fallback)", async () => {
		const mockRoot = vi.fn().mockReturnValue({ uuid: "root-uuid" })
		const mockGetDirOptional = vi.fn().mockResolvedValue(undefined)
		const mockListDir = vi.fn().mockResolvedValue({ dirs: [], files: [] })

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				root: mockRoot,
				getDirOptional: mockGetDirOptional,
				listDir: mockListDir
			}
		})

		mockCacheRootUuid.value = "root-uuid"

		await expect(fetchData({ path: { type: "drive", uuid: "ghost-uuid" } })).rejects.toBeInstanceOf(DriveDirectoryNotFoundError)

		// Must NOT fall back to listing the root.
		expect(mockListDir).not.toHaveBeenCalled()
	})

	it("lists the root (no by-uuid lookup) when uuid equals cache.rootUuid", async () => {
		const mockRoot = vi.fn().mockReturnValue({ uuid: "root-uuid" })
		const mockGetDirOptional = vi.fn()
		const mockListDir = vi.fn().mockResolvedValue({ dirs: [], files: [] })

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				root: mockRoot,
				getDirOptional: mockGetDirOptional,
				listDir: mockListDir
			}
		})

		mockCacheRootUuid.value = "root-uuid"

		await fetchData({ path: { type: "drive", uuid: "root-uuid" } })

		expect(mockGetDirOptional).not.toHaveBeenCalled()
		expect(mockRoot).toHaveBeenCalled()

		const listedParent = mockListDir.mock.calls[0]![0] as { tag: string }
		expect(listedParent.tag).toBe("Root")
	})

	it("uses the cached dir without calling getDirOptional when the uuid is cached", async () => {
		const cachedNormalDir = { tag: "Dir", inner: ["cached"] }

		cacheDirectoryUuidToAnyNormalDir.set("cached-drive-uuid", cachedNormalDir)

		const mockRoot = vi.fn().mockReturnValue({ uuid: "root-uuid" })
		const mockGetDirOptional = vi.fn()
		const mockListDir = vi.fn().mockResolvedValue({ dirs: [], files: [] })

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				root: mockRoot,
				getDirOptional: mockGetDirOptional,
				listDir: mockListDir
			}
		})

		mockCacheRootUuid.value = "root-uuid"

		await fetchData({ path: { type: "drive", uuid: "cached-drive-uuid" } })

		expect(mockGetDirOptional).not.toHaveBeenCalled()
		expect(mockListDir).toHaveBeenCalledWith(cachedNormalDir, undefined)
	})
})

// ─── fetchData photos branch — dir filtering ───────────────────────────────

// The photos branch reads the shared with-paths walk; the paths are camera upload's concern.
function withPaths(dirs: unknown[], files: unknown[], scanErrors: unknown[] = []) {
	return vi.fn(async (_dir: unknown, _progress: unknown, errorCallback: { onErrors: (errors: unknown[]) => void }) => {
		if (scanErrors.length > 0) {
			errorCallback.onErrors(scanErrors)
		}

		return {
			dirs: dirs.map(dir => ({ dir, path: "p" })),
			files: files.map(file => ({ file, path: "p" }))
		}
	})
}

describe("fetchData — photos branch dir filtering", () => {
	it("returns empty when camera upload is disabled", async () => {
		mockCameraUploadGetConfig.mockResolvedValue({ enabled: false, remoteDir: null })

		const result = await fetchData({ path: { type: "photos", uuid: null } })

		expect(result).toEqual([])
	})

	it("returns empty when camera upload is enabled but remoteDir is null", async () => {
		mockCameraUploadGetConfig.mockResolvedValue({ enabled: true, remoteDir: null })

		const result = await fetchData({ path: { type: "photos", uuid: null } })

		expect(result).toEqual([])
	})

	it("filters out dirs with tag other than NonRootDir_Tags.Normal", async () => {
		const remoteDir = { inner: [{ uuid: "remote-dir-uuid-2" }] }

		mockCameraUploadGetConfig.mockResolvedValue({ enabled: true, remoteDir })

		const nonNormalDir1 = { tag: "OtherTag1", inner: [{ uuid: "other-1" }] }
		const nonNormalDir2 = { tag: "OtherTag2", inner: [{ uuid: "other-2" }] }

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				listDirRecursiveWithPaths: withPaths([nonNormalDir1, nonNormalDir2], [])
			}
		})

		vi.mocked(unwrapDirMeta).mockClear()

		await fetchData({ path: { type: "photos", uuid: null } })

		// Non-Normal dirs must be skipped so unwrapDirMeta is never called
		expect(vi.mocked(unwrapDirMeta)).not.toHaveBeenCalled()
	})

	it("uses the shared walk alone when it is clean, and falls back to the plain listing when it reported scan errors", async () => {
		const remoteDir = { inner: [{ uuid: "remote-dir-uuid-4" }] }
		const fileItem = { uuid: "photo-file-2", size: 100n, region: "", bucket: "", chunks: 1n, timestamp: 0n, meta: {} }
		const undecryptable = { uuid: "photo-file-3", size: 100n, region: "", bucket: "", chunks: 1n, timestamp: 0n, meta: {} }

		mockCameraUploadGetConfig.mockResolvedValue({ enabled: true, remoteDir })

		const cleanWalk = withPaths([], [fileItem])
		const plain = vi.fn().mockResolvedValue({ dirs: [], files: [fileItem, undecryptable] })

		mockGetSdkClients.mockResolvedValue({ authedSdkClient: { listDirRecursiveWithPaths: cleanWalk, listDirRecursive: plain } })

		expect(await fetchData({ path: { type: "photos", uuid: null } })).toHaveLength(1)
		expect(cleanWalk).toHaveBeenCalledTimes(1)
		expect(plain).not.toHaveBeenCalled()

		// The with-paths walk dropped an entry it could not place; the grid must still show it.
		const degradedWalk = withPaths([], [fileItem], [new Error("encrypted meta")])

		mockGetSdkClients.mockResolvedValue({ authedSdkClient: { listDirRecursiveWithPaths: degradedWalk, listDirRecursive: plain } })

		expect(await fetchData({ path: { type: "photos", uuid: null } })).toHaveLength(2)
		expect(degradedWalk).toHaveBeenCalledTimes(1)
		expect(plain).toHaveBeenCalledTimes(1)

		// Known to drop entries now: the next refetch lists plainly without walking twice.
		expect(await fetchData({ path: { type: "photos", uuid: null } })).toHaveLength(2)
		expect(degradedWalk).toHaveBeenCalledTimes(1)
		expect(plain).toHaveBeenCalledTimes(2)
	})

	it("includes files from photos listing regardless of dir filtering", async () => {
		const remoteDir = { inner: [{ uuid: "remote-dir-uuid-3" }] }

		mockCameraUploadGetConfig.mockResolvedValue({ enabled: true, remoteDir })

		const fileItem = { uuid: "photo-file-1", size: 100n, region: "", bucket: "", chunks: 1n, timestamp: 0n, meta: {} }

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				listDirRecursiveWithPaths: withPaths([], [fileItem])
			}
		})

		// photos type skips dirs in post-processing so only files end up in result
		const result = await fetchData({ path: { type: "photos", uuid: null } })

		// The file should produce a DriveItem in the output
		expect(result).toHaveLength(1)
	})
})

// ─── fetchData post-processing switch: photos/recents CACHE dirs but don't DISPLAY them ───
// Photos/recents hide directories from the rendered list, but their
// subdirectories must still be cached (so consumers like photo bulk "make available
// offline" can resolve a parent by uuid). So unwrap + cache always run; only the
// display push is suppressed.

describe("fetchData — post-processing: photos and recents cache dirs but exclude them from the list", () => {
	it("caches a dir for 'photos' (unwrap + cache populated) but does NOT push it into the items list", async () => {
		const remoteDir = { inner: [{ uuid: "remote-dir-uuid-skip" }] }

		mockCameraUploadGetConfig.mockResolvedValue({ enabled: true, remoteDir })

		// A Normal-tagged dir passes the photos fetch filter; its inner[0] reaches post-processing.
		const normalDir = {
			tag: "Normal",
			inner: [{ uuid: "dir-skip", parent: null, color: "default", timestamp: 0n, favorited: false, meta: {} }]
		}

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				listDirRecursiveWithPaths: withPaths([normalDir], [])
			}
		})

		vi.mocked(unwrapDirMeta).mockClear()

		const result = await fetchData({ path: { type: "photos", uuid: null } })

		// Dir is CACHED (unwrapped + parent-resolution maps populated)…
		expect(vi.mocked(unwrapDirMeta)).toHaveBeenCalledWith(normalDir.inner[0])
		expect(cacheDirectoryUuidToAnyNormalDir.has("dir-skip")).toBe(true)

		// …but NOT displayed (no directory item in the returned list).
		expect(result.some(i => (i as DriveItem).data.uuid === "dir-skip")).toBe(false)
	})

	it("caches a dir for 'recents' (unwrap + cache populated) but does NOT push it into the items list", async () => {
		const dirResult = {
			uuid: "recents-dir",
			parent: null,
			color: "default",
			timestamp: 0n,
			favorited: false,
			meta: { name: "Some Dir" }
		}

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				listRecents: vi.fn().mockResolvedValue({ dirs: [dirResult], files: [] })
			}
		})

		vi.mocked(unwrapDirMeta).mockClear()

		const result = await fetchData({ path: { type: "recents", uuid: null } })

		// Dir is CACHED…
		expect(vi.mocked(unwrapDirMeta)).toHaveBeenCalledWith(dirResult)
		expect(cacheDirectoryUuidToAnyNormalDir.has("recents-dir")).toBe(true)

		// …but NOT displayed.
		expect(result.some(i => (i as DriveItem).data.uuid === "recents-dir")).toBe(false)
	})

	it("calls unwrapDirMeta for dirs when path type is 'drive'", async () => {
		const dirResult = {
			uuid: "drive-dir-1",
			parent: null,
			color: "default",
			timestamp: 0n,
			favorited: false,
			meta: {}
		}

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				listDir: vi.fn().mockResolvedValue({ dirs: [dirResult], files: [] }),
				root: vi.fn().mockReturnValue({ uuid: "root-uuid" })
			}
		})

		vi.mocked(unwrapDirMeta).mockClear()

		await fetchData({ path: { type: "drive", uuid: "" } })

		expect(vi.mocked(unwrapDirMeta)).toHaveBeenCalledWith(dirResult)
	})

	it("calls unwrapDirMeta for dirs when path type is 'trash'", async () => {
		const dirResult = {
			uuid: "trash-dir-1",
			parent: null,
			color: "default",
			timestamp: 0n,
			favorited: false,
			meta: {}
		}

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				listTrash: vi.fn().mockResolvedValue({ dirs: [dirResult], files: [] })
			}
		})

		vi.mocked(unwrapDirMeta).mockClear()

		await fetchData({ path: { type: "trash", uuid: null } })

		expect(vi.mocked(unwrapDirMeta)).toHaveBeenCalledWith(dirResult)
	})
})

// ─── fetchData linked WrongPassword error handling ─────────────────────────

describe("fetchData — linked WrongPassword error handling", () => {
	it("returns empty DriveItem[] when WrongPassword is thrown (does not re-throw)", async () => {
		const wrongPasswordError = new Error("wrong password")
		const mockFilenError = {
			kind: vi.fn().mockReturnValue("WrongPassword")
		}

		vi.mocked(unwrapSdkError).mockReturnValue(mockFilenError as unknown as ReturnType<typeof unwrapSdkError>)

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				getDirPublicLinkInfo: vi.fn().mockResolvedValue({
					link: {
						linkUuid: "l-uuid",
						linkKey: "key",
						linkKeyVersion: 1,
						salt: "salt",
						enableDownload: true,
						password: undefined
					},
					root: { inner: { uuid: "root-u" }, linkedTag: true }
				}),
				listLinkedDir: vi.fn().mockRejectedValue(wrongPasswordError)
			}
		})

		const result = await fetchData({
			path: {
				type: "linked",
				uuid: "",
				linked: { uuid: "link-uuid", key: "link-key", rootName: "", password: undefined }
			}
		})

		expect(result).toEqual([])
	})

	it("re-throws when run returns failure and error is not WrongPassword", async () => {
		const networkError = new Error("network error")
		const mockFilenError = {
			kind: vi.fn().mockReturnValue("Server")
		}

		vi.mocked(unwrapSdkError).mockReturnValue(mockFilenError as unknown as ReturnType<typeof unwrapSdkError>)

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				getDirPublicLinkInfo: vi.fn().mockResolvedValue({
					link: {
						linkUuid: "l-uuid",
						linkKey: "key",
						linkKeyVersion: 1,
						salt: "salt",
						enableDownload: true,
						password: undefined
					},
					root: { inner: { uuid: "root-u" }, linkedTag: true }
				}),
				listLinkedDir: vi.fn().mockRejectedValue(networkError)
			}
		})

		await expect(
			fetchData({
				path: {
					type: "linked",
					uuid: "",
					linked: { uuid: "link-uuid", key: "link-key", rootName: "", password: undefined }
				}
			})
		).rejects.toThrow("network error")
	})

	it("re-throws when unwrapSdkError returns null (non-SDK error)", async () => {
		const rawError = new Error("raw non-sdk error")

		vi.mocked(unwrapSdkError).mockReturnValue(null)

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				getDirPublicLinkInfo: vi.fn().mockResolvedValue({
					link: {
						linkUuid: "l-uuid",
						linkKey: "key",
						linkKeyVersion: 1,
						salt: "salt",
						enableDownload: true,
						password: undefined
					},
					root: { inner: { uuid: "root-u" }, linkedTag: true }
				}),
				listLinkedDir: vi.fn().mockRejectedValue(rawError)
			}
		})

		await expect(
			fetchData({
				path: {
					type: "linked",
					uuid: "",
					linked: { uuid: "link-uuid", key: "link-key", rootName: "", password: undefined }
				}
			})
		).rejects.toThrow("raw non-sdk error")
	})

	it("returns DriveItem[] when linked run succeeds", async () => {
		vi.mocked(unwrapSdkError).mockReturnValue(null)

		const fileItem = { uuid: "linked-file-1", size: 100n, region: "", bucket: "", chunks: 1n, timestamp: 0n, meta: {} }

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				getDirPublicLinkInfo: vi.fn().mockResolvedValue({
					link: {
						linkUuid: "l-uuid",
						linkKey: "key",
						linkKeyVersion: 1,
						salt: "salt",
						enableDownload: true,
						password: undefined
					},
					root: { inner: { uuid: "root-u" }, linkedTag: true }
				}),
				listLinkedDir: vi.fn().mockResolvedValue({ dirs: [], files: [fileItem] })
			}
		})

		const result = await fetchData({
			path: {
				type: "linked",
				uuid: "",
				linked: { uuid: "link-uuid", key: "link-key", rootName: "", password: undefined }
			}
		})

		expect(result).toHaveLength(1)
		// Assert the concrete item identity — the mocked unwrappedFileIntoDriveItem propagates
		// the uuid from unwrapFileMeta's file.uuid, which originates from fileItem.uuid.
		expect((result[0] as { type: string; data: { uuid: string } }).data.uuid).toBe("linked-file-1")
	})

	it("keeps the link's root from the info it already fetched, for Save to Cloud Drive", async () => {
		const getDirPublicLinkInfo = vi.fn().mockResolvedValue({
			link: { linkUuid: "l-uuid", linkKey: "key", linkKeyVersion: 1, salt: "salt", enableDownload: false, password: undefined },
			root: { inner: { uuid: "root-u" }, linkedTag: true }
		})

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: { getDirPublicLinkInfo, listLinkedDir: vi.fn().mockResolvedValue({ dirs: [], files: [] }) }
		})

		await fetchData({
			path: {
				type: "linked",
				uuid: "",
				linked: { uuid: "link-uuid", key: "link-key", rootName: "", password: undefined }
			}
		})

		expect(getDirPublicLinkInfo).toHaveBeenCalledTimes(1)
		expect(cacheLinkedRootByLinkUuid.get("link-uuid")).toMatchObject({ rootUuid: "root-u", meta: { enableDownload: false } })
	})

	it("returns empty array without calling SDK when linked is undefined", async () => {
		const result = await fetchData({
			path: {
				type: "linked",
				uuid: "",
				linked: undefined
			}
		})

		expect(result).toEqual([])
	})
})

// ─── fetchData sharedIn/sharedOut sharingRole propagation ───────────────────

describe("fetchData — sharedIn/sharedOut sharingRole propagation", () => {
	it("propagates sharingRole from parent.shareInfo to each dir in sharedIn result", async () => {
		const shareInfo = { Receiver: { email: "a@b.com", id: 1 } }
		const fakeParent = { dir: { uuid: "shared-dir" }, shareInfo }

		cacheDirectoryUuidToAnySharedDirWithContext.set("shared-dir-parent", fakeParent)

		const innerDir = { uuid: "inner-dir-1" }

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				listSharedDir: vi.fn().mockResolvedValue({
					dirs: [innerDir],
					files: []
				})
			}
		})

		vi.mocked(unwrapDirMeta).mockClear()

		await fetchData({ path: { type: "sharedIn", uuid: "shared-dir-parent" } })

		// unwrapDirMeta must be called with the dir that has sharingRole spread in
		expect(vi.mocked(unwrapDirMeta)).toHaveBeenCalledWith(expect.objectContaining({ uuid: "inner-dir-1", sharingRole: shareInfo }))
	})

	it("propagates sharingRole from parent.shareInfo to each file in sharedIn result", async () => {
		const shareInfo = { Sharer: { email: "owner@b.com", id: 2 } }
		const fakeParent = { dir: { uuid: "shared-dir-2" }, shareInfo }

		cacheDirectoryUuidToAnySharedDirWithContext.set("shared-file-parent", fakeParent)

		const innerFile = { uuid: "inner-file-1", size: 100n, region: "", bucket: "", chunks: 1n, timestamp: 0n, meta: {} }

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				listSharedDir: vi.fn().mockResolvedValue({
					dirs: [],
					files: [innerFile]
				})
			}
		})

		await fetchData({ path: { type: "sharedIn", uuid: "shared-file-parent" } })

		expect(vi.mocked(unwrapFileMeta)).toHaveBeenCalledWith(expect.objectContaining({ uuid: "inner-file-1", sharingRole: shareInfo }))
	})

	it("calls listInSharedRoot when parent is undefined (empty uuid)", async () => {
		const mockListInSharedRoot = vi.fn().mockResolvedValue({ dirs: [], files: [] })

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				listInSharedRoot: mockListInSharedRoot
			}
		})

		await fetchData({ path: { type: "sharedIn", uuid: "" } })

		expect(mockListInSharedRoot).toHaveBeenCalled()
	})

	it("populates directoryUuidToAnyNormalDir for sharedOut dirs (extra cache write)", async () => {
		const shareInfo = { Sharer: { email: "owner@c.com", id: 3 } }
		const fakeParent = { dir: { uuid: "shared-out-dir" }, shareInfo }

		cacheDirectoryUuidToAnySharedDirWithContext.set("sharedout-parent", fakeParent)

		const innerDir = { uuid: "inner-sharedout-dir", inner: { uuid: "inner-sharedout-dir" } }

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				listSharedDir: vi.fn().mockResolvedValue({ dirs: [innerDir], files: [] })
			}
		})

		vi.mocked(unwrapDirMeta).mockImplementation(
			(dir: unknown) =>
				({
					uuid: "inner-sharedout-dir",
					meta: { name: "SharedOutDir" },
					shared: true,
					linked: false,
					root: false,
					dir
				}) as unknown as UnwrapDirMetaResult
		)

		await fetchData({ path: { type: "sharedOut", uuid: "sharedout-parent" } })

		expect(cacheDirectoryUuidToAnyNormalDir.has("inner-sharedout-dir")).toBe(true)
	})
})

// ─── fetchSharedDir resolution ladder (nav param → cache → cached item → not-found) ───

describe("fetchData — fetchSharedDir resolution ladder", () => {
	it("rung 1: resolves a shared subdir from the `shared` nav param with NO cache entry, and seeds the context cache", async () => {
		const role = { Receiver: { email: "a@b.com", id: 1 } }
		const navDir = { uuid: "nav-root-dir", sharingRole: role, inner: { uuid: "rootmeta" }, writeAccess: true }
		const mockListSharedDir = vi.fn().mockResolvedValue({ dirs: [], files: [] })

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: { listSharedDir: mockListSharedDir }
		})

		// No cache entries for this uuid — resolution must ride the nav param alone.
		expect(cacheDirectoryUuidToAnySharedDirWithContext.has("nav-uuid")).toBe(false)

		await fetchData({
			path: { type: "sharedIn", uuid: "nav-uuid", shared: { kind: "root", dir: navDir } }
		} as unknown as Parameters<typeof fetchData>[0])

		// listSharedDir received the rebuilt AnySharedDir.Root(navDir) + the root's own role.
		expect(mockListSharedDir).toHaveBeenCalledTimes(1)
		const [dirArg, shareInfoArg] = mockListSharedDir.mock.calls[0] as [{ tag: string; inner: unknown[] }, unknown]
		expect(dirArg.tag).toBe("Root")
		expect(dirArg.inner[0]).toBe(navDir)
		expect(shareInfoArg).toBe(role)

		// Success via rung 1 seeds the share-context cache for sibling consumers.
		expect(cacheDirectoryUuidToAnySharedDirWithContext.has("nav-uuid")).toBe(true)
	})

	it("rung 1: rebuilds an AnySharedDir.Dir with the payload role when the nav context is kind 'dir'", async () => {
		const role = { Sharer: { email: "o@b.com", id: 9 } }
		const navDir = { uuid: "nav-sub-dir", inner: { uuid: "d" }, sharedTag: true }
		const mockListSharedDir = vi.fn().mockResolvedValue({ dirs: [], files: [] })

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: { listSharedDir: mockListSharedDir }
		})

		await fetchData({
			path: { type: "sharedIn", uuid: "nav-sub-uuid", shared: { kind: "dir", dir: navDir, role } }
		} as unknown as Parameters<typeof fetchData>[0])

		const [dirArg, shareInfoArg] = mockListSharedDir.mock.calls[0] as [{ tag: string; inner: unknown[] }, unknown]
		expect(dirArg.tag).toBe("Dir")
		expect(dirArg.inner[0]).toBe(navDir)
		expect(shareInfoArg).toBe(role)
		expect(cacheDirectoryUuidToAnySharedDirWithContext.has("nav-sub-uuid")).toBe(true)
	})

	it("rung 3: resolves + seeds from a cached sharedRootDirectory DriveItem (uuid map)", async () => {
		const role = { Sharer: { email: "o@b.com", id: 2 } }
		const itemData = { uuid: "item-root-dir", sharingRole: role }
		const mockListSharedDir = vi.fn().mockResolvedValue({ dirs: [], files: [] })

		// Only the uuid→item map holds it — the share-context cache is empty and there is no nav param.
		cacheUuidToAnyDriveItem.set("item-uuid", { type: "sharedRootDirectory", data: itemData })

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: { listSharedDir: mockListSharedDir }
		})

		await fetchData({ path: { type: "sharedIn", uuid: "item-uuid" } })

		const [dirArg, shareInfoArg] = mockListSharedDir.mock.calls[0] as [{ tag: string; inner: unknown[] }, unknown]
		expect(dirArg.tag).toBe("Root")
		expect(dirArg.inner[0]).toBe(itemData)
		expect(shareInfoArg).toBe(role)
		expect(cacheDirectoryUuidToAnySharedDirWithContext.has("item-uuid")).toBe(true)
	})

	it("rung 3: resolves + seeds from a cached role-stamped sharedDirectory DriveItem (uuid map)", async () => {
		const role = { Sharer: { email: "o@b.com", id: 3 } }
		const itemData = { uuid: "item-sub-dir", sharingRole: role, inner: { uuid: "d" }, sharedTag: true }
		const mockListSharedDir = vi.fn().mockResolvedValue({ dirs: [], files: [] })

		cacheUuidToAnyDriveItem.set("item-sub-uuid", { type: "sharedDirectory", data: itemData })

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: { listSharedDir: mockListSharedDir }
		})

		await fetchData({ path: { type: "sharedIn", uuid: "item-sub-uuid" } })

		const [dirArg, shareInfoArg] = mockListSharedDir.mock.calls[0] as [{ tag: string; inner: unknown[] }, unknown]
		expect(dirArg.tag).toBe("Dir")
		expect(dirArg.inner[0]).toBe(itemData)
		expect(shareInfoArg).toBe(role)
		expect(cacheDirectoryUuidToAnySharedDirWithContext.has("item-sub-uuid")).toBe(true)
	})

	it("rung 2 wins over rung 3: a share-context cache hit is used directly and NOT re-seeded from the item map", async () => {
		const shareInfo = { Receiver: { email: "a@b.com", id: 5 } }
		const cachedParent = { dir: { uuid: "ctx-dir" }, shareInfo }
		const mockListSharedDir = vi.fn().mockResolvedValue({ dirs: [], files: [] })

		cacheDirectoryUuidToAnySharedDirWithContext.set("ctx-uuid", cachedParent)
		// A different item shape in the uuid map must be ignored while the context cache has the entry.
		cacheUuidToAnyDriveItem.set("ctx-uuid", { type: "sharedRootDirectory", data: { uuid: "ctx-uuid", sharingRole: shareInfo } })

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: { listSharedDir: mockListSharedDir }
		})

		await fetchData({ path: { type: "sharedIn", uuid: "ctx-uuid" } })

		const [dirArg, shareInfoArg] = mockListSharedDir.mock.calls[0] as [unknown, unknown]
		expect(dirArg).toBe(cachedParent.dir)
		expect(shareInfoArg).toBe(shareInfo)
	})

	it("rung 4: a provided uuid with no nav param, no context cache and no cached item throws not-found", async () => {
		await expect(fetchData({ path: { type: "sharedIn", uuid: "ghost-uuid" } })).rejects.toBeInstanceOf(DriveDirectoryNotFoundError)
	})

	it("rung 4: a cached sharedDirectory WITHOUT a stamped role does not resolve (throws not-found)", async () => {
		// The share role is required to list the dir; a role-less item can't build the context.
		cacheUuidToAnyDriveItem.set("roleless-uuid", { type: "sharedDirectory", data: { uuid: "roleless-uuid" } })

		await expect(fetchData({ path: { type: "sharedIn", uuid: "roleless-uuid" } })).rejects.toBeInstanceOf(DriveDirectoryNotFoundError)
	})
})

describe("driveItemsQueryReadNormalParent — what a directory holds now, from one read at most", () => {
	const row = { type: "file", data: { uuid: "f1", decryptedMeta: { name: "a.txt" } } }

	beforeEach(() => {
		mockGetCachedQuery.mockReset()
		mockGetCachedQuery.mockReturnValue(undefined)
		mockFetchQuery.mockReset()
		cacheDirectoryUuidToAnyNormalDir.clear()
		mockCacheRootUuid.value = "root-uuid"
	})

	it("refreshes a held listing through its query, the socket's pending creates written first", async () => {
		const flushNow = vi.spyOn(socketCreateBatcher, "flushNow")

		mockGetCachedQuery.mockReturnValue({ state: { data: [], fetchStatus: "idle", status: "success" } })
		mockFetchQuery.mockResolvedValue([row])

		await expect(driveItemsQueryReadNormalParent("dir-1")).resolves.toEqual([row])
		expect(mockFetchQuery).toHaveBeenCalledTimes(1)
		expect(flushNow).toHaveBeenCalledTimes(1)
		flushNow.mockRestore()
	})

	it("finds the root's listing under its other key", async () => {
		mockGetCachedQuery
			.mockReturnValueOnce(undefined)
			.mockReturnValueOnce({ state: { data: [], fetchStatus: "idle", status: "success" } })
		mockFetchQuery.mockResolvedValue([row])

		await expect(driveItemsQueryReadNormalParent("root-uuid")).resolves.toEqual([row])
		expect(mockFetchQuery.mock.calls[0]?.[0]).toMatchObject({
			queryKey: ["useDriveItemsQuery", { path: { type: "drive", uuid: null } }]
		})
	})

	it("without a held listing, lists the directory bare, directories included, and keeps no listing of it", async () => {
		const listDir = vi.fn().mockResolvedValue({
			dirs: [{ uuid: "d1" }],
			files: [{ uuid: "f1", meta: { tag: "Decoded", inner: [{ name: "a.txt" }] } }]
		})

		mockGetSdkClients.mockResolvedValue({ authedSdkClient: { listDir } })
		cacheDirectoryUuidToAnyNormalDir.set("dir-1", { tag: "Dir" })

		const items = await driveItemsQueryReadNormalParent("dir-1")

		expect(items).toHaveLength(2)
		expect(listDir).toHaveBeenCalledTimes(1)
		expect(mockFetchQuery).not.toHaveBeenCalled()
		expect(mockQueryUpdaterSet).not.toHaveBeenCalled()
	})
})

describe("driveItemsQueryFindFileInNormalParent — one read of the open file's directory", () => {
	const head = { type: "file", data: { uuid: "v2", stableUuid: "lineage", decryptedMeta: { name: "notes.md" } } }
	const other = { type: "file", data: { uuid: "o1", stableUuid: "other", decryptedMeta: { name: "other.md" } } }

	beforeEach(() => {
		mockGetCachedQuery.mockReset()
		mockGetCachedQuery.mockReturnValue(undefined)
		mockFetchQuery.mockReset()
		cacheDirectoryUuidToAnyNormalDir.clear()
		mockCacheRootUuid.value = "root-uuid"
	})

	it("replaces a held listing's read begun before the reconnect, silently, so its callers get the new one", async () => {
		const fetch = vi.fn().mockResolvedValue([other, head])

		mockGetCachedQuery.mockReturnValue({ state: { data: [other], fetchStatus: "fetching", status: "success" }, fetch })

		await expect(driveItemsQueryFindFileInNormalParent("dir-1", "lineage", "notes.md")).resolves.toEqual({
			lineage: head,
			sameName: undefined
		})
		expect(fetch).toHaveBeenCalledWith(undefined, { cancelRefetch: true })
		expect(mockFetchQuery).not.toHaveBeenCalled()
	})

	it("refreshes a held listing read before the gap through its query", async () => {
		mockGetCachedQuery.mockReturnValue({ state: { data: [other], fetchStatus: "idle", status: "success" } })
		mockFetchQuery.mockResolvedValue([other, head])

		await expect(driveItemsQueryFindFileInNormalParent("dir-1", "lineage", "notes.md")).resolves.toEqual({
			lineage: head,
			sameName: undefined
		})
		expect(mockFetchQuery).toHaveBeenCalledTimes(1)
	})

	it("writes the socket's pending creates before reading a cached listing, so a new version is in it", async () => {
		const flushNow = vi.spyOn(socketCreateBatcher, "flushNow")

		mockGetCachedQuery.mockReturnValue({ state: { data: [other], fetchStatus: "idle", status: "success" } })
		mockFetchQuery.mockResolvedValue([other])

		await driveItemsQueryFindFileInNormalParent("dir-1", "lineage", "notes.md")

		expect(flushNow).toHaveBeenCalledTimes(1)
		flushNow.mockRestore()
	})

	it("reports a file of another lineage now holding the name, whatever its case", async () => {
		const replacement = { type: "file", data: { uuid: "r1", stableUuid: "else", decryptedMeta: { name: "Notes.MD" } } }

		mockGetCachedQuery.mockReturnValue({ state: { data: [other], fetchStatus: "idle", status: "success" } })
		mockFetchQuery.mockResolvedValue([other, replacement])

		await expect(driveItemsQueryFindFileInNormalParent("dir-1", "lineage", "notes.md")).resolves.toEqual({
			lineage: undefined,
			sameName: replacement
		})
	})

	it("without a held listing, lists the directory bare and unwraps only the matches", async () => {
		const listDir = vi.fn().mockResolvedValue({
			dirs: [],
			files: [
				{ uuid: "o1", stableUuid: "other", meta: { tag: "Decoded", inner: [{ name: "other.md" }] } },
				{ uuid: "v2", stableUuid: "lineage", meta: { tag: "Decoded", inner: [{ name: "notes.md" }] } }
			]
		})

		mockGetSdkClients.mockResolvedValue({ authedSdkClient: { listDir } })
		cacheDirectoryUuidToAnyNormalDir.set("dir-1", { tag: "Dir" })
		vi.mocked(unwrapFileMeta).mockClear()

		const found = await driveItemsQueryFindFileInNormalParent("dir-1", "lineage", "notes.md")

		expect(found.lineage?.data.uuid).toBe("v2")
		expect(found.sameName).toBeUndefined()
		expect(listDir).toHaveBeenCalledTimes(1)
		expect(unwrapFileMeta).toHaveBeenCalledTimes(1)
		expect(mockFetchQuery).not.toHaveBeenCalled()
		expect(mockQueryUpdaterSet).not.toHaveBeenCalled()
	})

	it("answers nothing when the lineage left the directory and its name is free", async () => {
		mockGetSdkClients.mockResolvedValue({ authedSdkClient: { listDir: vi.fn().mockResolvedValue({ dirs: [], files: [] }) } })
		cacheDirectoryUuidToAnyNormalDir.set("dir-1", { tag: "Dir" })

		await expect(driveItemsQueryFindFileInNormalParent("dir-1", "lineage", "notes.md")).resolves.toEqual({
			lineage: undefined,
			sameName: undefined
		})
	})
})
