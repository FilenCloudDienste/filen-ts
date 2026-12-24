import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))

vi.mock("@/features/transfers/transfers", () => ({
	default: {
		download: vi.fn().mockResolvedValue({
			files: [],
			directories: []
		})
	}
}))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: vi.fn().mockResolvedValue({
			authedSdkClient: {
				listDir: vi.fn().mockResolvedValue({ files: [], dirs: [] }),
				listSharedDir: vi.fn().mockResolvedValue({ files: [], dirs: [] }),
				listInSharedRoot: vi.fn().mockResolvedValue({ files: [], dirs: [] }),
				listOutShared: vi.fn().mockResolvedValue({ files: [], dirs: [] }),
				listDirRecursiveWithPaths: vi.fn().mockResolvedValue({ files: [], dirs: [] })
			}
		})
	}
}))

vi.mock("@/lib/cache", () => ({
	default: {
		directoryUuidToAnySharedDirWithContext: new Map()
	}
}))

// "Wi-Fi only" offline-sync gate dependencies. Default get → null = setting off, so sync()'s
// gate is skipped and the existing sync() tests are unaffected. NetInfo is only reached when the
// setting is on; mock it anyway so an accidental fetch never hits native.
vi.mock("@/lib/secureStore", () => ({ default: { get: vi.fn().mockResolvedValue(null) } }))
vi.mock("@react-native-community/netinfo", () => ({ default: { fetch: vi.fn().mockResolvedValue({ type: "wifi" }) } }))

vi.mock("@/lib/events", () => ({
	default: {
		subscribe: vi.fn()
	}
}))

const { mockBumpStoredVersion } = vi.hoisted(() => ({
	mockBumpStoredVersion: vi.fn()
}))

vi.mock("@/features/offline/store/useOffline.store", () => ({
	default: {
		getState: vi.fn().mockReturnValue({
			setSyncing: vi.fn(),
			bumpStoredVersion: mockBumpStoredVersion
		})
	}
}))

vi.mock("@/features/drive/queries/useDriveItems.query", () => ({
	driveItemsQueryUpdate: vi.fn()
}))

vi.mock("@/lib/utils", () => ({
	normalizeModificationTimestampForComparison: (timestamp: number) => Math.floor(timestamp / 1000)
}))

// Minimal stubs for @/lib/sdkUnwrap. These only handle the concrete shapes
// that offline.ts exercises at test time (SDK objects with tag:"Decoded" from
// mocked listDir/listSharedDir results). They do NOT re-implement the real
// tag-switching logic. Each stub reads exactly the fields
// that offline.ts reads from the return value, nothing more.
vi.mock("@/lib/sdkUnwrap", () => ({
	// offline.ts reads: result.meta (null check), result.meta.name, result.meta.modified,
	// result.file.uuid. Shape: { file, meta: DecryptedFileMeta | null, undecryptable }.
	unwrapFileMeta: vi.fn((file: unknown) => {
		const f = file as any
		const decoded = f?.meta?.tag === "Decoded" ? (f.meta.inner?.[0] ?? null) : null

		return {
			file: f,
			meta: decoded ?? null,
			undecryptable: decoded === null,
			shared: false,
			root: false
		}
	}),
	// offline.ts reads: result (uuid string | null).
	// Normal.Dir path: dir.inner[0].inner[0].uuid
	unwrapAnyDirUuid: vi.fn((dir: any) => {
		if (!dir || typeof dir !== "object") {
			return null
		}

		// Normal Dir / Root: inner[0] is AnyNormalDir, inner[0].inner[0] is the Dir/Root object
		return dir.inner?.[0]?.inner?.[0]?.uuid ?? null
	}),
	// offline.ts reads: result.meta (null check), result.meta.name, result.uuid.
	// Shape: { dir, uuid, meta: DecryptedDirMeta | null, undecryptable }.
	unwrapDirMeta: vi.fn((dir: unknown) => {
		const d = dir as any
		const decoded = d?.meta?.tag === "Decoded" ? (d.meta.inner?.[0] ?? null) : null

		return {
			dir: d,
			uuid: d?.uuid ?? "unknown",
			meta: decoded ?? null,
			undecryptable: decoded === null,
			shared: false
		}
	}),
	// offline.ts reads: result.type, result.data.uuid, result.data.decryptedMeta.
	// Mirrors the real unwrappedFileIntoDriveItem return shape (type:"file").
	unwrappedFileIntoDriveItem: vi.fn(
		(unwrapped: { file: { uuid?: string }; meta: { name: string; size?: bigint; modified?: number; created?: number } | null }) => ({
			type: "file" as const,
			data: {
				uuid: unwrapped.file?.uuid ?? "file-uuid",
				decryptedMeta: unwrapped.meta
					? {
							name: unwrapped.meta.name,
							size: unwrapped.meta.size ?? 100n,
							modified: unwrapped.meta.modified ?? 1000,
							created: unwrapped.meta.created ?? 900
						}
					: null,
				undecryptable: unwrapped.meta === null
			}
		})
	),
	// offline.ts reads: result.type, result.data.uuid, result.data.decryptedMeta.
	// Mirrors the real unwrappedDirIntoDriveItem return shape (type:"directory").
	unwrappedDirIntoDriveItem: vi.fn((unwrapped: { dir: { uuid?: string }; uuid: string; meta: { name: string } | null }) => ({
		type: "directory" as const,
		data: {
			uuid: unwrapped.uuid ?? unwrapped.dir?.uuid ?? "dir-uuid",
			decryptedMeta: unwrapped.meta ? { name: unwrapped.meta.name, size: 0n, modified: 1000, created: 900 } : null,
			undecryptable: unwrapped.meta === null
		}
	})),
	unwrapParentUuid: vi.fn(() => null)
}))

vi.mock("@/lib/sdkErrors", () => ({
	// Rejections of a mocked call that carry kind() stand for wrapped SDK errors. The wrapper's own message is
	// a debug dump, the inner error's message() is not.
	unwrapSdkError: vi.fn((error: unknown) => {
		const wrapped = error as { kind?: unknown; message?: unknown } | null

		return typeof wrapped?.kind === "function" ? { kind: wrapped.kind, message: () => `inner ${wrapped.message}` } : null
	}),
	sdkErrorPartsToHumanReadable: vi.fn(({ kind }: { kind: number }) => `label of ${kind}`)
}))

vi.mock("@filen/sdk-rs", async () => ({
	...(await import("@/tests/mocks/sdkRs")),
	ErrorKind: {
		FolderNotFound: "FolderNotFound",
		// Numeric with a reverse map, like the generated enum.
		Reqwest: 2,
		2: "Reqwest",
		TlsVerification: 3,
		3: "TlsVerification",
		ContentHashMismatch: 40,
		40: "ContentHashMismatch"
	}
}))

// Fixture uuids (11111111-1111-...) fail the real version/variant check, so validate shape only.
vi.mock("@filen/shared", async () => ({
	...(await vi.importActual<typeof import("@filen/shared")>("@filen/shared")),
	validateUuid: (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)
}))

import { type Index, type FileOrDirectoryOfflineMeta, type DirectoryOfflineMeta } from "@/features/offline/offline"
import { serialize, deserialize } from "@/lib/serializer"
import { fs, File } from "@/tests/mocks/expoFileSystem"
import type { DriveItem } from "@/types"
import { makeFileItem, makeDirItem, makeParent, makeListingFile, makeListingDir } from "@/tests/fixtures/offline"
import { AnyDirWithContext, AnyNormalDir, ErrorKind, SharingRole_Tags, NonRootDir_Tags, type Dir } from "@filen/sdk-rs"
import transfers from "@/features/transfers/transfers"
import { driveItemsQueryUpdate } from "@/features/drive/queries/useDriveItems.query"
import auth from "@/lib/auth"
import cache from "@/lib/cache"

type OfflineInstance = any

import { VERSION as OFFLINE_VERSION } from "@/features/offline/offline"
import { shouldSkipOfflineSyncForConnection } from "@/features/offline/offlineHelpers"

const BASE_DIR_URI = `file:///shared/group.io.filen.app/offline/v${OFFLINE_VERSION}`
const FILES_DIR_URI = `${BASE_DIR_URI}/files`
const DIRECTORIES_DIR_URI = `${BASE_DIR_URI}/directories`
const INDEX_FILE_URI = `${BASE_DIR_URI}/index`

// Builds a v2 entries map (uuid-keyed, raw root-relative `path` values with a leading "/")
// from a readable path → item literal. Keys in the input are the RAW listing paths.
function makeEntries(byPath: Record<string, DriveItem>): DirectoryOfflineMeta["entries"] {
	const entries: DirectoryOfflineMeta["entries"] = {}

	for (const path in byPath) {
		const item = byPath[path]

		if (!item) {
			continue
		}

		entries[item.data.uuid] = {
			item,
			path
		}
	}

	return entries
}

// Queues a one-shot SDK client whose recursive listing returns the given dirs/files.
function mockListing({ files = [], dirs = [] }: { files?: unknown[]; dirs?: unknown[] }): void {
	vi.mocked(auth.getSdkClients).mockResolvedValueOnce({
		authedSdkClient: {
			listDirRecursiveWithPaths: vi.fn().mockResolvedValue({ files, dirs })
		}
	} as any)
}

// Queues a one-shot SDK client whose recursive listing fires a scan error before returning the
// given dirs/files — a DEGRADED listing (entries can be silently absent from it).
function mockDegradedListing({ files = [], dirs = [] }: { files?: unknown[]; dirs?: unknown[] }): void {
	vi.mocked(auth.getSdkClients).mockResolvedValueOnce({
		authedSdkClient: {
			listDirRecursiveWithPaths: vi
				.fn()
				.mockImplementation(async (_dir: unknown, _progress: unknown, errorCb: { onErrors: (e: unknown[]) => void }) => {
					errorCb.onErrors([new Error("could not decrypt nested meta")])

					return { files, dirs }
				})
		}
	} as any)
}

// A listed file whose meta cannot be decoded (the unwrapFileMeta stub yields meta: null) — the
// reconcile must drop it from the remote map AND degrade the pass.
function makeListingFileUndecodable(uuid: string, path: string) {
	return {
		file: {
			uuid,
			meta: {
				tag: "Undecodable"
			}
		},
		path
	}
}

function writeIndex(index: Index): void {
	fs.set(INDEX_FILE_URI, new Uint8Array(new TextEncoder().encode(serialize(index))))
}

function readIndex(): Index {
	const bytes = fs.get(INDEX_FILE_URI) as Uint8Array

	return deserialize(new TextDecoder().decode(bytes)) as Index
}

function writeFileMeta(uuid: string, meta: FileOrDirectoryOfflineMeta): void {
	const metaUri = `${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`
	const dirUri = `${FILES_DIR_URI}/${uuid}`

	fs.set(dirUri, "dir")
	fs.set(metaUri, new Uint8Array(new TextEncoder().encode(serialize(meta))))
}

function writeFileData(uuid: string, name: string, data: Uint8Array = new Uint8Array([1, 2, 3])): void {
	const fileUri = `${FILES_DIR_URI}/${uuid}/${name}`
	const dirUri = `${FILES_DIR_URI}/${uuid}`

	fs.set(dirUri, "dir")
	fs.set(fileUri, data)
}

function writeDirectoryMeta(uuid: string, meta: DirectoryOfflineMeta): void {
	const metaUri = `${DIRECTORIES_DIR_URI}/${uuid}/${uuid}.filenmeta`
	const dirUri = `${DIRECTORIES_DIR_URI}/${uuid}`

	fs.set(dirUri, "dir")
	fs.set(metaUri, new Uint8Array(new TextEncoder().encode(serialize(meta))))
}

function readDirectoryMetaFromDisk(uuid: string): DirectoryOfflineMeta | null {
	const raw = fs.get(`${DIRECTORIES_DIR_URI}/${uuid}/${uuid}.filenmeta`)

	if (!(raw instanceof Uint8Array)) {
		return null
	}

	return deserialize(new TextDecoder().decode(raw)) as DirectoryOfflineMeta
}

const createdInstances: OfflineInstance[] = []

async function createOffline(): Promise<OfflineInstance> {
	const mod = await import("@/features/offline/offline")
	const instance = new (mod.Offline as new () => OfflineInstance)()

	createdInstances.push(instance)

	return instance
}

// A pending trailing index flush would write into the next test's file system.
afterEach(() => {
	for (const instance of createdInstances.splice(0)) {
		instance.dropIndexFlush()
	}
})

describe("Offline", () => {
	beforeEach(() => {
		fs.clear()
		vi.clearAllMocks()
	})

	describe("constructor", () => {
		it("creates the directory structure on construction", async () => {
			await createOffline()

			expect(fs.get(BASE_DIR_URI)).toBe("dir")
			expect(fs.get(FILES_DIR_URI)).toBe("dir")
			expect(fs.get(DIRECTORIES_DIR_URI)).toBe("dir")
		})

		it("does not throw if directories already exist", async () => {
			fs.set(BASE_DIR_URI, "dir")
			fs.set(FILES_DIR_URI, "dir")
			fs.set(DIRECTORIES_DIR_URI, "dir")

			await expect(createOffline()).resolves.toBeDefined()
		})
	})

	describe("atomicWrite", () => {
		it("writes index file atomically (no .tmp files left)", async () => {
			const offline = await createOffline()
			const fileItem = makeFileItem("11111111-1111-1111-1111-111111111111", "photo.jpg")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeFileData("11111111-1111-1111-1111-111111111111", "photo.jpg")
			writeFileMeta("11111111-1111-1111-1111-111111111111", {
				item: fileItem,
				parent
			})

			await offline.updateIndex()

			// Index file should exist
			expect(fs.get(INDEX_FILE_URI)).toBeInstanceOf(Uint8Array)

			// No .tmp files should be left
			const tmpFiles: string[] = []

			for (const key of fs.keys()) {
				if (key.endsWith(".tmp")) {
					tmpFiles.push(key)
				}
			}

			expect(tmpFiles).toHaveLength(0)
		})
	})

	describe("readIndex", () => {
		it("returns empty index when no index file exists", async () => {
			const offline = await createOffline()
			const stored = await offline.isItemStored(makeFileItem("11111111-1111-1111-1111-111111111111", "test.txt"))

			expect(stored).toBe(false)
		})

		it("reads a valid index from disk", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "test.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: {
					[uuid]: { item: fileItem, parent }
				},
				directories: {}
			})

			const offline = await createOffline()
			const stored = await offline.isItemStored(fileItem)

			expect(stored).toBe(true)
		})

		it("recovers from corrupted index file", async () => {
			// Write garbage data to the index file
			fs.set(BASE_DIR_URI, "dir")
			fs.set(FILES_DIR_URI, "dir")
			fs.set(DIRECTORIES_DIR_URI, "dir")
			fs.set(INDEX_FILE_URI, new Uint8Array([0xff, 0xfe, 0x00, 0x01]))

			const offline = await createOffline()

			// Should not throw — should recover gracefully
			const stored = await offline.isItemStored(makeFileItem("11111111-1111-1111-1111-111111111111", "test.txt"))

			expect(stored).toBe(false)

			// Corrupt file should be deleted
			expect(fs.has(INDEX_FILE_URI)).toBe(false)
		})
	})

	describe("isItemStored", () => {
		it("returns true for a stored file", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "doc.pdf")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: { [uuid]: { item: fileItem, parent } },
				directories: {}
			})

			const offline = await createOffline()

			expect(await offline.isItemStored(fileItem)).toBe(true)
		})

		it("returns true for a stored directory", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(uuid, "Photos")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: {},
				directories: { [uuid]: { item: dirItem, parent } }
			})

			const offline = await createOffline()

			expect(await offline.isItemStored(dirItem)).toBe(true)
		})

		it("returns false for an item not in the index", async () => {
			writeIndex({ files: {}, directories: {} })

			const offline = await createOffline()
			const stored = await offline.isItemStored(makeFileItem("99999999-9999-9999-9999-999999999999", "missing.txt"))

			expect(stored).toBe(false)
		})

		it("caches results (second call does not re-read index)", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "cached.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: { [uuid]: { item: fileItem, parent } },
				directories: {}
			})

			const offline = await createOffline()

			expect(await offline.isItemStored(fileItem)).toBe(true)

			// Delete index from disk — cached result should still work
			fs.delete(INDEX_FILE_URI)

			expect(await offline.isItemStored(fileItem)).toBe(true)
		})
	})

	describe("listFiles", () => {
		it("returns empty array when no offline files exist", async () => {
			const offline = await createOffline()
			const files = await offline.listFiles()

			expect(files).toEqual([])
		})

		it("lists stored files from filesystem", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "report.pdf")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeFileData(uuid, "report.pdf")
			writeFileMeta(uuid, { item: fileItem, parent })

			const offline = await createOffline()
			const files = await offline.listFiles()

			expect(files).toHaveLength(1)
			expect(files[0].item.data.uuid).toBe(uuid)
		})

		it("skips directories without valid UUID names", async () => {
			fs.set(`${FILES_DIR_URI}/not-a-uuid`, "dir")
			fs.set(`${FILES_DIR_URI}/not-a-uuid/test.txt`, new Uint8Array([1]))

			const offline = await createOffline()
			const files = await offline.listFiles()

			expect(files).toEqual([])
		})

		it("lists entries whose data file is missing (meta intact) — the sync pass heals the bytes", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "gone.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			// Only write meta, not the data file. The listing is meta-keyed: the entry must still
			// appear so the sync decision flow sees it (remote-alive → redownload heal, remote-gone
			// → removal) instead of the dir being invisible forever.
			writeFileMeta(uuid, { item: fileItem, parent })

			const offline = await createOffline()
			const files = await offline.listFiles()

			expect(files).toHaveLength(1)
			expect(files[0].item.data.uuid).toBe(uuid)
		})

		it("caches results on second call", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "cached-file.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeFileData(uuid, "cached-file.txt")
			writeFileMeta(uuid, { item: fileItem, parent })

			const offline = await createOffline()

			const first = await offline.listFiles()
			const second = await offline.listFiles()

			expect(first).toBe(second) // Same reference
		})

		it("concurrent cold calls share one scan", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"

			writeFileData(uuid, "shared.txt")
			writeFileMeta(uuid, { item: makeFileItem(uuid, "shared.txt"), parent: makeParent("22222222-2222-2222-2222-222222222222") })

			const offline = await createOffline()
			const textSpy = vi.spyOn(File.prototype, "text")

			const [first, second] = await Promise.all([offline.listFiles(), offline.listFiles()])

			expect(first).toBe(second)
			expect(first).toHaveLength(1)
			expect(textSpy).toHaveBeenCalledTimes(1)

			textSpy.mockRestore()
		})

		it("a call after invalidation does not join the in-flight scan", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"

			writeFileData(uuid, "fresh.txt")
			writeFileMeta(uuid, { item: makeFileItem(uuid, "fresh.txt"), parent: makeParent("22222222-2222-2222-2222-222222222222") })

			const offline = await createOffline()
			const textSpy = vi.spyOn(File.prototype, "text")

			const before = offline.listFiles()

			offline.invalidateCaches()

			const after = offline.listFiles()
			const [first, second] = await Promise.all([before, after])

			expect(first).not.toBe(second)
			expect(second).toHaveLength(1)
			expect(textSpy).toHaveBeenCalledTimes(2)

			textSpy.mockRestore()
		})
	})

	describe("updateIndex", () => {
		it("builds index from filesystem and writes it to disk", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "indexed.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeFileData(uuid, "indexed.txt")
			writeFileMeta(uuid, { item: fileItem, parent })

			const offline = await createOffline()

			await offline.updateIndex()

			const index = readIndex()

			expect(index.files[uuid]).toBeDefined()
			expect(index.files[uuid]!.item.data.uuid).toBe(uuid)
		})

		it("invalidates all caches when updating index", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "will-cache.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeFileData(uuid, "will-cache.txt")
			writeFileMeta(uuid, { item: fileItem, parent })

			const offline = await createOffline()

			// Populate list cache
			const firstList = await offline.listFiles()

			expect(firstList).toHaveLength(1)

			// Remove the file from disk
			const fileDir = `${FILES_DIR_URI}/${uuid}`

			for (const key of [...fs.keys()]) {
				if (key.startsWith(fileDir)) {
					fs.delete(key)
				}
			}

			// Update index — should clear caches
			await offline.updateIndex()

			const secondList = await offline.listFiles()

			expect(secondList).toHaveLength(0)
		})
	})

	describe("removeItem", () => {
		it("removes a stored file and updates the index", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "delete-me.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeFileData(uuid, "delete-me.txt")
			writeFileMeta(uuid, { item: fileItem, parent })

			const offline = await createOffline()

			await offline.updateIndex()

			expect(await offline.isItemStored(fileItem)).toBe(true)

			await offline.removeItem(fileItem)

			// File directory should be deleted
			expect(fs.has(`${FILES_DIR_URI}/${uuid}`)).toBe(false)
		})

		it("removes a stored directory and updates the index", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(uuid, "Vacation")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			const dirMeta: DirectoryOfflineMeta = {
				item: dirItem,
				parent,
				entries: {}
			}

			writeDirectoryMeta(uuid, dirMeta)

			const offline = await createOffline()

			await offline.updateIndex()

			await offline.removeItem(dirItem)

			expect(fs.has(`${DIRECTORIES_DIR_URI}/${uuid}`)).toBe(false)
		})

		it("does not throw when removing an item that does not exist", async () => {
			const offline = await createOffline()
			const missingItem = makeFileItem("99999999-9999-9999-9999-999999999999", "ghost.txt")

			await expect(offline.removeItem(missingItem)).resolves.not.toThrow()
		})

		it("calls updateIndex only once even for multiple matching directories", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(uuid, "Photos")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeDirectoryMeta(uuid, {
				item: dirItem,
				parent,
				entries: {}
			})

			const offline = await createOffline()

			await offline.updateIndex()

			// Count how many times the index file is written during removeItem
			let writeCount = 0
			const originalSet = fs.set.bind(fs)

			fs.set = (...args: Parameters<typeof originalSet>) => {
				if (typeof args[0] === "string" && args[0] === INDEX_FILE_URI) {
					writeCount++
				}

				return originalSet(...args)
			}

			await offline.removeItem(dirItem)

			// Should be exactly 1 updateIndex call — atomicWrite writes to INDEX_FILE_URI exactly once
			// (via tmp.move → copy to final destination), not N times from inside Promise.all
			expect(writeCount).toBe(1)

			fs.set = originalSet
		})
	})

	describe("listDirectories", () => {
		it("returns empty result when no offline directories exist", async () => {
			const offline = await createOffline()
			const result = await offline.listDirectories()

			expect(result.files).toEqual([])
			expect(result.directories).toEqual([])
		})

		it("lists top-level directories", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(uuid, "Documents")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeDirectoryMeta(uuid, {
				item: dirItem,
				parent,
				entries: {}
			})

			const offline = await createOffline()
			const result = await offline.listDirectories()

			expect(result.directories).toHaveLength(1)
			expect(result.directories[0].item.data.uuid).toBe(uuid)
		})

		it("caches results for the same parent", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(uuid, "CachedDir")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeDirectoryMeta(uuid, {
				item: dirItem,
				parent,
				entries: {}
			})

			const offline = await createOffline()

			const first = await offline.listDirectories()
			const second = await offline.listDirectories()

			expect(first).toBe(second)
		})
	})

	describe("listDirectoriesRecursive", () => {
		it("returns all directories and files from all stored directory metas", async () => {
			const dirUuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(dirUuid, "Project")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			const subDirItem = makeDirItem("33333333-3333-3333-3333-333333333333", "SubDir")
			const subFileItem = makeFileItem("44444444-4444-4444-4444-444444444444", "readme.md")

			writeDirectoryMeta(dirUuid, {
				item: dirItem,
				parent,
				entries: makeEntries({
					"/SubDir": subDirItem,
					"/SubDir/readme.md": subFileItem
				})
			})

			const offline = await createOffline()
			const result = await offline.listDirectoriesRecursive()

			// Top-level directory + SubDir
			expect(result.directories.length).toBeGreaterThanOrEqual(2)

			// readme.md
			expect(result.files.length).toBeGreaterThanOrEqual(1)
		})

		it("caches results on second call", async () => {
			const offline = await createOffline()

			const first = await offline.listDirectoriesRecursive()
			const second = await offline.listDirectoriesRecursive()

			expect(first).toBe(second)
		})
	})

	describe("itemSize", () => {
		it("returns size for a stored file from the index", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "big.zip")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: { [uuid]: { item: fileItem, parent } },
				directories: {}
			})

			const offline = await createOffline()
			const size = await offline.itemSize(fileItem)

			expect(size.size).toBe(100)
			expect(size.files).toBe(1)
			expect(size.dirs).toBe(0)
		})

		// A zero-byte file (size 0n) must count as one file while reporting size 0.
		// Number(0n) === 0, which is falsy, but the aggregation is a sum — not a truthiness
		// check — so the result is {size: 0, files: 1, dirs: 0}.
		it("returns size 0 with files count 1 for a stored zero-byte file", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "empty.bin", 0n)
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: { [uuid]: { item: fileItem, parent } },
				directories: {}
			})

			const offline = await createOffline()
			const size = await offline.itemSize(fileItem)

			// size is 0 (Number(0n) === 0) but the file IS counted
			expect(size.size).toBe(0)
			expect(size.files).toBe(1)
			expect(size.dirs).toBe(0)
		})

		it("returns zero for a file not in the index", async () => {
			writeIndex({ files: {}, directories: {} })

			const offline = await createOffline()
			const size = await offline.itemSize(makeFileItem("99999999-9999-9999-9999-999999999999", "missing.txt"))

			expect(size).toEqual({ size: 0, files: 0, dirs: 0 })
		})

		it("returns aggregated size for a stored directory", async () => {
			const dirUuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(dirUuid, "Archive")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			const file1 = makeFileItem("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "a.txt")

			;(file1 as { data: { decryptedMeta: { size: bigint } } }).data.decryptedMeta.size = 500n

			const file2 = makeFileItem("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "b.txt")

			;(file2 as { data: { decryptedMeta: { size: bigint } } }).data.decryptedMeta.size = 300n

			const subDir = makeDirItem("cccccccc-cccc-cccc-cccc-cccccccccccc", "SubDir")

			writeDirectoryMeta(dirUuid, {
				item: dirItem,
				parent,
				entries: makeEntries({
					"/a.txt": file1,
					"/SubDir": subDir,
					"/SubDir/b.txt": file2
				})
			})

			const offline = await createOffline()
			const size = await offline.itemSize(dirItem)

			expect(size.size).toBe(800)
			expect(size.files).toBe(2)
			expect(size.dirs).toBe(1)
		})

		it("returns zero for a directory not stored", async () => {
			const offline = await createOffline()
			const size = await offline.itemSize(makeDirItem("99999999-9999-9999-9999-999999999999", "missing"))

			expect(size).toEqual({ size: 0, files: 0, dirs: 0 })
		})

		it("caches size results", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "cached-size.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: { [uuid]: { item: fileItem, parent } },
				directories: {}
			})

			const offline = await createOffline()

			const first = await offline.itemSize(fileItem)

			// Modify index on disk — cached result should still be the same
			fs.delete(INDEX_FILE_URI)

			const second = await offline.itemSize(fileItem)

			expect(first).toBe(second) // Same reference
		})
	})

	describe("getLocalFile", () => {
		it("returns the local file for a stored file", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "local.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: { [uuid]: { item: fileItem, parent } },
				directories: {}
			})

			writeFileData(uuid, "local.txt")

			const offline = await createOffline()
			const file = await offline.getLocalFile(fileItem)

			expect(file).not.toBeNull()
			expect(file?.uri).toContain(uuid)
		})

		it("returns null for a file not stored offline", async () => {
			writeIndex({ files: {}, directories: {} })

			const offline = await createOffline()
			const file = await offline.getLocalFile(makeFileItem("99999999-9999-9999-9999-999999999999", "missing.txt"))

			expect(file).toBeNull()
		})

		it("returns null for a directory item", async () => {
			const offline = await createOffline()
			const file = await offline.getLocalFile(makeDirItem("11111111-1111-1111-1111-111111111111", "not-a-file"))

			expect(file).toBeNull()
		})

		it("finds a file inside a stored directory", async () => {
			const dirUuid = "11111111-1111-1111-1111-111111111111"
			const fileUuid = "22222222-2222-2222-2222-222222222222"
			const dirItem = makeDirItem(dirUuid, "Project")
			const fileItem = makeFileItem(fileUuid, "readme.md")
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			writeIndex({
				files: { [fileUuid]: { item: fileItem, parent } },
				directories: { [dirUuid]: { item: dirItem, parent } }
			})

			writeDirectoryMeta(dirUuid, {
				item: dirItem,
				parent,
				entries: makeEntries({
					"/readme.md": fileItem
				})
			})

			// Write the actual file inside the directory structure
			const filePath = `${DIRECTORIES_DIR_URI}/${dirUuid}/readme.md`

			fs.set(`${DIRECTORIES_DIR_URI}/${dirUuid}`, "dir")
			fs.set(filePath, new Uint8Array([1, 2, 3]))

			const offline = await createOffline()
			const file = await offline.getLocalFile(fileItem)

			expect(file).not.toBeNull()
			expect(file?.uri).toContain(dirUuid)
		})

		it("caches the result on subsequent calls", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "cached.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: { [uuid]: { item: fileItem, parent } },
				directories: {}
			})

			writeFileData(uuid, "cached.txt")

			const offline = await createOffline()

			const first = await offline.getLocalFile(fileItem)
			const second = await offline.getLocalFile(fileItem)

			expect(first).toBe(second)
		})
	})

	describe("ensureDirectories optimization", () => {
		it("only checks filesystem once after construction", async () => {
			const offline = await createOffline()

			// Delete directories from disk
			fs.delete(BASE_DIR_URI)
			fs.delete(FILES_DIR_URI)
			fs.delete(DIRECTORIES_DIR_URI)

			// Calling isItemStored should use cached flag and not recreate dirs
			writeIndex({ files: {}, directories: {} })

			const stored = await offline.isItemStored(makeFileItem("11111111-1111-1111-1111-111111111111", "test.txt"))

			expect(stored).toBe(false)

			// Directories should NOT be recreated (flag says they're ensured)
			expect(fs.has(BASE_DIR_URI)).toBe(false)
		})

		it("re-checks after invalidateCaches (via updateIndex)", async () => {
			const offline = await createOffline()

			// Delete directories
			fs.delete(BASE_DIR_URI)
			fs.delete(FILES_DIR_URI)
			fs.delete(DIRECTORIES_DIR_URI)

			// updateIndex calls invalidateCaches which resets the flag
			await offline.updateIndex()

			// Directories should be recreated
			expect(fs.get(BASE_DIR_URI)).toBe("dir")
			expect(fs.get(FILES_DIR_URI)).toBe("dir")
			expect(fs.get(DIRECTORIES_DIR_URI)).toBe("dir")
		})
	})

	describe("readDirectoryMeta", () => {
		it("caches directory meta across multiple method calls", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(uuid, "Shared")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeDirectoryMeta(uuid, {
				item: dirItem,
				parent,
				entries: makeEntries({
					"/file.txt": makeFileItem("33333333-3333-3333-3333-333333333333", "file.txt")
				})
			})

			const offline = await createOffline()

			// First call populates cache
			const result1 = await offline.listDirectories()

			// Corrupt the meta file on disk — cached value should still be used
			fs.set(`${DIRECTORIES_DIR_URI}/${uuid}/${uuid}.filenmeta`, new Uint8Array([0xff]))

			const result2 = await offline.listDirectories()

			expect(result1.directories).toHaveLength(1)
			expect(result2.directories).toHaveLength(1)
		})

		it("concurrent cold readers parse each tree meta once", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"

			writeDirectoryMeta(uuid, {
				item: makeDirItem(uuid, "Shared"),
				parent: makeParent("22222222-2222-2222-2222-222222222222"),
				entries: makeEntries({
					"/file.txt": makeFileItem("33333333-3333-3333-3333-333333333333", "file.txt")
				})
			})

			const offline = await createOffline()
			const textSpy = vi.spyOn(File.prototype, "text")

			const [a, b, c, index] = await Promise.all([
				offline.readDirectoryMeta(uuid),
				offline.readDirectoryMeta(uuid),
				offline.listDirectories(),
				offline.buildUuidToTopLevelIndex()
			])

			expect(a).not.toBeNull()
			expect(a).toBe(b)
			expect(c.directories).toHaveLength(1)
			expect(index.get("33333333-3333-3333-3333-333333333333")).toBe(uuid)
			expect(await offline.buildUuidToTopLevelIndex()).toBe(index)
			expect(textSpy).toHaveBeenCalledTimes(1)

			textSpy.mockRestore()
		})

		it("a null (missing) meta is not cached after a shared read settles", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const offline = await createOffline()

			const [a, b] = await Promise.all([offline.readDirectoryMeta(uuid), offline.readDirectoryMeta(uuid)])

			expect(a).toBeNull()
			expect(b).toBeNull()

			writeDirectoryMeta(uuid, {
				item: makeDirItem(uuid, "Late"),
				parent: makeParent("22222222-2222-2222-2222-222222222222"),
				entries: makeEntries({})
			})

			expect(await offline.readDirectoryMeta(uuid)).not.toBeNull()
		})
	})

	describe("buildUuidToTopLevelIndex", () => {
		it("maps nested entry UUIDs to their top-level directory", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111"
			const nestedFileUuid = "22222222-2222-2222-2222-222222222222"
			const nestedDirUuid = "33333333-3333-3333-3333-333333333333"
			const topDirItem = makeDirItem(topUuid, "Root")
			const parent = makeParent("44444444-4444-4444-4444-444444444444")

			writeDirectoryMeta(topUuid, {
				item: topDirItem,
				parent,
				entries: makeEntries({
					"/sub": makeDirItem(nestedDirUuid, "sub"),
					"/sub/file.txt": makeFileItem(nestedFileUuid, "file.txt")
				})
			})

			const offline = await createOffline()

			// getLocalFile internally uses buildUuidToTopLevelIndex
			// If the nested file UUID resolves to the correct top-level, it works
			const fileItem = makeFileItem(nestedFileUuid, "file.txt")

			writeIndex({
				files: { [nestedFileUuid]: { item: fileItem, parent } },
				directories: { [topUuid]: { item: topDirItem, parent } }
			})

			// Write the actual nested file
			fs.set(`${DIRECTORIES_DIR_URI}/${topUuid}/sub`, "dir")
			fs.set(`${DIRECTORIES_DIR_URI}/${topUuid}/sub/file.txt`, new Uint8Array([1]))

			const file = await offline.getLocalFile(fileItem)

			expect(file).not.toBeNull()
			expect(file?.uri).toContain(topUuid)
		})
	})

	describe("storeFile", () => {
		it("downloads the file, writes meta, and updates the index", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "download.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			// Mock download to write data to the destination file
			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }) => {
				if (destination instanceof File) {
					destination.writeSync(new Uint8Array([10, 20, 30]))
				}

				return { files: [], directories: [] }
			})

			const offline = await createOffline()

			await expect(offline.storeFile({ file: fileItem, parent })).resolves.toBe(true)

			// Data file should exist
			expect(fs.get(`${FILES_DIR_URI}/${uuid}/download.txt`)).toBeInstanceOf(Uint8Array)

			// Meta file should exist
			expect(fs.get(`${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`)).toBeInstanceOf(Uint8Array)

			// Index should contain the file
			expect(fs.get(INDEX_FILE_URI)).toBeInstanceOf(Uint8Array)
			const index = deserialize(new TextDecoder().decode(fs.get(INDEX_FILE_URI) as Uint8Array)) as Index

			expect(index.files[uuid]).toBeDefined()
		})

		it("passes background: false to transfers.download when background is omitted", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "bg-false.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }) => {
				if (destination instanceof File) {
					destination.writeSync(new Uint8Array([1]))
				}

				return { files: [], directories: [] }
			})

			const offline = await createOffline()

			await offline.storeFile({ file: fileItem, parent })

			expect(transfers.download).toHaveBeenCalledWith(expect.objectContaining({ background: false }))
		})

		it("passes background: true to transfers.download when background is true", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "bg-true.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }) => {
				if (destination instanceof File) {
					destination.writeSync(new Uint8Array([1]))
				}

				return { files: [], directories: [] }
			})

			const offline = await createOffline()

			await offline.storeFile({ file: fileItem, parent, background: true })

			expect(transfers.download).toHaveBeenCalledWith(expect.objectContaining({ background: true }))
		})

		it("throws if item is not a file type", async () => {
			const offline = await createOffline()
			const dirItem = makeDirItem("11111111-1111-1111-1111-111111111111", "not-a-file")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			await expect(offline.storeFile({ file: dirItem, parent })).rejects.toThrow("Item not of type file")
		})

		it("throws if decryptedMeta is missing", async () => {
			const offline = await createOffline()
			const fileItem = {
				type: "file",
				data: {
					uuid: "11111111-1111-1111-1111-111111111111",
					decryptedMeta: null,
					undecryptable: false
				}
			} as unknown as DriveItem
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			await expect(offline.storeFile({ file: fileItem, parent })).rejects.toThrow("File missing decrypted meta")
		})

		it("skips download if file is already stored", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "already.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			// Pre-populate index so isItemStored returns true
			writeIndex({
				files: { [uuid]: { item: fileItem, parent } },
				directories: {}
			})

			const offline = await createOffline()

			// Already stored counts as stored — the guard short-circuits with true.
			await expect(offline.storeFile({ file: fileItem, parent })).resolves.toBe(true)

			// Download should not have been called
			expect(transfers.download).not.toHaveBeenCalled()
		})

		it("cleans up on download failure", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "fail.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			vi.mocked(transfers.download).mockRejectedValueOnce(new Error("Network error"))

			const offline = await createOffline()

			await expect(offline.storeFile({ file: fileItem, parent })).rejects.toThrow("Network error")

			// Parent directory should be cleaned up
			expect(fs.has(`${FILES_DIR_URI}/${uuid}`)).toBe(false)
		})

		it("respects skipIndexUpdate option", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "no-index.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }) => {
				if (destination instanceof File) {
					destination.writeSync(new Uint8Array([1]))
				}

				return { files: [], directories: [] }
			})

			const offline = await createOffline()

			await expect(offline.storeFile({ file: fileItem, parent, skipIndexUpdate: true })).resolves.toBe(true)

			// Meta file should exist (store completed)
			expect(fs.get(`${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`)).toBeInstanceOf(Uint8Array)

			// Index should NOT have been written
			expect(fs.has(INDEX_FILE_URI)).toBe(false)
		})

		it("resolves false on an aborted download (null result) — no meta, no index, no residue dir", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "aborted.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			// transfers.download resolves null on abort (pause/cancel) without throwing.
			vi.mocked(transfers.download).mockResolvedValueOnce(null as any)

			const offline = await createOffline()

			await expect(offline.storeFile({ file: fileItem, parent })).resolves.toBe(false)

			// Nothing committed: no meta, no index — and no empty meta-less files/{uuid}/ residue
			// (callers like the sync version adoption rely on false ⟹ old copy must be kept).
			expect(fs.has(`${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`)).toBe(false)
			expect(fs.has(`${FILES_DIR_URI}/${uuid}`)).toBe(false)
			expect(fs.has(INDEX_FILE_URI)).toBe(false)
		})

		// Regression: two concurrent storeFile calls for the same UUID must not race.
		// Without per-UUID serialization, both pass the cold-cache isItemStored guard, both reach the
		// destructive `dataFile.parentDirectory.delete()`, and call B wipes call A's in-flight download
		// target mid-transfer. The per-UUID lock serializes them: the download runs exactly once and the
		// second call short-circuits (already stored) instead of deleting the first's directory.
		it("serializes two concurrent storeFile calls for the same UUID (no in-flight wipe)", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "race.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")
			const dataDirUri = `${FILES_DIR_URI}/${uuid}`

			let releaseFirstDownload!: () => void
			const firstDownloadGate = new Promise<void>(resolve => {
				releaseFirstDownload = resolve
			})

			let downloadStarted!: () => void
			const firstDownloadStarted = new Promise<void>(resolve => {
				downloadStarted = resolve
			})

			vi.mocked(transfers.download).mockImplementation(async ({ destination }) => {
				// First (and, with the fix, only) download blocks until released so we can probe
				// the in-flight directory state from a second concurrent call.
				downloadStarted()

				await firstDownloadGate

				if (destination instanceof File) {
					destination.writeSync(new Uint8Array([1, 2, 3]))
				}

				return { files: [], directories: [] }
			})

			const offline = await createOffline()

			const first = offline.storeFile({ file: fileItem, parent })

			// Wait until the first download is in flight (lock + directory created, transfer awaiting gate).
			await firstDownloadStarted

			// Start the second concurrent call for the same UUID. It must block on the per-UUID lock
			// rather than entering the body and deleting the first call's in-flight directory.
			const second = offline.storeFile({ file: fileItem, parent })

			// Give the second call a chance to (wrongly) run its destructive delete if unserialized.
			await Promise.resolve()
			await Promise.resolve()

			// The first call's in-flight directory must still be present (not wiped by the second call).
			expect(fs.get(dataDirUri)).toBe("dir")

			// Release the first download and let both settle. Both report stored: the first did the
			// work, the second short-circuited on the already-stored guard.
			releaseFirstDownload()

			await expect(Promise.all([first, second])).resolves.toEqual([true, true])

			// Download ran exactly once — the second call saw the item stored and skipped.
			expect(transfers.download).toHaveBeenCalledTimes(1)

			// Final state is intact: data + meta written once.
			expect(fs.get(`${dataDirUri}/race.txt`)).toBeInstanceOf(Uint8Array)
			expect(fs.get(`${dataDirUri}/${uuid}.filenmeta`)).toBeInstanceOf(Uint8Array)
		})
	})

	describe("storeDirectory", () => {
		it("downloads the directory, builds uuid-keyed entries from the listing, writes meta, and updates the index", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const readmeUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
			const mainUuid = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
			const srcUuid = "cccccccc-cccc-cccc-cccc-cccccccccccc"
			const dirItem = makeDirItem(uuid, "Project")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")
			const dataDirectoryUri = `${DIRECTORIES_DIR_URI}/${uuid}`

			// Entries come from the remote LISTING (raw root-relative paths, no leading slash from the SDK).
			mockListing({
				files: [makeListingFile(readmeUuid, "readme.md", "readme.md", 2n), makeListingFile(mainUuid, "src/main.ts", "main.ts", 2n)],
				dirs: [makeListingDir(srcUuid, "src", "src")]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				// Simulate the in-place download writing the missing entries into the live dir.
				const destUri = destination instanceof File ? destination.uri : destination.uri

				fs.set(`${destUri}/readme.md`, new Uint8Array([1, 2]))
				fs.set(`${destUri}/src`, "dir")
				fs.set(`${destUri}/src/main.ts`, new Uint8Array([3, 4]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const offline = await createOffline()

			await offline.storeDirectory({ directory: dirItem, parent })

			// Meta file should exist
			const metaUri = `${dataDirectoryUri}/${uuid}.filenmeta`

			expect(fs.get(metaUri)).toBeInstanceOf(Uint8Array)

			// Entries are uuid-keyed with raw root-relative paths (leading "/").
			const meta = deserialize(new TextDecoder().decode(fs.get(metaUri) as Uint8Array)) as DirectoryOfflineMeta

			expect(Object.keys(meta.entries).sort()).toEqual([readmeUuid, mainUuid, srcUuid].sort())
			expect(meta.entries[readmeUuid]?.path).toBe("/readme.md")
			expect(meta.entries[readmeUuid]?.item.data.uuid).toBe(readmeUuid)
			expect(meta.entries[mainUuid]?.path).toBe("/src/main.ts")
			expect(meta.entries[srcUuid]?.path).toBe("/src")

			// Index should be updated
			expect(fs.get(INDEX_FILE_URI)).toBeInstanceOf(Uint8Array)
		})

		// Fix: a degraded listing (permanent scan error) must not make the initial store fail
		// forever — the pass commits the union (= the listing, on a first store) and SUCCEEDS.
		it("succeeds without throwing when the initial store's listing is degraded — meta committed from the listing", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
			const dirItem = makeDirItem(uuid, "Degraded")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")
			const dataDirectoryUri = `${DIRECTORIES_DIR_URI}/${uuid}`

			mockDegradedListing({
				files: [makeListingFile(fileUuid, "a.txt", "a.txt", 2n)]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				fs.set(`${(destination as { uri: string }).uri}/a.txt`, new Uint8Array([1, 2]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const offline = await createOffline()

			// Resolves (no throw) and RETURNS the degraded markers so the caller can surface them.
			const storeErrors = await offline.storeDirectory({ directory: dirItem, parent })

			expect(storeErrors).toHaveLength(1)
			expect(storeErrors[0]?.degraded).toBe(true)

			const metaUri = `${dataDirectoryUri}/${uuid}.filenmeta`

			expect(fs.get(metaUri)).toBeInstanceOf(Uint8Array)

			const meta = deserialize(new TextDecoder().decode(fs.get(metaUri) as Uint8Array)) as DirectoryOfflineMeta

			expect(meta.entries[fileUuid]?.path).toBe("/a.txt")
			expect(fs.has(`${dataDirectoryUri}/a.txt`)).toBe(true)
		})

		it("throws if item is not a directory type", async () => {
			const offline = await createOffline()
			const fileItem = makeFileItem("11111111-1111-1111-1111-111111111111", "not-a-dir.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			await expect(offline.storeDirectory({ directory: fileItem, parent })).rejects.toThrow("Item not of type directory")
		})

		it("throws if decryptedMeta is missing", async () => {
			const offline = await createOffline()
			const dirItem = {
				type: "directory",
				data: {
					uuid: "11111111-1111-1111-1111-111111111111",
					decryptedMeta: null,
					undecryptable: false
				}
			} as unknown as DriveItem
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			await expect(offline.storeDirectory({ directory: dirItem, parent })).rejects.toThrow("Directory missing decrypted meta")
		})

		it("skips download if directory is already stored", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(uuid, "Already")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: {},
				directories: { [uuid]: { item: dirItem, parent } }
			})

			const offline = await createOffline()

			await offline.storeDirectory({ directory: dirItem, parent })

			expect(transfers.download).not.toHaveBeenCalled()
		})

		it("cleans up on download failure", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(uuid, "FailDir")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			// One missing remote entry so the initial store actually attempts the download.
			mockListing({
				files: [makeListingFile("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "a.txt", "a.txt", 1n)]
			})

			vi.mocked(transfers.download).mockRejectedValueOnce(new Error("Disk full"))

			const offline = await createOffline()

			await expect(offline.storeDirectory({ directory: dirItem, parent })).rejects.toThrow("Disk full")

			// Data directory should be cleaned up
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${uuid}`)).toBe(false)
		})

		it("throws and cleans up when the download reports per-entry errors (initial store)", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
			const dirItem = makeDirItem(uuid, "EntryErrors")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			mockListing({
				files: [makeListingFile(fileUuid, "broken.txt", "broken.txt", 3n)]
			})

			// The directory download resolves but surfaces a per-entry failure — the offline layer
			// must treat that as the failure signal (no meta, no index, partial tree deleted).
			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				return {
					files: [],
					directories: [],
					errors: [
						{
							error: { message: () => "Entry download failed", kind: () => "IO" },
							path: `${(destination as { uri: string }).uri.replace(/^file:\/+/, "/")}/broken.txt`,
							item: {}
						}
					]
				}
			})

			const offline = await createOffline()

			await expect(offline.storeDirectory({ directory: dirItem, parent })).rejects.toThrow("Entry download failed")

			expect(fs.has(`${DIRECTORIES_DIR_URI}/${uuid}`)).toBe(false)
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${uuid}/${uuid}.filenmeta`)).toBe(false)
		})

		it("throws and cleans up when a downloaded entry fails verification (initial store)", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
			const dirItem = makeDirItem(uuid, "VerifyFail")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			mockListing({
				files: [makeListingFile(fileUuid, "ghost.txt", "ghost.txt", 3n)]
			})

			// Download "succeeds" without errors but never materializes the file on disk.
			vi.mocked(transfers.download).mockImplementationOnce(async (): Promise<any> => {
				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const offline = await createOffline()

			await expect(offline.storeDirectory({ directory: dirItem, parent })).rejects.toThrow("Missing on disk after sync")

			expect(fs.has(`${DIRECTORIES_DIR_URI}/${uuid}`)).toBe(false)
		})

		// Meta sizes are client-supplied and can drift from the actual remote content (e.g. a
		// crashed upload left fewer chunks than the meta claims). The SDK downloads what exists and
		// reports success — such files must COMMIT (recording the delivered size) with a degraded
		// warning instead of failing the whole tree forever.
		it("commits a size-drifted file with a recorded diskSize and a degraded warning (initial store)", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
			const dirItem = makeDirItem(uuid, "Drifted")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			// Meta claims 10 bytes; the SDK delivers 4 (everything the server has).
			mockListing({
				files: [makeListingFile(fileUuid, "short.exe", "short.exe", 10n)]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				fs.set(`${(destination as { uri: string }).uri}/short.exe`, new Uint8Array([1, 2, 3, 4]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const offline = await createOffline()
			const errors = await offline.storeDirectory({ directory: dirItem, parent })

			// Store succeeded — degraded warning only, no throw, tree committed.
			expect(errors).toHaveLength(1)
			expect(errors[0]?.degraded).toBe(true)
			expect(errors[0]?.message).toContain("size mismatch")

			const meta = readDirectoryMetaFromDisk(uuid)

			expect(meta?.entries?.[fileUuid]?.diskSize).toBe(4)
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${uuid}/short.exe`)).toBe(true)
		})

		// The recorded delivered size must BLESS the bytes on later thorough passes: no re-download,
		// no repeated warning — the loop the record exists to break.
		it("does not re-download or re-warn a recorded size-drifted file on a thorough reconcile", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
			const dirItem = makeDirItem(uuid, "Drifted")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")
			const fileItem = makeFileItem(fileUuid, "short.exe", 10n)

			writeDirectoryMeta(uuid, {
				item: dirItem,
				parent,
				entries: {
					[fileUuid]: {
						item: fileItem,
						path: "/short.exe",
						diskSize: 4
					}
				}
			})
			fs.set(`${DIRECTORIES_DIR_URI}/${uuid}/short.exe`, new Uint8Array([1, 2, 3, 4]))

			mockListing({
				files: [makeListingFile(fileUuid, "short.exe", "short.exe", 10n)]
			})

			const offline = await createOffline()
			const errors = await offline.reconcileTree({ directory: dirItem, parent, thorough: true })

			expect(errors).toHaveLength(0)
			expect(transfers.download).not.toHaveBeenCalled()

			const meta = readDirectoryMetaFromDisk(uuid)

			expect(meta?.entries?.[fileUuid]?.diskSize).toBe(4)
		})

		// Regression: two concurrent storeDirectory calls for the same uuid both pass the read-only
		// guards (they run before the locks); call A commits a full tree; call B then enters the lock
		// and fails. B must NOT delete A's committed tree — the failure is surfaced by throwing, with
		// zero deletions.
		it("surfaces the failure WITHOUT deleting when an initial store fails over an existing committed meta", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
			const dirItem = makeDirItem(uuid, "Committed")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")
			const fileItem = makeFileItem(fileUuid, "a.txt", 1n)

			// A concurrent call already committed this tree (readable meta + healthy bytes on disk) —
			// but the index is cold, so this call passed the isItemStored guard before the lock.
			writeDirectoryMeta(uuid, {
				item: dirItem,
				parent,
				entries: makeEntries({ "/a.txt": fileItem })
			})
			fs.set(`${DIRECTORIES_DIR_URI}/${uuid}/a.txt`, new Uint8Array([1]))

			const metaBefore = fs.get(`${DIRECTORIES_DIR_URI}/${uuid}/${uuid}.filenmeta`)

			// This pass fails: the listing reports a new entry whose download rejects.
			mockListing({
				files: [
					makeListingFile(fileUuid, "a.txt", "a.txt", 1n),
					makeListingFile("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "b.txt", "b.txt", 1n)
				]
			})

			vi.mocked(transfers.download).mockRejectedValueOnce(new Error("Network error"))

			const offline = await createOffline()

			await expect(offline.storeDirectory({ directory: dirItem, parent, skipIndexUpdate: true })).rejects.toThrow("Network error")

			// The committed tree and its meta survive — only the error is surfaced.
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${uuid}`)).toBe(true)
			expect(fs.get(`${DIRECTORIES_DIR_URI}/${uuid}/${uuid}.filenmeta`)).toBe(metaBefore)
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${uuid}/a.txt`)).toBe(true)
		})

		it("skips linked directories in entries", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(uuid, "WithLinked")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")
			const dataDirectoryUri = `${DIRECTORIES_DIR_URI}/${uuid}`

			mockListing({
				dirs: [
					{
						dir: { tag: NonRootDir_Tags.Linked, inner: [{ uuid: "linked-uuid" }] },
						path: "linked"
					}
				]
			})

			const offline = await createOffline()

			await offline.storeDirectory({ directory: dirItem, parent })

			const metaUri = `${dataDirectoryUri}/${uuid}.filenmeta`
			const meta = deserialize(new TextDecoder().decode(fs.get(metaUri) as Uint8Array)) as DirectoryOfflineMeta

			// Linked directory should be excluded from entries — and with nothing to fetch, the
			// download must not run at all.
			expect(Object.keys(meta.entries)).toHaveLength(0)
			expect(transfers.download).not.toHaveBeenCalled()
		})
	})

	describe("listDirectories with parent", () => {
		it("lists direct children of a stored directory", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111"
			const subDirUuid = "22222222-2222-2222-2222-222222222222"
			const fileUuid = "33333333-3333-3333-3333-333333333333"
			const deepFileUuid = "44444444-4444-4444-4444-444444444444"
			const topDirItem = makeDirItem(topUuid, "Root")
			const parent = makeParent("55555555-5555-5555-5555-555555555555")

			writeDirectoryMeta(topUuid, {
				item: topDirItem,
				parent,
				entries: makeEntries({
					"/docs": makeDirItem(subDirUuid, "docs"),
					"/readme.md": makeFileItem(fileUuid, "readme.md"),
					"/docs/deep.txt": makeFileItem(deepFileUuid, "deep.txt")
				})
			})

			const offline = await createOffline()

			// List children of the top-level directory
			const topParent = new AnyDirWithContext.Normal(new AnyNormalDir.Dir({ uuid: topUuid } as unknown as Dir))
			const result = await offline.listDirectories(topParent)

			// Should contain the direct children: /docs (dir) and /readme.md (file)
			expect(result.directories).toHaveLength(1)
			expect(result.directories[0].item.data.uuid).toBe(subDirUuid)
			expect(result.files).toHaveLength(1)
			expect(result.files[0].item.data.uuid).toBe(fileUuid)
		})

		it("does not include grandchildren", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111"
			const subDirUuid = "22222222-2222-2222-2222-222222222222"
			const deepFileUuid = "33333333-3333-3333-3333-333333333333"
			const topDirItem = makeDirItem(topUuid, "Root")
			const parent = makeParent("55555555-5555-5555-5555-555555555555")

			writeDirectoryMeta(topUuid, {
				item: topDirItem,
				parent,
				entries: makeEntries({
					"/sub": makeDirItem(subDirUuid, "sub"),
					"/sub/nested.txt": makeFileItem(deepFileUuid, "nested.txt")
				})
			})

			const offline = await createOffline()

			// List children of the top-level
			const topParent = new AnyDirWithContext.Normal(new AnyNormalDir.Dir({ uuid: topUuid } as unknown as Dir))
			const result = await offline.listDirectories(topParent)

			// Only /sub should appear, not /sub/nested.txt
			expect(result.directories).toHaveLength(1)
			expect(result.files).toHaveLength(0)
		})

		it("lists contents of a subdirectory", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111"
			const subDirUuid = "22222222-2222-2222-2222-222222222222"
			const fileInSubUuid = "33333333-3333-3333-3333-333333333333"
			const topDirItem = makeDirItem(topUuid, "Root")
			const parent = makeParent("55555555-5555-5555-5555-555555555555")

			writeDirectoryMeta(topUuid, {
				item: topDirItem,
				parent,
				entries: makeEntries({
					"/sub": makeDirItem(subDirUuid, "sub"),
					"/sub/file.txt": makeFileItem(fileInSubUuid, "file.txt")
				})
			})

			const offline = await createOffline()

			// List children of /sub
			const subParent = new AnyDirWithContext.Normal(new AnyNormalDir.Dir({ uuid: subDirUuid } as unknown as Dir))
			const result = await offline.listDirectories(subParent)

			expect(result.files).toHaveLength(1)
			expect(result.files[0].item.data.uuid).toBe(fileInSubUuid)
			expect(result.directories).toHaveLength(0)
		})

		it("returns empty for unknown parent", async () => {
			const offline = await createOffline()
			const unknownParent = new AnyDirWithContext.Normal(
				new AnyNormalDir.Dir({ uuid: "99999999-9999-9999-9999-999999999999" } as unknown as Dir)
			)
			const result = await offline.listDirectories(unknownParent)

			expect(result.files).toHaveLength(0)
			expect(result.directories).toHaveLength(0)
		})
	})

	describe("listDirectories with { kind: 'uuid' } parent", () => {
		it("returns the same children as the context-wrapped parent for the same uuid", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111"
			const subDirUuid = "22222222-2222-2222-2222-222222222222"
			const fileUuid = "33333333-3333-3333-3333-333333333333"

			writeDirectoryMeta(topUuid, {
				item: makeDirItem(topUuid, "Root"),
				parent: makeParent("55555555-5555-5555-5555-555555555555"),
				entries: makeEntries({
					"/docs": makeDirItem(subDirUuid, "docs"),
					"/readme.md": makeFileItem(fileUuid, "readme.md")
				})
			})

			const offline = await createOffline()

			// Same uuid, two parent shapes: the deserialized SDK context vs the bare-uuid reference.
			// Distinct cache keys (dir:… vs uuid:…) so both compute independently and must agree.
			const topParent = new AnyDirWithContext.Normal(new AnyNormalDir.Dir({ uuid: topUuid } as unknown as Dir))
			const viaContext = await offline.listDirectories(topParent)
			const viaUuid = await offline.listDirectories({ kind: "uuid", uuid: topUuid })

			expect(viaUuid.directories.map((d: { item: DriveItem }) => d.item.data.uuid)).toEqual(
				viaContext.directories.map((d: { item: DriveItem }) => d.item.data.uuid)
			)
			expect(viaUuid.files.map((f: { item: DriveItem }) => f.item.data.uuid)).toEqual(
				viaContext.files.map((f: { item: DriveItem }) => f.item.data.uuid)
			)
			expect(viaUuid.directories[0].item.data.uuid).toBe(subDirUuid)
			expect(viaUuid.files[0].item.data.uuid).toBe(fileUuid)
		})

		it("resolves a nested subdirectory by bare uuid", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111"
			const subDirUuid = "22222222-2222-2222-2222-222222222222"
			const fileInSubUuid = "33333333-3333-3333-3333-333333333333"

			writeDirectoryMeta(topUuid, {
				item: makeDirItem(topUuid, "Root"),
				parent: makeParent("55555555-5555-5555-5555-555555555555"),
				entries: makeEntries({
					"/sub": makeDirItem(subDirUuid, "sub"),
					"/sub/file.txt": makeFileItem(fileInSubUuid, "file.txt")
				})
			})

			const offline = await createOffline()
			const result = await offline.listDirectories({ kind: "uuid", uuid: subDirUuid })

			expect(result.files).toHaveLength(1)
			expect(result.files[0].item.data.uuid).toBe(fileInSubUuid)
			expect(result.directories).toHaveLength(0)
		})

		it("returns empty for an unknown bare uuid", async () => {
			const offline = await createOffline()
			const result = await offline.listDirectories({ kind: "uuid", uuid: "99999999-9999-9999-9999-999999999999" })

			expect(result.files).toHaveLength(0)
			expect(result.directories).toHaveLength(0)
		})
	})

	describe("hasIndexedDirectory", () => {
		it("returns true for a stored top-level directory (even when empty)", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111"

			writeDirectoryMeta(topUuid, {
				item: makeDirItem(topUuid, "Root"),
				parent: makeParent("55555555-5555-5555-5555-555555555555"),
				entries: makeEntries({})
			})

			const offline = await createOffline()

			expect(await offline.hasIndexedDirectory(topUuid)).toBe(true)
		})

		it("returns true for a nested stored directory", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111"
			const subDirUuid = "22222222-2222-2222-2222-222222222222"

			writeDirectoryMeta(topUuid, {
				item: makeDirItem(topUuid, "Root"),
				parent: makeParent("55555555-5555-5555-5555-555555555555"),
				entries: makeEntries({
					"/sub": makeDirItem(subDirUuid, "sub")
				})
			})

			const offline = await createOffline()

			expect(await offline.hasIndexedDirectory(subDirUuid)).toBe(true)
		})

		it("returns false for an unknown uuid", async () => {
			const offline = await createOffline()

			expect(await offline.hasIndexedDirectory("99999999-9999-9999-9999-999999999999")).toBe(false)
		})
	})

	describe("readDirectoryMeta error recovery", () => {
		it("returns null when meta file is corrupted", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"

			// Write a corrupt meta file
			fs.set(`${DIRECTORIES_DIR_URI}/${uuid}`, "dir")
			fs.set(`${DIRECTORIES_DIR_URI}/${uuid}/${uuid}.filenmeta`, new Uint8Array([0xff, 0xfe, 0x00]))

			const offline = await createOffline()
			const result = await offline.listDirectories()

			// Corrupt directory should not appear in the listing
			expect(result.directories).toHaveLength(0)
		})

		// Regression: after the old sync() rename branch wrote {item, parent} only,
		// readDirectoryMeta would happily return this entries-less object, causing
		// Object.values(meta.entries) to throw in clearAll and for...in undefined to silently
		// skip all nested items in listDirectories/listDirectoriesRecursive.
		// The hardened readDirectoryMeta must now reject such metas (treat as corrupt).
		it("returns null when meta has a directory item type but no entries field", async () => {
			const uuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
			const dirItem = makeDirItem(uuid, "NeedsEntries")
			const parent = makeParent("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb")

			// Simulate the corrupt write from the old sync() rename branch: {item, parent} only
			const noEntriesMeta = { item: dirItem, parent }

			fs.set(`${DIRECTORIES_DIR_URI}/${uuid}`, "dir")
			fs.set(`${DIRECTORIES_DIR_URI}/${uuid}/${uuid}.filenmeta`, new Uint8Array(new TextEncoder().encode(serialize(noEntriesMeta))))

			const offline = await createOffline()
			const result = await offline.listDirectories()

			// This directory should NOT appear in the listing because its meta is corrupt
			expect(result.directories).toHaveLength(0)
		})
	})

	describe("updateIndex publishes the index to isItemStoredSync", () => {
		it("reads true for each standalone file and bumps storedVersion", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "standalone.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeFileData(uuid, "standalone.txt")
			writeFileMeta(uuid, { item: fileItem, parent })

			const offline = await createOffline()

			mockBumpStoredVersion.mockClear()

			await offline.updateIndex()

			expect(offline.isItemStoredSync(fileItem)).toBe(true)
			expect(mockBumpStoredVersion).toHaveBeenCalledTimes(1)
		})

		it("reads true for a top-level directory and its nested entries", async () => {
			const dirUuid = "11111111-1111-1111-1111-111111111111"
			const nestedFileUuid = "22222222-2222-2222-2222-222222222222"
			const dirItem = makeDirItem(dirUuid, "my-dir")
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			const nestedFile = makeFileItem(nestedFileUuid, "nested.txt")

			writeDirectoryMeta(dirUuid, {
				item: dirItem,
				parent,
				entries: makeEntries({
					"/nested.txt": nestedFile
				})
			})

			// Write data file so listDirectoriesRecursive finds it
			fs.set(`${DIRECTORIES_DIR_URI}/${dirUuid}/data/nested.txt`, new Uint8Array([1]))

			const offline = await createOffline()

			await offline.updateIndex()

			expect(offline.isItemStoredSync(dirItem)).toBe(true)
			expect(offline.isItemStoredSync(nestedFile)).toBe(true)
		})

		it("reads false for a uuid missing from the rebuilt index, even if the stale on-disk index had it", async () => {
			const ghostUuid = "99999999-9999-9999-9999-999999999999"
			const ghostItem = makeDirItem(ghostUuid, "ghost")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: {},
				directories: { [ghostUuid]: { item: ghostItem, parent } }
			})

			const offline = await createOffline()

			expect(await offline.isItemStored(ghostItem)).toBe(true)

			await offline.updateIndex()

			expect(offline.isItemStoredSync(ghostItem)).toBe(false)
		})

		it("does not bump storedVersion on a no-mutation rebuild", async () => {
			const offline = await createOffline()

			await offline.updateIndex()

			mockBumpStoredVersion.mockClear()

			await offline.updateIndex()

			expect(mockBumpStoredVersion).not.toHaveBeenCalled()
		})
	})

	describe("removeItem index updates", () => {
		it("reads false for a removed file", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "tracked.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeFileData(uuid, "tracked.txt")
			writeFileMeta(uuid, { item: fileItem, parent })

			const offline = await createOffline()

			await offline.updateIndex()

			expect(offline.isItemStoredSync(fileItem)).toBe(true)

			await offline.removeItem(fileItem)

			expect(offline.isItemStoredSync(fileItem)).toBe(false)
		})

		it("does not throw when the item is not stored", async () => {
			const offline = await createOffline()
			const missingItem = makeFileItem("99999999-9999-9999-9999-999999999999", "ghost.txt")

			await offline.updateIndex()

			await expect(offline.removeItem(missingItem)).resolves.toBeUndefined()

			expect(offline.isItemStoredSync(missingItem)).toBe(false)
		})

		it("reads false for all nested entries when removing a directory", async () => {
			const dirUuid = "11111111-1111-1111-1111-111111111111"
			const nestedFileUuid = "22222222-2222-2222-2222-222222222222"
			const nestedSubdirUuid = "33333333-3333-3333-3333-333333333333"
			const dirItem = makeDirItem(dirUuid, "my-dir")
			const parent = makeParent("44444444-4444-4444-4444-444444444444")

			const nestedFile = makeFileItem(nestedFileUuid, "nested.txt")
			const nestedSubdir = makeDirItem(nestedSubdirUuid, "sub-dir")

			writeDirectoryMeta(dirUuid, {
				item: dirItem,
				parent,
				entries: makeEntries({
					"/nested.txt": nestedFile,
					"/sub-dir": nestedSubdir
				})
			})

			// Write some data so the directory "exists"
			fs.set(`${DIRECTORIES_DIR_URI}/${dirUuid}/data`, new Uint8Array([1]))

			const offline = await createOffline()

			await offline.updateIndex()

			expect(offline.isItemStoredSync(dirItem)).toBe(true)

			await offline.removeItem(dirItem)

			expect(offline.isItemStoredSync(dirItem)).toBe(false)
			expect(offline.isItemStoredSync(nestedFile)).toBe(false)
			expect(offline.isItemStoredSync(nestedSubdir)).toBe(false)
		})

		it("optimistically prunes the /offline virtual-root listing when removing a stored file", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "tracked.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")
			const survivorUuid = "33333333-3333-3333-3333-333333333333"
			const survivorItem = makeFileItem(survivorUuid, "survivor.txt")

			writeFileData(uuid, "tracked.txt")
			writeFileMeta(uuid, { item: fileItem, parent })

			const offline = await createOffline()

			await offline.updateIndex()

			vi.mocked(driveItemsQueryUpdate).mockClear()

			await offline.removeItem(fileItem)

			// The optimistic update targets the offline virtual-root path.
			const offlineRootCalls = vi
				.mocked(driveItemsQueryUpdate)
				.mock.calls.filter(([arg]) => arg.params.path.type === "offline" && arg.params.path.uuid === null)

			expect(offlineRootCalls).toHaveLength(1)

			// The updater must remove only the targeted uuid, leaving everything else intact,
			// and pass through non-array prev untouched (e.g., uninitialized cache).
			const [{ updater }] = offlineRootCalls[0]!

			if (typeof updater !== "function") {
				throw new Error("Expected updater to be a function")
			}

			const seeded: DriveItem[] = [fileItem, survivorItem]
			const pruned = updater(seeded) as DriveItem[]

			expect(pruned).toEqual([survivorItem])
			expect(updater(undefined as unknown as DriveItem[])).toBeUndefined()
		})

		it("optimistically prunes the /offline virtual-root listing when removing a stored directory", async () => {
			const dirUuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(dirUuid, "my-dir")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")
			const survivorUuid = "33333333-3333-3333-3333-333333333333"
			const survivorItem = makeFileItem(survivorUuid, "survivor.txt")

			writeDirectoryMeta(dirUuid, {
				item: dirItem,
				parent,
				entries: {}
			})
			fs.set(`${DIRECTORIES_DIR_URI}/${dirUuid}/data`, new Uint8Array([1]))

			const offline = await createOffline()

			await offline.updateIndex()

			vi.mocked(driveItemsQueryUpdate).mockClear()

			await offline.removeItem(dirItem)

			const offlineRootCalls = vi
				.mocked(driveItemsQueryUpdate)
				.mock.calls.filter(([arg]) => arg.params.path.type === "offline" && arg.params.path.uuid === null)

			expect(offlineRootCalls).toHaveLength(1)

			const [{ updater }] = offlineRootCalls[0]!

			if (typeof updater !== "function") {
				throw new Error("Expected updater to be a function")
			}

			const seeded: DriveItem[] = [dirItem, survivorItem]

			expect(updater(seeded) as DriveItem[]).toEqual([survivorItem])
		})
	})

	describe("isItemTopLevelStoredSync after updateIndex", () => {
		it("returns true for a top-level standalone file", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "standalone.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeFileData(uuid, "standalone.txt")
			writeFileMeta(uuid, { item: fileItem, parent })

			const offline = await createOffline()

			await offline.updateIndex()

			// After updateIndex, both indexCache and uuidToTopLevelCache must be warm.
			// Before the fix, uuidToTopLevelCache was lazy-built and this returned undefined.
			expect(offline.isItemTopLevelStoredSync(fileItem)).toBe(true)
		})

		it("returns true for a top-level stored directory", async () => {
			const dirUuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(dirUuid, "my-dir")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeDirectoryMeta(dirUuid, {
				item: dirItem,
				parent,
				entries: {}
			})
			fs.set(`${DIRECTORIES_DIR_URI}/${dirUuid}/data`, new Uint8Array([1]))

			const offline = await createOffline()

			await offline.updateIndex()

			expect(offline.isItemTopLevelStoredSync(dirItem)).toBe(true)
		})

		it("returns false for a nested file inside a stored directory (cannot be individually removed)", async () => {
			const dirUuid = "11111111-1111-1111-1111-111111111111"
			const nestedFileUuid = "22222222-2222-2222-2222-222222222222"
			const dirItem = makeDirItem(dirUuid, "my-dir")
			const nestedFile = makeFileItem(nestedFileUuid, "nested.txt")
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			writeDirectoryMeta(dirUuid, {
				item: dirItem,
				parent,
				entries: makeEntries({
					"/nested.txt": nestedFile
				})
			})
			fs.set(`${DIRECTORIES_DIR_URI}/${dirUuid}/data/nested.txt`, new Uint8Array([1]))

			const offline = await createOffline()

			await offline.updateIndex()

			// Nested children are flattened into index.files by updateIndex,
			// but isItemTopLevelStoredSync correctly distinguishes them via
			// uuidToTopLevelCache. The "Remove offline" menu entry must stay hidden
			// for nested items in /drive, /favorites etc.
			expect(offline.isItemTopLevelStoredSync(nestedFile)).toBe(false)
			// The owning top-level directory still reports true.
			expect(offline.isItemTopLevelStoredSync(dirItem)).toBe(true)
		})

		it("returns false for a nested directory inside a stored directory", async () => {
			const dirUuid = "11111111-1111-1111-1111-111111111111"
			const nestedSubdirUuid = "22222222-2222-2222-2222-222222222222"
			const dirItem = makeDirItem(dirUuid, "my-dir")
			const nestedSubdir = makeDirItem(nestedSubdirUuid, "sub-dir")
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			writeDirectoryMeta(dirUuid, {
				item: dirItem,
				parent,
				entries: makeEntries({
					"/sub-dir": nestedSubdir
				})
			})
			fs.set(`${DIRECTORIES_DIR_URI}/${dirUuid}/data`, new Uint8Array([1]))

			const offline = await createOffline()

			await offline.updateIndex()

			expect(offline.isItemTopLevelStoredSync(nestedSubdir)).toBe(false)
		})

		it("returns false for an item that is not stored at all", async () => {
			const offline = await createOffline()

			await offline.updateIndex()

			const unstoredFile = makeFileItem("99999999-9999-9999-9999-999999999999", "nope.txt")

			expect(offline.isItemTopLevelStoredSync(unstoredFile)).toBe(false)
		})

		it("returns the correct value after isItemStored() warms the caches (no updateIndex needed)", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "standalone.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeFileData(uuid, "standalone.txt")
			writeFileMeta(uuid, { item: fileItem, parent })

			// Pre-seed an index on disk so isItemStored has something to read.
			writeIndex({
				files: {
					[uuid]: { item: fileItem, parent }
				},
				directories: {}
			})

			const offline = await createOffline()

			// Defensive warming: isItemStored() now also primes uuidToTopLevelCache.
			// Without that warm path, the sync top-level check would return undefined
			// until something else (e.g. updateIndex) ran.
			await offline.isItemStored(fileItem)

			expect(offline.isItemTopLevelStoredSync(fileItem)).toBe(true)
		})
	})

	describe("storeDirectory skipIndexUpdate", () => {
		it("stores directory without updating the index", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(uuid, "NoIndex")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			const offline = await createOffline()

			// Empty remote tree — nothing to download, the commit still writes the meta.
			await offline.storeDirectory({ directory: dirItem, parent, skipIndexUpdate: true })

			// Meta should be written
			expect(fs.get(`${DIRECTORIES_DIR_URI}/${uuid}/${uuid}.filenmeta`)).toBeInstanceOf(Uint8Array)

			// Index should NOT exist
			expect(fs.has(INDEX_FILE_URI)).toBe(false)
		})
	})

	describe("multiple top-level directories", () => {
		it("lists all stored top-level directories", async () => {
			const dirs = [
				{ uuid: "11111111-1111-1111-1111-111111111111", name: "Photos" },
				{ uuid: "22222222-2222-2222-2222-222222222222", name: "Documents" },
				{ uuid: "33333333-3333-3333-3333-333333333333", name: "Music" }
			]

			const parent = makeParent("44444444-4444-4444-4444-444444444444")

			for (const { uuid, name } of dirs) {
				writeDirectoryMeta(uuid, {
					item: makeDirItem(uuid, name),
					parent,
					entries: {}
				})
			}

			const offline = await createOffline()
			const result = await offline.listDirectories()

			expect(result.directories).toHaveLength(3)

			const uuids = result.directories.map((d: { item: DriveItem }) => d.item.data.uuid)

			expect(uuids).toContain(dirs[0]!.uuid)
			expect(uuids).toContain(dirs[1]!.uuid)
			expect(uuids).toContain(dirs[2]!.uuid)
		})

		it("includes files from all directories in listDirectoriesRecursive", async () => {
			const parent = makeParent("44444444-4444-4444-4444-444444444444")

			writeDirectoryMeta("11111111-1111-1111-1111-111111111111", {
				item: makeDirItem("11111111-1111-1111-1111-111111111111", "Dir1"),
				parent,
				entries: makeEntries({
					"/a.txt": makeFileItem("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "a.txt")
				})
			})

			writeDirectoryMeta("22222222-2222-2222-2222-222222222222", {
				item: makeDirItem("22222222-2222-2222-2222-222222222222", "Dir2"),
				parent,
				entries: makeEntries({
					"/b.txt": makeFileItem("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "b.txt")
				})
			})

			const offline = await createOffline()
			const result = await offline.listDirectoriesRecursive()

			expect(result.directories).toHaveLength(2)
			expect(result.files).toHaveLength(2)
		})
	})

	describe("itemSize for nested subdirectory", () => {
		it("returns size scoped to a nested subdirectory", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111"
			const subDirUuid = "22222222-2222-2222-2222-222222222222"
			const parent = makeParent("55555555-5555-5555-5555-555555555555")

			writeDirectoryMeta(topUuid, {
				item: makeDirItem(topUuid, "Root"),
				parent,
				entries: makeEntries({
					"/root-file.txt": makeFileItem("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "root-file.txt", 200n),
					"/sub": makeDirItem(subDirUuid, "sub"),
					"/sub/inner.txt": makeFileItem("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "inner.txt", 300n),
					"/sub/deep": makeDirItem("cccccccc-cccc-cccc-cccc-cccccccccccc", "deep"),
					"/sub/deep/deep.txt": makeFileItem("dddddddd-dddd-dddd-dddd-dddddddddddd", "deep.txt", 400n)
				})
			})

			const offline = await createOffline()

			// Size of the nested /sub directory (should include /sub/inner.txt, /sub/deep, /sub/deep/deep.txt but NOT /root-file.txt)
			const subDirItem = makeDirItem(subDirUuid, "sub")
			const size = await offline.itemSize(subDirItem)

			expect(size.size).toBe(700) // 300 + 400
			expect(size.files).toBe(2) // inner.txt + deep.txt
			expect(size.dirs).toBe(1) // deep
		})
	})

	describe("per-tree derived views", () => {
		const topUuid = "11111111-1111-1111-1111-111111111111"
		const uuid = (n: number): string => `${n.toString(16).padStart(8, "0")}-0000-0000-0000-000000000000`

		// The per-call scan the views replace: an entry counts toward P when its dirname is P or lies below it.
		function referenceSize(entries: DirectoryOfflineMeta["entries"], targetPath: string) {
			const prefix = targetPath === "/" ? "/" : `${targetPath}/`
			let size = 0
			let files = 0
			let dirs = 0

			for (const entryUuid of Object.keys(entries)) {
				const entry = entries[entryUuid]

				if (!entry) {
					continue
				}

				const index = entry.path.lastIndexOf("/")
				const rawDirname = index === -1 ? null : entry.path.slice(0, index)
				const dirname = rawDirname === null || rawDirname === "" ? "/" : rawDirname

				if (dirname !== targetPath && !dirname.startsWith(prefix)) {
					continue
				}

				if (entry.item.type === "file") {
					size += Number(entry.item.data.decryptedMeta?.size ?? 0)
					files += 1
				} else {
					dirs += 1
				}
			}

			return {
				size,
				files,
				dirs
			}
		}

		it("itemSize matches the per-entry predicate for every directory, including odd paths", async () => {
			const byPath: Record<string, DriveItem> = {}
			let n = 1

			for (const dirPath of ["/a", "/ab", "/a/b", "/a/b/c", "/a/", "/x", "noroot", "noroot/inner"]) {
				byPath[dirPath] = makeDirItem(uuid(n++), dirPath)
			}

			for (const filePath of [
				"/root.txt",
				"/a/f.txt",
				"/ab/f.txt",
				"/a/b/f.txt",
				"/a/b/c/f.txt",
				"/a/b/c/g.txt",
				"/a//odd.txt",
				"/x/f.txt",
				"noroot/f.txt",
				"noroot/inner/f.txt",
				"bare.txt"
			]) {
				byPath[filePath] = makeFileItem(uuid(n), filePath, BigInt(n * 10))
				n++
			}

			const entries = makeEntries(byPath)

			writeDirectoryMeta(topUuid, {
				item: makeDirItem(topUuid, "Root"),
				parent: makeParent("99999999-9999-9999-9999-999999999999"),
				entries
			})

			const offline = await createOffline()

			expect(await offline.itemSize(makeDirItem(topUuid, "Root"))).toEqual(referenceSize(entries, "/"))

			for (const entry of Object.values(entries)) {
				if (entry.item.type !== "directory") {
					continue
				}

				expect(await offline.itemSize(entry.item), entry.path).toEqual(referenceSize(entries, entry.path))
			}
		})

		it("itemSize returns a fresh object per directory", async () => {
			const subUuid = "22222222-2222-2222-2222-222222222222"

			writeDirectoryMeta(topUuid, {
				item: makeDirItem(topUuid, "Root"),
				parent: makeParent("99999999-9999-9999-9999-999999999999"),
				entries: makeEntries({
					"/sub": makeDirItem(subUuid, "sub"),
					"/sub/f.txt": makeFileItem("33333333-3333-3333-3333-333333333333", "f.txt", 50n)
				})
			})

			const offline = await createOffline()
			const sub = await offline.itemSize(makeDirItem(subUuid, "sub"))

			sub.size = 999

			const root = await offline.itemSize(makeDirItem(topUuid, "Root"))

			expect(root).toEqual({
				size: 50,
				files: 1,
				dirs: 1
			})
		})

		it("listDirectories keeps entry order and gives every child the same parent", async () => {
			const subUuid = "22222222-2222-2222-2222-222222222222"

			writeDirectoryMeta(topUuid, {
				item: makeDirItem(topUuid, "Root"),
				parent: makeParent("99999999-9999-9999-9999-999999999999"),
				entries: makeEntries({
					"/b.txt": makeFileItem(uuid(1), "b.txt"),
					"/sub": makeDirItem(subUuid, "sub"),
					"/a.txt": makeFileItem(uuid(2), "a.txt"),
					"/sub/x.txt": makeFileItem(uuid(3), "x.txt"),
					"/other": makeDirItem(uuid(4), "other"),
					"/c.txt": makeFileItem(uuid(5), "c.txt")
				})
			})

			const offline = await createOffline()
			const result = await offline.listDirectories({ kind: "uuid", uuid: topUuid })

			expect(result.files.map((e: { item: DriveItem }) => e.item.data.uuid)).toEqual([uuid(1), uuid(2), uuid(5)])
			expect(result.directories.map((e: { item: DriveItem }) => e.item.data.uuid)).toEqual([subUuid, uuid(4)])

			for (const entry of [...result.files, ...result.directories]) {
				expect(entry.parent).toEqual(result.files[0].parent)
			}

			const sub = await offline.listDirectories({ kind: "uuid", uuid: subUuid })

			expect(sub.files.map((e: { item: DriveItem }) => e.item.data.uuid)).toEqual([uuid(3)])
			expect(sub.directories).toHaveLength(0)
		})

		it("listDirectoriesRecursive keeps entry order across dirnames", async () => {
			const subUuid = "22222222-2222-2222-2222-222222222222"

			writeDirectoryMeta(topUuid, {
				item: makeDirItem(topUuid, "Root"),
				parent: makeParent("99999999-9999-9999-9999-999999999999"),
				entries: makeEntries({
					"/b.txt": makeFileItem(uuid(1), "b.txt"),
					"/sub": makeDirItem(subUuid, "sub"),
					"/sub/x.txt": makeFileItem(uuid(2), "x.txt"),
					"/a.txt": makeFileItem(uuid(3), "a.txt"),
					"/sub/y.txt": makeFileItem(uuid(4), "y.txt")
				})
			})

			const offline = await createOffline()
			const result = await offline.listDirectoriesRecursive()

			expect(result.files.map((e: { item: DriveItem }) => e.item.data.uuid)).toEqual([uuid(1), uuid(2), uuid(3), uuid(4)])
			expect(result.directories.map((e: { item: DriveItem }) => e.item.data.uuid)).toEqual([topUuid, subUuid])
		})
	})

	describe("integration: file lifecycle", () => {
		it("store → verify stored → get local → remove → verify removed", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "lifecycle.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }) => {
				if (destination instanceof File) {
					destination.writeSync(new Uint8Array([1, 2, 3, 4, 5]))
				}

				return { files: [], directories: [] }
			})

			const offline = await createOffline()

			// 1. Store the file
			await offline.storeFile({ file: fileItem, parent })

			// 2. Verify it is stored
			expect(await offline.isItemStored(fileItem)).toBe(true)

			// 3. Get the local file
			const localFile = await offline.getLocalFile(fileItem)

			expect(localFile).not.toBeNull()
			expect(localFile?.exists).toBe(true)

			// 4. Verify it appears in listFiles
			const files = await offline.listFiles()

			expect(files.some((f: { item: DriveItem }) => f.item.data.uuid === uuid)).toBe(true)

			// 5. Remove it
			await offline.removeItem(fileItem)

			// 6. Verify it is gone
			expect(await offline.isItemStored(fileItem)).toBe(false)
			expect(fs.has(`${FILES_DIR_URI}/${uuid}`)).toBe(false)
		})
	})

	describe("integration: directory lifecycle", () => {
		it("store → list contents → itemSize → remove → verify removed", async () => {
			const dirUuid = "11111111-1111-1111-1111-111111111111"
			const fileUuid = "22222222-2222-2222-2222-222222222222"
			const dirItem = makeDirItem(dirUuid, "Project")
			const parent = makeParent("33333333-3333-3333-3333-333333333333")
			const dataDirectoryUri = `${DIRECTORIES_DIR_URI}/${dirUuid}`

			mockListing({
				files: [makeListingFile(fileUuid, "notes.txt", "notes.txt", 3n)]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				const destUri = destination instanceof File ? destination.uri : destination.uri

				fs.set(`${destUri}/notes.txt`, new Uint8Array([10, 20, 30]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const offline = await createOffline()

			// 1. Store
			await offline.storeDirectory({ directory: dirItem, parent })

			// 2. Verify stored
			expect(await offline.isItemStored(dirItem)).toBe(true)

			// 3. List top-level
			const dirs = await offline.listDirectories()

			expect(dirs.directories.some((d: { item: DriveItem }) => d.item.data.uuid === dirUuid)).toBe(true)

			// 4. Check size
			const size = await offline.itemSize(dirItem)

			expect(size.files).toBeGreaterThanOrEqual(1)

			// 5. Remove
			await offline.removeItem(dirItem)

			// 6. Verify removed
			expect(await offline.isItemStored(dirItem)).toBe(false)
			expect(fs.has(dataDirectoryUri)).toBe(false)
		})
	})

	describe("edge cases", () => {
		it("handles multiple files stored simultaneously", async () => {
			const items = [
				{ uuid: "11111111-1111-1111-1111-111111111111", name: "a.txt" },
				{ uuid: "22222222-2222-2222-2222-222222222222", name: "b.txt" },
				{ uuid: "33333333-3333-3333-3333-333333333333", name: "c.txt" }
			]

			const parent = makeParent("44444444-4444-4444-4444-444444444444")

			for (const { uuid, name } of items) {
				writeFileData(uuid, name)
				writeFileMeta(uuid, {
					item: makeFileItem(uuid, name),
					parent
				})
			}

			const offline = await createOffline()
			const files = await offline.listFiles()

			expect(files).toHaveLength(3)
		})

		it("handles empty directory meta entries", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(uuid, "EmptyDir")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeDirectoryMeta(uuid, {
				item: dirItem,
				parent,
				entries: {}
			})

			const offline = await createOffline()
			const size = await offline.itemSize(dirItem)

			expect(size).toEqual({ size: 0, files: 0, dirs: 0 })
		})

		it("isItemStored handles sharedFile type", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const sharedFileItem = {
				type: "sharedFile",
				data: {
					uuid,
					decryptedMeta: { name: "shared.txt", size: 50n, modified: 1000, created: 900 },
					undecryptable: false
				}
			} as unknown as DriveItem

			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: { [uuid]: { item: sharedFileItem, parent } },
				directories: {}
			})

			const offline = await createOffline()

			expect(await offline.isItemStored(sharedFileItem)).toBe(true)
		})

		it("isItemStored handles sharedDirectory type", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const sharedDirItem = {
				type: "sharedDirectory",
				data: {
					uuid,
					decryptedMeta: { name: "shared-dir" },
					undecryptable: false
				}
			} as unknown as DriveItem

			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: {},
				directories: { [uuid]: { item: sharedDirItem, parent } }
			})

			const offline = await createOffline()

			expect(await offline.isItemStored(sharedDirItem)).toBe(true)
		})

		it("isItemStored handles sharedRootDirectory type", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const sharedRootDirItem = {
				type: "sharedRootDirectory",
				data: {
					uuid,
					decryptedMeta: { name: "shared-root" },
					undecryptable: false
				}
			} as unknown as DriveItem

			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: {},
				directories: { [uuid]: { item: sharedRootDirItem, parent } }
			})

			const offline = await createOffline()

			expect(await offline.isItemStored(sharedRootDirItem)).toBe(true)
		})

		it("updateIndex includes directory entry files in the index", async () => {
			const dirUuid = "11111111-1111-1111-1111-111111111111"
			const nestedFileUuid = "22222222-2222-2222-2222-222222222222"
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			writeDirectoryMeta(dirUuid, {
				item: makeDirItem(dirUuid, "WithFiles"),
				parent,
				entries: makeEntries({
					"/doc.txt": makeFileItem(nestedFileUuid, "doc.txt")
				})
			})

			const offline = await createOffline()

			await offline.updateIndex()

			const index = readIndex()

			// The directory should be in the index
			expect(index.directories[dirUuid]).toBeDefined()

			// The nested file should also be in the index (from listDirectoriesRecursive)
			expect(index.files[nestedFileUuid]).toBeDefined()
		})

		it("itemSize does not match path prefix ambiguity (/a vs /ab)", async () => {
			const dirUuid = "11111111-1111-1111-1111-111111111111"
			const subDirA = "22222222-2222-2222-2222-222222222222"
			const subDirAb = "33333333-3333-3333-3333-333333333333"
			const fileInA = "44444444-4444-4444-4444-444444444444"
			const fileInAb = "55555555-5555-5555-5555-555555555555"
			const parent = makeParent("66666666-6666-6666-6666-666666666666")

			const dirItem = makeDirItem(dirUuid, "Root")
			const subDirAItem = makeDirItem(subDirA, "a")
			const subDirAbItem = makeDirItem(subDirAb, "ab")

			writeDirectoryMeta(dirUuid, {
				item: dirItem,
				parent,
				entries: makeEntries({
					"/a": subDirAItem,
					"/ab": subDirAbItem,
					"/a/file.txt": makeFileItem(fileInA, "file.txt", 100n),
					"/ab/file.txt": makeFileItem(fileInAb, "file.txt", 200n)
				})
			})

			// Create directories on disk
			fs.set(`${DIRECTORIES_DIR_URI}/${dirUuid}/a`, "dir")
			fs.set(`${DIRECTORIES_DIR_URI}/${dirUuid}/ab`, "dir")

			const offline = await createOffline()

			// Size of /a should only include file.txt (100 bytes), not /ab/file.txt
			const sizeA = await offline.itemSize(subDirAItem)

			expect(sizeA.files).toBe(1)
			expect(sizeA.size).toBe(100)

			// Size of /ab should only include its own file.txt (200 bytes)
			const sizeAb = await offline.itemSize(subDirAbItem)

			expect(sizeAb.files).toBe(1)
			expect(sizeAb.size).toBe(200)
		})

		it("listFiles skips entries with corrupted meta", async () => {
			const goodUuid = "11111111-1111-1111-1111-111111111111"
			const badUuid = "22222222-2222-2222-2222-222222222222"
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			// Good file
			writeFileData(goodUuid, "good.txt")
			writeFileMeta(goodUuid, { item: makeFileItem(goodUuid, "good.txt"), parent })

			// Bad file — corrupted meta
			const badDirUri = `${FILES_DIR_URI}/${badUuid}`

			fs.set(badDirUri, "dir")
			fs.set(`${badDirUri}/bad.txt`, new Uint8Array([1, 2, 3]))
			fs.set(`${badDirUri}/${badUuid}.filenmeta`, new Uint8Array([0xff, 0xfe, 0xfd]))

			const offline = await createOffline()
			const files = await offline.listFiles()

			// Should only include the good file, not crash
			expect(files).toHaveLength(1)
			expect(files[0]!.item.data.uuid).toBe(goodUuid)
		})

		it("getLocalFile returns null when file exists in index but not on disk", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "ghost.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			// Write index entry but no actual file data
			writeIndex({
				files: { [uuid]: { item: fileItem, parent } },
				directories: {}
			})

			const offline = await createOffline()
			const localFile = await offline.getLocalFile(fileItem)

			expect(localFile).toBeNull()
		})

		it("listDirectoriesRecursive continues when one directory meta is corrupted", async () => {
			const goodUuid = "11111111-1111-1111-1111-111111111111"
			const badUuid = "22222222-2222-2222-2222-222222222222"
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			// Good directory
			writeDirectoryMeta(goodUuid, {
				item: makeDirItem(goodUuid, "GoodDir"),
				parent,
				entries: {}
			})

			// Bad directory — corrupted meta
			const badDirUri = `${DIRECTORIES_DIR_URI}/${badUuid}`

			fs.set(badDirUri, "dir")
			fs.set(`${badDirUri}/${badUuid}.filenmeta`, new Uint8Array([0xff, 0xfe, 0xfd]))

			const offline = await createOffline()
			const result = await offline.listDirectoriesRecursive()

			// Should include the good directory but not crash on the bad one
			expect(result.directories).toHaveLength(1)
			expect(result.directories[0]!.item.data.uuid).toBe(goodUuid)
		})

		it("removeItem is a no-op for an item that was never stored", async () => {
			const fileItem = makeFileItem("11111111-1111-1111-1111-111111111111", "never-stored.txt")

			const offline = await createOffline()

			// Should not throw
			await expect(offline.removeItem(fileItem)).resolves.not.toThrow()
		})

		it("removeItem for nested file UUID is a no-op", async () => {
			const dirUuid = "11111111-1111-1111-1111-111111111111"
			const nestedFileUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
			const parentUuid = "22222222-2222-2222-2222-222222222222"
			const dirItem = makeDirItem(dirUuid, "ParentDir")
			const nestedFile = makeFileItem(nestedFileUuid, "nested.txt")
			const parent = makeParent(parentUuid)

			writeDirectoryMeta(dirUuid, {
				item: dirItem,
				parent,
				entries: makeEntries({
					"/data/nested.txt": nestedFile
				})
			})

			fs.set(`${DIRECTORIES_DIR_URI}/${dirUuid}/data/nested.txt`, new Uint8Array([1, 2]))

			const offline = await createOffline()

			await offline.updateIndex()

			// Try to remove the nested file directly — should not crash
			await expect(offline.removeItem(nestedFile)).resolves.not.toThrow()

			// Parent directory should still be intact
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${dirUuid}/${dirUuid}.filenmeta`)).toBe(true)
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${dirUuid}/data/nested.txt`)).toBe(true)
		})

		it("store and remove multiple files, verify remaining", async () => {
			const parent = makeParent("55555555-5555-5555-5555-555555555555")
			const files = [
				{ uuid: "11111111-1111-1111-1111-111111111111", name: "keep1.txt" },
				{ uuid: "22222222-2222-2222-2222-222222222222", name: "remove.txt" },
				{ uuid: "33333333-3333-3333-3333-333333333333", name: "keep2.txt" }
			]

			// Store all three files manually
			for (const { uuid, name } of files) {
				writeFileData(uuid, name)
				writeFileMeta(uuid, { item: makeFileItem(uuid, name), parent })
			}

			const offline = await createOffline()

			await offline.updateIndex()

			// Remove the middle file
			await offline.removeItem(makeFileItem(files[1]!.uuid, files[1]!.name))

			// Remaining files should still be listed
			const remaining = await offline.listFiles()

			expect(remaining).toHaveLength(2)

			const remainingUuids = remaining.map((f: { item: DriveItem }) => f.item.data.uuid)

			expect(remainingUuids).toContain(files[0]!.uuid)
			expect(remainingUuids).toContain(files[2]!.uuid)
			expect(remainingUuids).not.toContain(files[1]!.uuid)
		})
	})

	describe("findParentAnyDirWithContext with shared types (test 21)", () => {
		it("resolves parent for sharedRootDirectory entries in listDirectories", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111"
			const childFileUuid = "22222222-2222-2222-2222-222222222222"
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			const sharedRootDirItem = {
				type: "sharedRootDirectory",
				data: {
					uuid: topUuid,
					decryptedMeta: { name: "SharedRoot", size: 0n, modified: 1000, created: 900 },
					undecryptable: false,
					sharingRole: { tag: SharingRole_Tags.Receiver }
				}
			} as unknown as DriveItem

			const childFile = makeFileItem(childFileUuid, "child.txt")

			writeDirectoryMeta(topUuid, {
				item: sharedRootDirItem,
				parent,
				entries: makeEntries({
					"/child.txt": childFile
				})
			})

			const offline = await createOffline()

			// List children of the sharedRootDirectory
			// This exercises findParentAnyDirWithContext with sharedRootDirectory type
			const topParent = new AnyDirWithContext.Normal(new AnyNormalDir.Dir({ uuid: topUuid } as unknown as Dir))
			const result = await offline.listDirectories(topParent)

			expect(result.files).toHaveLength(1)
			expect(result.files[0].item.data.uuid).toBe(childFileUuid)
		})

		it("resolves parent for sharedDirectory entries in listDirectoriesRecursive", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111"
			const sharedSubDirUuid = "22222222-2222-2222-2222-222222222222"
			const fileInSharedUuid = "33333333-3333-3333-3333-333333333333"
			const parent = makeParent("44444444-4444-4444-4444-444444444444")

			const topDirItem = makeDirItem(topUuid, "Root")

			const sharedParentUuid = "55555555-5555-5555-5555-555555555555"

			const sharedSubDir = {
				type: "sharedDirectory",
				data: {
					uuid: sharedSubDirUuid,
					decryptedMeta: { name: "SharedSub", size: 0n, modified: 1000, created: 900 },
					undecryptable: false,
					inner: { parent: sharedParentUuid }
				}
			} as unknown as DriveItem

			writeDirectoryMeta(topUuid, {
				item: topDirItem,
				parent,
				entries: makeEntries({
					"/SharedSub": sharedSubDir,
					"/SharedSub/data.txt": makeFileItem(fileInSharedUuid, "data.txt")
				})
			})

			// Set up cache and mock for sharedDirectory parent resolution
			cache.directoryUuidToAnySharedDirWithContext.set(sharedParentUuid, {
				shareInfo: { tag: SharingRole_Tags.Receiver }
			} as any)

			const { unwrapParentUuid } = await import("@/lib/sdkUnwrap")

			vi.mocked(unwrapParentUuid).mockReset()
			vi.mocked(unwrapParentUuid).mockImplementation(() => sharedParentUuid)

			const offline = await createOffline()
			const result = await offline.listDirectoriesRecursive()

			// Should include the top-level directory and the shared subdirectory
			expect(result.directories.length).toBeGreaterThanOrEqual(2)

			const dirUuids = result.directories.map((d: { item: DriveItem }) => d.item.data.uuid)

			expect(dirUuids).toContain(topUuid)
			expect(dirUuids).toContain(sharedSubDirUuid)

			// Should include the file inside the shared subdirectory
			expect(result.files.length).toBeGreaterThanOrEqual(1)

			const fileUuids = result.files.map((f: { item: DriveItem }) => f.item.data.uuid)

			expect(fileUuids).toContain(fileInSharedUuid)

			// Clean up
			cache.directoryUuidToAnySharedDirWithContext.delete(sharedParentUuid)
			vi.mocked(unwrapParentUuid).mockImplementation(() => null)
		})

		// Regression: a stored nested-shared-dir entry whose parent is absent from the cache must NOT
		// throw inside findParentAnyDirWithContext (which runs in the unguarded Promise.all of
		// listDirectoriesRecursive). It must return null so the entry is skipped and updateIndex() completes
		// as a PARTIAL rebuild rather than rejecting and aborting the whole offline index.
		it("yields a partial (not rejected) updateIndex when a nested shared-dir parent is missing from cache", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111"
			const sharedSubDirUuid = "22222222-2222-2222-2222-222222222222"
			const fileInSharedUuid = "33333333-3333-3333-3333-333333333333"
			const parent = makeParent("44444444-4444-4444-4444-444444444444")
			const sharedParentUuid = "55555555-5555-5555-5555-555555555555"

			const topDirItem = makeDirItem(topUuid, "Root")

			const sharedSubDir = {
				type: "sharedDirectory",
				data: {
					uuid: sharedSubDirUuid,
					decryptedMeta: { name: "SharedSub", size: 0n, modified: 1000, created: 900 },
					undecryptable: false,
					inner: { parent: sharedParentUuid }
				}
			} as unknown as DriveItem

			writeDirectoryMeta(topUuid, {
				item: topDirItem,
				parent,
				entries: makeEntries({
					"/SharedSub": sharedSubDir,
					"/SharedSub/data.txt": makeFileItem(fileInSharedUuid, "data.txt")
				})
			})

			// Parent resolves to a uuid, but the shared-context cache is EMPTY — the old code threw here.
			cache.directoryUuidToAnySharedDirWithContext.clear()

			const { unwrapParentUuid } = await import("@/lib/sdkUnwrap")

			vi.mocked(unwrapParentUuid).mockReset()
			vi.mocked(unwrapParentUuid).mockImplementation(() => sharedParentUuid)

			const offline = await createOffline()

			// Must NOT reject — the missing-parent shared entry is skipped, the rest is rebuilt.
			await expect(offline.updateIndex()).resolves.toBeUndefined()

			// The index file was written (rebuild reached the end) and the top-level directory survives.
			expect(fs.has(INDEX_FILE_URI)).toBe(true)

			const index = readIndex()

			expect(index.directories[topUuid]).toBeDefined()

			// The shared subdirectory itself resolves (its parent is the top-level "directory", no cache needed),
			// so it stays in the index...
			expect(index.directories[sharedSubDirUuid]).toBeDefined()

			// ...but the file UNDER it — whose parent IS the unresolvable shared-dir (empty cache) — is the entry
			// that used to throw and abort the whole rebuild. Now it is simply skipped (partial index).
			expect(index.files[fileInSharedUuid]).toBeUndefined()

			vi.mocked(unwrapParentUuid).mockReset()
			vi.mocked(unwrapParentUuid).mockImplementation(() => null)
		})

		it("recovers a nested sharedDirectory child's parent from the tree root's stamped role (cache miss)", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111" // tree root: sharedRootDirectory (has role)
			const nestedDirUuid = "22222222-2222-2222-2222-222222222222" // nested sharedDirectory (NO role)
			const fileUuid = "33333333-3333-3333-3333-333333333333" // file under the nested dir
			const nestedParentUuid = "44444444-4444-4444-4444-444444444444"
			const parent = makeParent("55555555-5555-5555-5555-555555555555")

			const rootRole = { tag: SharingRole_Tags.Receiver }

			const rootSharedItem = {
				type: "sharedRootDirectory",
				data: {
					uuid: topUuid,
					decryptedMeta: { name: "SharedRoot", size: 0n, modified: 1000, created: 900 },
					undecryptable: false,
					sharingRole: rootRole
				}
			} as unknown as DriveItem

			// The nested shared dir carries NO role of its own; its inner.parent drives unwrapParentUuid.
			const nestedSharedDir = {
				type: "sharedDirectory",
				data: {
					uuid: nestedDirUuid,
					decryptedMeta: { name: "SharedSub", size: 0n, modified: 1000, created: 900 },
					undecryptable: false,
					inner: { parent: nestedParentUuid }
				}
			} as unknown as DriveItem

			writeDirectoryMeta(topUuid, {
				item: rootSharedItem,
				parent,
				entries: makeEntries({
					"/SharedSub": nestedSharedDir,
					"/SharedSub/data.txt": makeFileItem(fileUuid, "data.txt")
				})
			})

			// The session share-context cache is EMPTY — the nested dir's parent is not cache-resolvable.
			cache.directoryUuidToAnySharedDirWithContext.clear()

			const { unwrapParentUuid } = await import("@/lib/sdkUnwrap")

			vi.mocked(unwrapParentUuid).mockReset()
			vi.mocked(unwrapParentUuid).mockImplementation(() => nestedParentUuid)

			const offline = await createOffline()
			const result = await offline.listDirectories({ kind: "uuid", uuid: nestedDirUuid })

			// Previously the nested dir's children were dropped (parent resolution returned null). Now the
			// file resolves, with its parent context recovered from the ROOT's sharingRole.
			expect(result.files).toHaveLength(1)
			expect(result.files[0].item.data.uuid).toBe(fileUuid)
			expect(result.files[0].parent.tag).toBe("Shared")
			// The nested dir has no role and the cache is empty, so this role can ONLY have come from the
			// root's stamped sharingRole (structural equality — the item round-trips through serialize).
			expect(result.files[0].parent.inner[0].shareInfo).toEqual(rootRole)

			vi.mocked(unwrapParentUuid).mockReset()
			vi.mocked(unwrapParentUuid).mockImplementation(() => null)
		})

		it("still drops a nested sharedDirectory child when the tree root is a plain normal directory (no role anywhere)", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111" // tree root: plain "directory" (no role)
			const nestedDirUuid = "22222222-2222-2222-2222-222222222222" // nested sharedDirectory (NO role)
			const fileUuid = "33333333-3333-3333-3333-333333333333"
			const nestedParentUuid = "44444444-4444-4444-4444-444444444444"
			const parent = makeParent("55555555-5555-5555-5555-555555555555")

			const rootNormalItem = makeDirItem(topUuid, "Root")

			const nestedSharedDir = {
				type: "sharedDirectory",
				data: {
					uuid: nestedDirUuid,
					decryptedMeta: { name: "SharedSub", size: 0n, modified: 1000, created: 900 },
					undecryptable: false,
					inner: { parent: nestedParentUuid }
				}
			} as unknown as DriveItem

			writeDirectoryMeta(topUuid, {
				item: rootNormalItem,
				parent,
				entries: makeEntries({
					"/SharedSub": nestedSharedDir,
					"/SharedSub/data.txt": makeFileItem(fileUuid, "data.txt")
				})
			})

			cache.directoryUuidToAnySharedDirWithContext.clear()

			const { unwrapParentUuid } = await import("@/lib/sdkUnwrap")

			vi.mocked(unwrapParentUuid).mockReset()
			vi.mocked(unwrapParentUuid).mockImplementation(() => nestedParentUuid)

			const offline = await createOffline()
			const result = await offline.listDirectories({ kind: "uuid", uuid: nestedDirUuid })

			// The tree root has no role, so the fallback cannot recover one — the nested child stays dropped.
			expect(result.files).toHaveLength(0)

			vi.mocked(unwrapParentUuid).mockReset()
			vi.mocked(unwrapParentUuid).mockImplementation(() => null)
		})
	})

	describe("concurrent store operations (test 22)", () => {
		it("allows multiple concurrent storeFile calls to complete", async () => {
			const files = [
				{ uuid: "11111111-1111-1111-1111-111111111111", name: "a.txt" },
				{ uuid: "22222222-2222-2222-2222-222222222222", name: "b.txt" },
				{ uuid: "33333333-3333-3333-3333-333333333333", name: "c.txt" },
				{ uuid: "44444444-4444-4444-4444-444444444444", name: "d.txt" },
				{ uuid: "55555555-5555-5555-5555-555555555555", name: "e.txt" }
			]

			const parent = makeParent("66666666-6666-6666-6666-666666666666")

			let concurrentCount = 0
			let maxConcurrent = 0

			vi.mocked(transfers.download).mockImplementation(async ({ destination }) => {
				concurrentCount++

				if (concurrentCount > maxConcurrent) {
					maxConcurrent = concurrentCount
				}

				// Simulate some async work
				await new Promise(resolve => setTimeout(resolve, 10))

				if (destination instanceof File) {
					destination.writeSync(new Uint8Array([1, 2, 3]))
				}

				concurrentCount--

				return { files: [], directories: [] }
			})

			const offline = await createOffline()

			// Launch all stores concurrently
			await Promise.all(
				files.map(({ uuid, name }) =>
					offline.storeFile({
						file: makeFileItem(uuid, name),
						parent,
						skipIndexUpdate: true
					})
				)
			)

			// All files should be stored
			for (const { uuid, name } of files) {
				expect(fs.get(`${FILES_DIR_URI}/${uuid}/${name}`)).toBeInstanceOf(Uint8Array)
				expect(fs.get(`${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`)).toBeInstanceOf(Uint8Array)
			}

			// Semaphore(3) should allow up to 3 concurrent operations
			expect(maxConcurrent).toBeGreaterThan(1)
			expect(maxConcurrent).toBeLessThanOrEqual(3)
		})

		it("concurrent storeFile + storeDirectory do not interfere", async () => {
			const fileUuid = "11111111-1111-1111-1111-111111111111"
			const dirUuid = "22222222-2222-2222-2222-222222222222"
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			vi.mocked(transfers.download).mockImplementation(async ({ destination }): Promise<any> => {
				await new Promise(resolve => setTimeout(resolve, 5))

				if (destination instanceof File) {
					destination.writeSync(new Uint8Array([1, 2, 3]))
				} else {
					const destUri = (destination as { uri: string }).uri

					fs.set(destUri, "dir")

					return { files: [], directories: [] }
				}

				return { files: [], directories: [] }
			})

			const offline = await createOffline()

			await Promise.all([
				offline.storeFile({
					file: makeFileItem(fileUuid, "concurrent.txt"),
					parent,
					skipIndexUpdate: true
				}),
				offline.storeDirectory({
					directory: makeDirItem(dirUuid, "ConcurrentDir"),
					parent,
					skipIndexUpdate: true
				})
			])

			// Both should be stored without corruption
			expect(fs.get(`${FILES_DIR_URI}/${fileUuid}/${fileUuid}.filenmeta`)).toBeInstanceOf(Uint8Array)
			expect(fs.get(`${DIRECTORIES_DIR_URI}/${dirUuid}/${dirUuid}.filenmeta`)).toBeInstanceOf(Uint8Array)
		})
	})

	describe("critical coverage gaps", () => {
		it("isItemStored correctly caches and returns false values", async () => {
			writeIndex({ files: {}, directories: {} })

			const offline = await createOffline()
			const item = makeFileItem("99999999-9999-9999-9999-999999999999", "nonexistent.txt")

			// First call reads from index, returns false, caches it
			expect(await offline.isItemStored(item)).toBe(false)

			// Write a new index with the item — but cached false should be returned
			writeIndex({
				files: {
					"99999999-9999-9999-9999-999999999999": {
						item,
						parent: makeParent("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")
					}
				},
				directories: {}
			})

			// Second call should return cached false without re-reading index
			expect(await offline.isItemStored(item)).toBe(false)
		})

		it("atomicWrite cleans up temp file on move failure and propagates error", async () => {
			const offline = await createOffline()
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "atomic-fail.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			// Patch File.prototype.moveSync to throw for tmp files (atomicWrite promotes the tmp
			// file via moveSync — fsAtomic.ts).
			const originalMoveSync = File.prototype.moveSync

			File.prototype.moveSync = function (this: InstanceType<typeof File>, dest: InstanceType<typeof File>) {
				if (this.uri.includes(".tmp-")) {
					// Simulate: original file was already deleted, now move fails
					throw new Error("Simulated disk failure during move")
				}

				return originalMoveSync.call(this, dest)
			}

			try {
				vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }) => {
					if (destination instanceof File) {
						destination.writeSync(new Uint8Array([1, 2, 3]))
					}

					return { files: [], directories: [] }
				})

				// storeFile calls atomicWrite for the meta file — which will fail
				await expect(offline.storeFile({ file: fileItem, parent })).rejects.toThrow("Simulated disk failure during move")

				// Verify no .tmp files are left behind
				for (const key of fs.keys()) {
					expect(key).not.toContain(".tmp-")
				}
			} finally {
				File.prototype.moveSync = originalMoveSync
			}
		})

		it("readIndex recovers from a valid serialized encoding of empty object", async () => {
			// Write valid serialized form of {} — keys length 0 triggers the "Index file is empty" check
			fs.set(BASE_DIR_URI, "dir")
			fs.set(FILES_DIR_URI, "dir")
			fs.set(DIRECTORIES_DIR_URI, "dir")

			writeIndex({} as unknown as Index)

			const offline = await createOffline()
			const stored = await offline.isItemStored(makeFileItem("11111111-1111-1111-1111-111111111111", "test.txt"))

			// Should not throw — empty index decoded, treated as invalid, file deleted, empty index returned
			expect(stored).toBe(false)

			// Corrupt index file should be deleted
			expect(fs.has(INDEX_FILE_URI)).toBe(false)
		})

		it("readDirectoryMeta returns null for zero-length meta file", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"

			// Write a zero-length meta file
			fs.set(`${DIRECTORIES_DIR_URI}/${uuid}`, "dir")
			fs.set(`${DIRECTORIES_DIR_URI}/${uuid}/${uuid}.filenmeta`, new Uint8Array([]))

			const offline = await createOffline()
			const result = await offline.listDirectories()

			// Zero-length meta should be skipped — directory should not appear
			expect(result.directories).toHaveLength(0)
		})

		it("listFiles skips entries where meta has non-file item type", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			// Write a data file AND meta file, but meta contains a directory item type
			const dirItem = makeDirItem(uuid, "actually-a-dir")

			writeFileData(uuid, "actually-a-dir")
			writeFileMeta(uuid, { item: dirItem, parent })

			const offline = await createOffline()
			const files = await offline.listFiles()

			// Should be skipped because meta.item.type is "directory", not "file"
			expect(files).toHaveLength(0)
		})
	})

	describe("sharedInRoot parent integration", () => {
		beforeEach(() => {
			fs.clear()
			vi.clearAllMocks()
		})

		it("storeFile persists sharedInRoot parent in meta", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "shared-root-file.txt")

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }) => {
				if (destination instanceof File) {
					destination.writeSync(new Uint8Array([10, 20, 30]))
				}

				return { files: [], directories: [] }
			})

			const offline = await createOffline()

			await offline.storeFile({ file: fileItem, parent: "sharedInRoot" })

			// Meta file should exist
			const metaUri = `${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`

			expect(fs.get(metaUri)).toBeInstanceOf(Uint8Array)

			const meta = deserialize(new TextDecoder().decode(fs.get(metaUri) as Uint8Array)) as FileOrDirectoryOfflineMeta

			expect(meta.parent).toBe("sharedInRoot")

			// Index should be updated
			expect(fs.get(INDEX_FILE_URI)).toBeInstanceOf(Uint8Array)

			const index = deserialize(new TextDecoder().decode(fs.get(INDEX_FILE_URI) as Uint8Array)) as Index

			expect(index.files[uuid]).toBeDefined()
			expect(index.files[uuid]!.parent).toBe("sharedInRoot")
		})

		it("storeDirectory persists sharedInRoot parent in meta", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(uuid, "shared-root-dir")

			mockListing({
				files: [makeListingFile("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "readme.md", "readme.md", 2n)]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				const destUri = destination instanceof File ? destination.uri : destination.uri

				fs.set(`${destUri}/readme.md`, new Uint8Array([1, 2]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const offline = await createOffline()

			await offline.storeDirectory({ directory: dirItem, parent: "sharedInRoot" })

			// Meta file should exist
			const metaUri = `${DIRECTORIES_DIR_URI}/${uuid}/${uuid}.filenmeta`

			expect(fs.get(metaUri)).toBeInstanceOf(Uint8Array)

			const meta = deserialize(new TextDecoder().decode(fs.get(metaUri) as Uint8Array)) as DirectoryOfflineMeta

			expect(meta.parent).toBe("sharedInRoot")
		})

		it("listFiles returns sharedInRoot as the parent", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "shared-listed.txt")

			writeFileData(uuid, "shared-listed.txt")
			writeFileMeta(uuid, { item: fileItem, parent: "sharedInRoot" })

			const offline = await createOffline()
			const files = await offline.listFiles()

			expect(files).toHaveLength(1)
			expect(files[0].item.data.uuid).toBe(uuid)
			expect(files[0].parent).toBe("sharedInRoot")
		})

		it("listDirectories with sharedInRoot parent returns empty results", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "shared-file.txt")

			writeFileData(uuid, "shared-file.txt")
			writeFileMeta(uuid, { item: fileItem, parent: "sharedInRoot" })

			const offline = await createOffline()

			await offline.updateIndex()

			const result = await offline.listDirectories("sharedInRoot")

			expect(result.files).toEqual([])
			expect(result.directories).toEqual([])
		})
	})

	describe("edge case coverage", () => {
		it("isItemStored returns true for sharedRootFile type", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const sharedRootFileItem = {
				type: "sharedRootFile",
				data: {
					uuid,
					decryptedMeta: { name: "shared-root.txt", size: 50n, modified: 1000, created: 900 },
					undecryptable: false
				}
			} as unknown as DriveItem

			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeFileData(uuid, "shared-root.txt")
			writeFileMeta(uuid, { item: sharedRootFileItem, parent })

			const offline = await createOffline()

			await offline.updateIndex()

			expect(await offline.isItemStored(sharedRootFileItem)).toBe(true)
		})

		it("storeDirectory handles null download result (abort) gracefully", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(uuid, "NullDownload")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			// One missing remote entry so the download path is taken at all.
			mockListing({
				files: [makeListingFile("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "a.txt", "a.txt", 1n)]
			})

			// Mock download to return undefined (aborted transfer)
			vi.mocked(transfers.download).mockImplementationOnce(async () => {
				return undefined as any
			})

			const offline = await createOffline()

			await offline.storeDirectory({ directory: dirItem, parent, skipIndexUpdate: true })

			// Nothing is committed on an aborted download — no meta, no index, and the partial
			// tree dir is cleaned up (an aborted initial store leaves zero residue).
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${uuid}/${uuid}.filenmeta`)).toBe(false)
			expect(fs.has(INDEX_FILE_URI)).toBe(false)
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${uuid}`)).toBe(false)
		})

		it("listFiles skips entries where meta file is missing but data file exists", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"

			// Write only the data file — no meta file
			writeFileData(uuid, "orphan-data.txt")

			const offline = await createOffline()
			const files = await offline.listFiles()

			expect(files).toHaveLength(0)
		})

		it("listFiles skips entries where meta file has zero size", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"

			// Write data file
			writeFileData(uuid, "zero-meta.txt")

			// Write zero-byte meta file
			const metaUri = `${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`

			fs.set(`${FILES_DIR_URI}/${uuid}`, "dir")
			fs.set(metaUri, new Uint8Array([]))

			const offline = await createOffline()
			const files = await offline.listFiles()

			expect(files).toHaveLength(0)
		})

		it("readDirectoryMeta returns null for valid serialized empty object", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"

			// Write a valid serialized encoding of {} (empty object)
			// This triggers the Object.keys(meta).length === 0 check
			fs.set(`${DIRECTORIES_DIR_URI}/${uuid}`, "dir")
			fs.set(`${DIRECTORIES_DIR_URI}/${uuid}/${uuid}.filenmeta`, new Uint8Array(new TextEncoder().encode(serialize({}))))

			const offline = await createOffline()
			const result = await offline.listDirectories()

			// Empty object meta should be skipped — directory should not appear
			expect(result.directories).toHaveLength(0)
		})

		it("readIndex handles zero-byte index file", async () => {
			// Write a zero-byte file at the index file path
			fs.set(BASE_DIR_URI, "dir")
			fs.set(FILES_DIR_URI, "dir")
			fs.set(DIRECTORIES_DIR_URI, "dir")
			fs.set(INDEX_FILE_URI, new Uint8Array([]))

			const offline = await createOffline()

			// Should not crash — zero-byte index triggers early return with empty index
			const stored = await offline.isItemStored(makeFileItem("11111111-1111-1111-1111-111111111111", "test.txt"))

			expect(stored).toBe(false)
		})

		it("findParentAnyDirWithContext returns null for file-type item in path", async () => {
			const topUuid = "11111111-1111-1111-1111-111111111111"
			const childFileUuid = "22222222-2222-2222-2222-222222222222"
			const nestedFileUuid = "33333333-3333-3333-3333-333333333333"
			const parent = makeParent("44444444-4444-4444-4444-444444444444")

			// Create a directory where one of the entries at a dirname position is a file, not a directory.
			// Put a file at path "/fakedir" and a file at path "/fakedir/nested.txt".
			// When listDirectories tries to find the parent for "/fakedir/nested.txt" it looks up
			// pathToItem["/fakedir"] — which is a file item. findParentAnyDirWithContext returns null,
			// so the nested entry is skipped.
			const fakeDir = makeFileItem(childFileUuid, "fakedir")
			const nestedFile = makeFileItem(nestedFileUuid, "nested.txt")

			writeDirectoryMeta(topUuid, {
				item: makeDirItem(topUuid, "Root"),
				parent,
				entries: makeEntries({
					"/fakedir": fakeDir,
					"/fakedir/nested.txt": nestedFile
				})
			})

			const offline = await createOffline()

			// List children of the top-level directory
			const topParent = new AnyDirWithContext.Normal(new AnyNormalDir.Dir({ uuid: topUuid } as unknown as Dir))
			const result = await offline.listDirectories(topParent)

			// "/fakedir" is a file type, so it appears in files but does NOT populate pathToItem.
			// "/fakedir/nested.txt" has dirname "/fakedir" which matches targetPath "/" => no,
			// its dirname is "/fakedir" not "/". But the direct children are at dirname "/".
			// Since "/fakedir" is a file type at the top level (dirname "/"), it shows as a file.
			// "/fakedir/nested.txt" has dirname "/fakedir" != "/" so it won't be a direct child.
			// The key test: if we list the children of the sub-level...
			// Actually the file at "/fakedir" won't be put into pathToItem (only dirs go there).
			// So if we try listing children of childFileUuid, no path maps to it => empty result.
			expect(result.files).toHaveLength(1)
			expect(result.files[0].item.data.uuid).toBe(childFileUuid)
			expect(result.directories).toHaveLength(0)

			// Now try listing children of the fake "directory" which is actually a file.
			// Since it's a file, it has no entry in pathToItem, so targetPath is undefined => empty.
			const fakeParent = new AnyDirWithContext.Normal(new AnyNormalDir.Dir({ uuid: childFileUuid } as unknown as Dir))
			const nestedResult = await offline.listDirectories(fakeParent)

			// The nested file under "/fakedir/nested.txt" should be skipped because
			// pathToItem["/fakedir"] doesn't exist (only dir types are added to pathToItem)
			expect(nestedResult.files).toHaveLength(0)
			expect(nestedResult.directories).toHaveLength(0)
		})
	})

	describe("overlap deduplication", () => {
		beforeEach(() => {
			fs.clear()
			vi.clearAllMocks()
		})

		it("removes standalone directory when parent is stored", async () => {
			const parentDirUuid = "11111111-1111-1111-1111-111111111111"
			const childDirUuid = "22222222-2222-2222-2222-222222222222"
			const parentDirItem = makeDirItem(parentDirUuid, "ParentDir")
			const childDirItem = makeDirItem(childDirUuid, "ChildDir")
			const parent = makeParent("33333333-3333-3333-3333-333333333333")
			const parentDataUri = `${DIRECTORIES_DIR_URI}/${parentDirUuid}`

			// Store child directory standalone first
			writeDirectoryMeta(childDirUuid, {
				item: childDirItem,
				parent,
				entries: {}
			})

			const offline = await createOffline()

			await offline.updateIndex()

			expect(await offline.isItemStored(childDirItem)).toBe(true)
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${childDirUuid}`)).toBe(true)

			// Now store the parent directory, whose remote listing contains the child
			mockListing({
				dirs: [makeListingDir(childDirUuid, "ChildDir", "ChildDir")]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				const destUri = destination instanceof File ? destination.uri : destination.uri

				fs.set(`${destUri}/ChildDir`, "dir")

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			await offline.storeDirectory({ directory: parentDirItem, parent })

			// Standalone child directory should be deleted
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${childDirUuid}/${childDirUuid}.filenmeta`)).toBe(false)

			// Parent should exist
			expect(fs.has(`${parentDataUri}/${parentDirUuid}.filenmeta`)).toBe(true)
		})

		it("removes standalone file when parent is stored", async () => {
			const parentDirUuid = "11111111-1111-1111-1111-111111111111"
			const childFileUuid = "22222222-2222-2222-2222-222222222222"
			const parentDirItem = makeDirItem(parentDirUuid, "ParentDir")
			const childFileItem = makeFileItem(childFileUuid, "child.txt")
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			// Store file standalone first
			writeFileData(childFileUuid, "child.txt")
			writeFileMeta(childFileUuid, { item: childFileItem, parent })

			const offline = await createOffline()

			await offline.updateIndex()

			expect(await offline.isItemStored(childFileItem)).toBe(true)
			expect(fs.has(`${FILES_DIR_URI}/${childFileUuid}`)).toBe(true)

			// Now store the parent directory, whose remote listing contains the file
			mockListing({
				files: [makeListingFile(childFileUuid, "child.txt", "child.txt", 3n)]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				const destUri = destination instanceof File ? destination.uri : destination.uri

				fs.set(`${destUri}/child.txt`, new Uint8Array([1, 2, 3]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			await offline.storeDirectory({ directory: parentDirItem, parent })

			// Standalone file directory should be deleted
			expect(fs.has(`${FILES_DIR_URI}/${childFileUuid}`)).toBe(false)
		})

		it("index reflects deduplicated state after parent store", async () => {
			const parentDirUuid = "11111111-1111-1111-1111-111111111111"
			const childDirUuid = "22222222-2222-2222-2222-222222222222"
			const childFileUuid = "33333333-3333-3333-3333-333333333333"
			const parentDirItem = makeDirItem(parentDirUuid, "ParentDir")
			const childDirItem = makeDirItem(childDirUuid, "ChildDir")
			const childFileItem = makeFileItem(childFileUuid, "child.txt")
			const parent = makeParent("44444444-4444-4444-4444-444444444444")

			// Store child dir and file standalone
			writeDirectoryMeta(childDirUuid, {
				item: childDirItem,
				parent,
				entries: {}
			})

			writeFileData(childFileUuid, "child.txt")
			writeFileMeta(childFileUuid, { item: childFileItem, parent })

			const offline = await createOffline()

			await offline.updateIndex()

			// Now store parent whose remote listing contains both
			mockListing({
				files: [makeListingFile(childFileUuid, "child.txt", "child.txt", 3n)],
				dirs: [makeListingDir(childDirUuid, "ChildDir", "ChildDir")]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				const destUri = destination instanceof File ? destination.uri : destination.uri

				fs.set(`${destUri}/ChildDir`, "dir")
				fs.set(`${destUri}/child.txt`, new Uint8Array([1, 2, 3]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			await offline.storeDirectory({ directory: parentDirItem, parent })

			// Standalone copies should be gone
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${childDirUuid}/${childDirUuid}.filenmeta`)).toBe(false)
			expect(fs.has(`${FILES_DIR_URI}/${childFileUuid}`)).toBe(false)

			// Index should have the parent directory
			const index = readIndex()

			expect(index.directories[parentDirUuid]).toBeDefined()

			// Parent meta should contain both child entries
			const metaUri = `${DIRECTORIES_DIR_URI}/${parentDirUuid}/${parentDirUuid}.filenmeta`
			const meta = deserialize(new TextDecoder().decode(fs.get(metaUri) as Uint8Array)) as DirectoryOfflineMeta
			const entryUuids = Object.values(meta.entries).map(e => e.item.data.uuid)

			expect(entryUuids).toContain(childDirUuid)
			expect(entryUuids).toContain(childFileUuid)
		})

		it("deeply nested: all standalone copies removed", async () => {
			const dirAUuid = "11111111-1111-1111-1111-111111111111"
			const dirBUuid = "22222222-2222-2222-2222-222222222222"
			const dirCUuid = "33333333-3333-3333-3333-333333333333"
			const dirA = makeDirItem(dirAUuid, "A")
			const dirB = makeDirItem(dirBUuid, "B")
			const dirC = makeDirItem(dirCUuid, "C")
			const parent = makeParent("44444444-4444-4444-4444-444444444444")

			// Store C standalone
			writeDirectoryMeta(dirCUuid, {
				item: dirC,
				parent,
				entries: {}
			})

			// Store B standalone
			writeDirectoryMeta(dirBUuid, {
				item: dirB,
				parent,
				entries: makeEntries({
					"/C": dirC
				})
			})

			const offline = await createOffline()

			await offline.updateIndex()

			expect(fs.has(`${DIRECTORIES_DIR_URI}/${dirCUuid}/${dirCUuid}.filenmeta`)).toBe(true)
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${dirBUuid}/${dirBUuid}.filenmeta`)).toBe(true)

			// Now store A whose remote listing contains B > C
			mockListing({
				dirs: [makeListingDir(dirBUuid, "B", "B"), makeListingDir(dirCUuid, "B/C", "C")]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				const destUri = destination instanceof File ? destination.uri : destination.uri

				fs.set(`${destUri}/B`, "dir")
				fs.set(`${destUri}/B/C`, "dir")

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			await offline.storeDirectory({ directory: dirA, parent })

			// Both standalone copies should be removed
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${dirBUuid}/${dirBUuid}.filenmeta`)).toBe(false)
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${dirCUuid}/${dirCUuid}.filenmeta`)).toBe(false)

			// A should exist
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${dirAUuid}/${dirAUuid}.filenmeta`)).toBe(true)
		})

		it("listDirectoriesRecursive returns no duplicates with overlapping data", async () => {
			const dirAUuid = "11111111-1111-1111-1111-111111111111"
			const dirBUuid = "22222222-2222-2222-2222-222222222222"
			const fileUuid = "33333333-3333-3333-3333-333333333333"
			const dirA = makeDirItem(dirAUuid, "A")
			const dirB = makeDirItem(dirBUuid, "B")
			const fileItem = makeFileItem(fileUuid, "data.txt")
			const parent = makeParent("44444444-4444-4444-4444-444444444444")

			// Simulate legacy state: both A and B are top-level, A contains B as a nested entry
			writeDirectoryMeta(dirAUuid, {
				item: dirA,
				parent,
				entries: makeEntries({
					"/B": dirB,
					"/B/data.txt": fileItem
				})
			})

			writeDirectoryMeta(dirBUuid, {
				item: dirB,
				parent,
				entries: makeEntries({
					"/data.txt": fileItem
				})
			})

			const offline = await createOffline()
			const result = await offline.listDirectoriesRecursive()

			// B should appear only once (dedup)
			const dirBEntries = result.directories.filter((d: { item: DriveItem }) => d.item.data.uuid === dirBUuid)

			expect(dirBEntries).toHaveLength(1)

			// data.txt should appear only once (dedup)
			const fileEntries = result.files.filter((f: { item: DriveItem }) => f.item.data.uuid === fileUuid)

			expect(fileEntries).toHaveLength(1)
		})

		it("listDirectoriesRecursive returns no duplicates after cleanup", async () => {
			const dirAUuid = "11111111-1111-1111-1111-111111111111"
			const dirBUuid = "22222222-2222-2222-2222-222222222222"
			const dirA = makeDirItem(dirAUuid, "A")
			const dirB = makeDirItem(dirBUuid, "B")
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			// After cleanup, only A exists on disk as top-level, with B as an entry
			// Write A with B as a nested entry (using properly formatted paths)
			writeDirectoryMeta(dirAUuid, {
				item: dirA,
				parent,
				entries: makeEntries({
					"/B": dirB
				})
			})

			const offline = await createOffline()
			const result = await offline.listDirectoriesRecursive()

			// A appears once as top-level, B appears once as nested entry
			const dirAEntries = result.directories.filter((d: { item: DriveItem }) => d.item.data.uuid === dirAUuid)
			const dirBEntries = result.directories.filter((d: { item: DriveItem }) => d.item.data.uuid === dirBUuid)

			expect(dirAEntries).toHaveLength(1)
			expect(dirBEntries).toHaveLength(1)
		})

		it("storeFile is no-op when file is inside stored parent", async () => {
			const parentDirUuid = "11111111-1111-1111-1111-111111111111"
			const childFileUuid = "22222222-2222-2222-2222-222222222222"
			const parentDirItem = makeDirItem(parentDirUuid, "ParentDir")
			const childFileItem = makeFileItem(childFileUuid, "child.txt")
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			// Store parent directory with child file in entries
			writeDirectoryMeta(parentDirUuid, {
				item: parentDirItem,
				parent,
				entries: makeEntries({
					"/child.txt": childFileItem
				})
			})

			fs.set(`${DIRECTORIES_DIR_URI}/${parentDirUuid}/child.txt`, new Uint8Array([1, 2, 3]))

			const offline = await createOffline()

			await offline.updateIndex()

			vi.mocked(transfers.download).mockClear()

			// Try to store the child file standalone — should be a no-op that still reports stored
			// (the file IS available offline inside its parent tree).
			await expect(offline.storeFile({ file: childFileItem, parent })).resolves.toBe(true)

			expect(transfers.download).not.toHaveBeenCalled()
		})

		it("storeDirectory is no-op when dir is inside stored parent", async () => {
			const parentDirUuid = "11111111-1111-1111-1111-111111111111"
			const childDirUuid = "22222222-2222-2222-2222-222222222222"
			const parentDirItem = makeDirItem(parentDirUuid, "ParentDir")
			const childDirItem = makeDirItem(childDirUuid, "ChildDir")
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			// Store parent directory with child dir in entries
			writeDirectoryMeta(parentDirUuid, {
				item: parentDirItem,
				parent,
				entries: makeEntries({
					"/ChildDir": childDirItem
				})
			})

			fs.set(`${DIRECTORIES_DIR_URI}/${parentDirUuid}/ChildDir`, "dir")

			const offline = await createOffline()

			await offline.updateIndex()

			vi.mocked(transfers.download).mockClear()

			// Try to store the child directory standalone — should be a no-op
			await offline.storeDirectory({ directory: childDirItem, parent })

			expect(transfers.download).not.toHaveBeenCalled()
		})
	})

	describe("orphan sweep — degraded-listing safety", () => {
		const topUuid = "aa000000-0000-0000-0000-0000000000aa"
		const keepUuid = "bb000000-0000-0000-0000-0000000000bb"

		function setupBrokenTreeWithUnlistedSubtree(): { dirItem: DriveItem; parent: ReturnType<typeof makeParent> } {
			const dirItem = makeDirItem(topUuid, "BrokenTree")
			const parent = makeParent("cc000000-0000-0000-0000-0000000000cc")

			// A stored tree whose .filenmeta is MISSING (the broken-tree state healBrokenTrees repairs)
			// → readDirectoryMeta returns null → metaWasUnreadable, existingEntries empty.
			fs.set(`${DIRECTORIES_DIR_URI}/${topUuid}`, "dir")
			// The entry the listing WILL return — its bytes are present so verify-after-download passes.
			fs.set(`${DIRECTORIES_DIR_URI}/${topUuid}/keep.txt`, new Uint8Array([1, 2, 3]))
			// An on-disk subtree the listing OMITS. The orphan sweep deletes on absence from the
			// committed keep-set — this is the data the bug silently destroyed.
			fs.set(`${DIRECTORIES_DIR_URI}/${topUuid}/SubA`, "dir")
			fs.set(`${DIRECTORIES_DIR_URI}/${topUuid}/SubA/orphan.txt`, new Uint8Array([9, 9, 9]))

			return { dirItem, parent }
		}

		it("does NOT sweep an unlisted on-disk subtree on a DEGRADED pass over a broken (meta-less) tree", async () => {
			const { dirItem, parent } = setupBrokenTreeWithUnlistedSubtree()

			// Degraded listing returns ONLY keep.txt — SubA is silently absent (scan error).
			mockDegradedListing({ files: [makeListingFile(keepUuid, "keep.txt", "keep.txt", 3n)] })

			const offline = await createOffline()

			await offline.reconcileTree({ directory: dirItem, parent })

			// The unlisted subtree's bytes MUST survive — a degraded listing's absences are not
			// evidence of deletion, and the verified-union can't protect them (meta unreadable).
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${topUuid}/SubA/orphan.txt`)).toBe(true)
			// The listed entry is still kept.
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${topUuid}/keep.txt`)).toBe(true)
		})

		it("STILL sweeps an unlisted on-disk subtree on a CLEAN pass over a broken (meta-less) tree", async () => {
			const { dirItem, parent } = setupBrokenTreeWithUnlistedSubtree()

			// Clean listing (no scan error) → absences ARE authoritative → orphan cleanup proceeds.
			mockListing({ files: [makeListingFile(keepUuid, "keep.txt", "keep.txt", 3n)] })

			const offline = await createOffline()

			await offline.reconcileTree({ directory: dirItem, parent })

			// The fix only DEFERS the sweep on degraded passes; on a clean pass it still removes the
			// genuinely-orphaned subtree.
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${topUuid}/SubA/orphan.txt`)).toBe(false)
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${topUuid}/keep.txt`)).toBe(true)
		})
	})

	describe("updateIndex / clearBarrier participation", () => {
		it("updateIndex() participates in the clearBarrier — it waits behind an active exclusive clear", async () => {
			const offline = await createOffline()
			const barrier = (offline as unknown as { clearBarrier: { runExclusive: (fn: () => Promise<void>) => Promise<void> } })
				.clearBarrier

			const order: string[] = []
			let releaseExclusive!: () => void
			const exclusiveGate = new Promise<void>(resolve => {
				releaseExclusive = resolve
			})

			// Hold the barrier exclusively, exactly as clearAll() does while it wipes the directory.
			const exclusive = barrier.runExclusive(async () => {
				await exclusiveGate

				order.push("exclusive")
			})

			// updateIndex must block on clearBarrier.enter() until the exclusive section finishes —
			// otherwise its disk-scan-then-write could resurrect a stale index after a wipe.
			const update = offline.updateIndex().then(() => {
				order.push("updateIndex")
			})

			// Give the (unblocked) buggy path a full macrotask to wrongly finish first.
			await new Promise(resolve => setTimeout(resolve, 0))

			releaseExclusive()

			await Promise.all([exclusive, update])

			expect(order).toEqual(["exclusive", "updateIndex"])
		})

		it("the in-barrier index rebuild does NOT take the clearBarrier (an in-barrier caller can't deadlock a clear)", async () => {
			const offline = await createOffline()
			const barrier = (offline as unknown as { clearBarrier: { runExclusive: (fn: () => Promise<void>) => Promise<void> } })
				.clearBarrier

			let releaseExclusive!: () => void
			const exclusiveGate = new Promise<void>(resolve => {
				releaseExclusive = resolve
			})

			const exclusive = barrier.runExclusive(async () => {
				await exclusiveGate
			})

			// rebuildIndex() is what reconcileTree/storeFile/removeItem call WHILE already holding the
			// barrier — it must run to completion even while a clear is exclusive, or those callers
			// would deadlock a queued clearAll (runExclusive waits for them to drain while they block
			// on enter()).
			let rebuildDone = false
			const rebuild = (offline as unknown as { rebuildIndex: () => Promise<void> }).rebuildIndex().then(() => {
				rebuildDone = true
			})

			await new Promise(resolve => setTimeout(resolve, 0))

			expect(rebuildDone).toBe(true)

			releaseExclusive()

			await Promise.all([exclusive, rebuild])
		})
	})

	describe("clearAll", () => {
		it("deletes every offline file and directory, then rebuilds an empty index", async () => {
			const fileUuid = "ff111111-ffff-1111-ffff-111111111111"
			const dirUuid = "dd222222-dddd-2222-dddd-222222222222"
			const fileItem = makeFileItem(fileUuid, "doc.txt")
			const dirItem = makeDirItem(dirUuid, "Folder")
			const parent = makeParent("00000000-0000-0000-0000-000000000000")

			writeFileMeta(fileUuid, { item: fileItem, parent })
			writeFileData(fileUuid, "doc.txt")
			writeDirectoryMeta(dirUuid, { item: dirItem, parent, entries: {} })

			const offline = await createOffline()

			await offline.updateIndex()
			await offline.clearAll()

			expect(fs.has(`${FILES_DIR_URI}/${fileUuid}`)).toBe(false)
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${dirUuid}`)).toBe(false)
			expect(fs.get(FILES_DIR_URI)).toBe("dir")
			expect(fs.get(DIRECTORIES_DIR_URI)).toBe("dir")

			const index = readIndex()

			expect(Object.keys(index.files).length).toBe(0)
			expect(Object.keys(index.directories).length).toBe(0)
		})

		it("is idempotent — calling on an empty store does not throw", async () => {
			const offline = await createOffline()

			await expect(offline.clearAll()).resolves.toBeUndefined()
			await expect(offline.clearAll()).resolves.toBeUndefined()
			expect(fs.get(FILES_DIR_URI)).toBe("dir")
			expect(fs.get(DIRECTORIES_DIR_URI)).toBe("dir")
		})

		// Regression: a meta written by the old sync() rename branch had only
		// {item, parent} — no `entries` field. Object.values(meta.entries) threw a
		// TypeError, preventing clearAll() from completing and leaving orphaned disk usage
		// that could never be reclaimed from the UI.
		it("does not crash when a directory meta is missing the entries field (legacy corrupt meta)", async () => {
			const dirUuid = "dd333333-dddd-3333-dddd-333333333333"
			const dirItem = makeDirItem(dirUuid, "CorruptMeta")
			const parent = makeParent("00000000-0000-0000-0000-000000000001")

			// Write a meta that deliberately omits the `entries` field, simulating
			// what the old sync() rename branch wrote ({item, parent} only).
			const corruptMeta = { item: dirItem, parent }

			const metaUri = `${DIRECTORIES_DIR_URI}/${dirUuid}/${dirUuid}.filenmeta`

			fs.set(`${DIRECTORIES_DIR_URI}/${dirUuid}`, "dir")
			fs.set(metaUri, new Uint8Array(new TextEncoder().encode(serialize(corruptMeta))))

			const offline = await createOffline()

			await offline.updateIndex()

			// clearAll must not throw even though meta.entries is undefined
			await expect(offline.clearAll()).resolves.not.toThrow()

			// After clearAll the directory should be gone
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${dirUuid}`)).toBe(false)
		})

		it("reads false for every previously stored item after clearAll", async () => {
			const fileUuid = "ff111111-ffff-1111-ffff-111111111111"
			const dirUuid = "dd222222-dddd-2222-dddd-222222222222"
			const fileItem = makeFileItem(fileUuid, "doc.txt")
			const dirItem = makeDirItem(dirUuid, "Folder")
			const parent = makeParent("00000000-0000-0000-0000-000000000000")

			writeFileMeta(fileUuid, { item: fileItem, parent })
			writeFileData(fileUuid, "doc.txt")
			writeDirectoryMeta(dirUuid, { item: dirItem, parent, entries: {} })

			const offline = await createOffline()

			await offline.updateIndex()

			expect(offline.isItemStoredSync(fileItem)).toBe(true)
			expect(offline.isItemStoredSync(dirItem)).toBe(true)

			await offline.clearAll()

			expect(offline.isItemStoredSync(fileItem)).toBe(false)
			expect(offline.isItemStoredSync(dirItem)).toBe(false)
		})
	})

	describe("size", () => {
		it("returns zero counts when nothing is stored", async () => {
			const offline = await createOffline()

			const result = await offline.size()

			expect(result.size).toBe(0)
			expect(result.files).toBe(0)
			expect(result.dirs).toBe(0)
		})

		it("counts indexed entries and sums all on-disk bytes", async () => {
			const fileUuid = "11111111-1111-1111-1111-111111111111"
			const dirUuid = "22222222-2222-2222-2222-222222222222"
			const fileItem = makeFileItem(fileUuid, "doc.txt")
			const dirItem = makeDirItem(dirUuid, "Folder")
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			writeFileMeta(fileUuid, { item: fileItem, parent })
			writeFileData(fileUuid, "doc.txt", new Uint8Array(new Array(10).fill(0)))
			writeDirectoryMeta(dirUuid, { item: dirItem, parent, entries: {} })

			// Add a nested file under the stored directory to simulate the recursive walk.
			fs.set(`${DIRECTORIES_DIR_URI}/${dirUuid}/nested.bin`, new Uint8Array(new Array(20).fill(0)))

			const offline = await createOffline()

			await offline.updateIndex()

			const result = await offline.size()

			expect(result.files).toBe(1)
			expect(result.dirs).toBe(1)
			// size includes every file under files/ and directories/ (data + sidecars).
			expect(result.size).toBeGreaterThanOrEqual(10 + 20)
		})
	})

	// Verify that the @/lib/sdkUnwrap mock stubs return the
	// same shape that offline.ts relies on. Each assertion targets only the fields
	// that offline.ts actually reads — not the full real API — so the tests protect
	// against drift without re-implementing the real tag-switching logic.
	describe("sdkUnwrap mock contract alignment", () => {
		it("unwrapFileMeta: Decoded tag yields non-null meta with correct fields", async () => {
			const { unwrapFileMeta } = await import("@/lib/sdkUnwrap")
			const input = {
				uuid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
				meta: { tag: "Decoded", inner: [{ name: "report.pdf", size: 500n, modified: 2000, created: 1000 }] }
			}

			const result = vi.mocked(unwrapFileMeta)(input as any)

			// offline.ts checks result.meta !== null before using name / modified
			expect(result.meta).not.toBeNull()
			expect(result.meta?.name).toBe("report.pdf")
			expect(result.meta?.modified).toBe(2000)
			// offline.ts reads result.file.uuid for UUID-based map lookups
			expect(result.file).toBe(input)
			expect((result.file as unknown as typeof input).uuid).toBe("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")
		})

		it("unwrapFileMeta: non-Decoded tag yields null meta (undecryptable path)", async () => {
			const { unwrapFileMeta } = await import("@/lib/sdkUnwrap")
			const input = {
				uuid: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
				meta: { tag: "Encrypted", inner: ["ciphertext"] }
			}

			const result = vi.mocked(unwrapFileMeta)(input as any)

			// offline.ts guards: if (!unwrapped.meta) { continue }
			expect(result.meta).toBeNull()
			expect(result.undecryptable).toBe(true)
		})

		it("unwrapDirMeta: Decoded tag yields non-null meta with name and uuid", async () => {
			const { unwrapDirMeta } = await import("@/lib/sdkUnwrap")
			const input = {
				uuid: "cccccccc-cccc-cccc-cccc-cccccccccccc",
				meta: { tag: "Decoded", inner: [{ name: "ProjectDir" }] }
			}

			const result = vi.mocked(unwrapDirMeta)(input as any)

			// offline.ts reads result.meta?.name and result.uuid
			expect(result.meta).not.toBeNull()
			expect(result.meta?.name).toBe("ProjectDir")
			expect(result.uuid).toBe("cccccccc-cccc-cccc-cccc-cccccccccccc")
		})

		it("unwrapDirMeta: non-Decoded tag yields null meta", async () => {
			const { unwrapDirMeta } = await import("@/lib/sdkUnwrap")
			const input = {
				uuid: "dddddddd-dddd-dddd-dddd-dddddddddddd",
				meta: { tag: "Encrypted", inner: ["blob"] }
			}

			const result = vi.mocked(unwrapDirMeta)(input as any)

			// offline.ts guards: if (!unwrapped.meta) { continue }
			expect(result.meta).toBeNull()
			expect(result.undecryptable).toBe(true)
			// uuid is still returned even for undecryptable dirs
			expect(result.uuid).toBe("dddddddd-dddd-dddd-dddd-dddddddddddd")
		})

		it("unwrappedFileIntoDriveItem: produces type:'file' DriveItem with correct uuid and decryptedMeta", async () => {
			const { unwrapFileMeta, unwrappedFileIntoDriveItem } = await import("@/lib/sdkUnwrap")
			const sdkFile = {
				uuid: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee",
				meta: { tag: "Decoded", inner: [{ name: "data.csv", size: 1024n, modified: 3000, created: 2000 }] }
			}

			const unwrapped = vi.mocked(unwrapFileMeta)(sdkFile as any)
			const driveItem = vi.mocked(unwrappedFileIntoDriveItem)(unwrapped as any)

			// offline.ts uses driveItem.type and driveItem.data.uuid / driveItem.data.decryptedMeta
			expect(driveItem.type).toBe("file")
			expect(driveItem.data.uuid).toBe("eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee")
			expect(driveItem.data.decryptedMeta?.name).toBe("data.csv")
		})

		it("unwrappedFileIntoDriveItem: null meta yields null decryptedMeta (undecryptable file)", async () => {
			const { unwrappedFileIntoDriveItem } = await import("@/lib/sdkUnwrap")
			const unwrapped = {
				file: { uuid: "ffffffff-ffff-ffff-ffff-ffffffffffff" },
				meta: null,
				undecryptable: true,
				shared: false,
				root: false
			}

			const driveItem = vi.mocked(unwrappedFileIntoDriveItem)(unwrapped as any)

			expect(driveItem.type).toBe("file")
			expect(driveItem.data.decryptedMeta).toBeNull()
			expect(driveItem.data.undecryptable).toBe(true)
		})

		it("unwrappedDirIntoDriveItem: produces type:'directory' DriveItem with correct uuid and name", async () => {
			const { unwrapDirMeta, unwrappedDirIntoDriveItem } = await import("@/lib/sdkUnwrap")
			const sdkDir = {
				uuid: "11111111-2222-3333-4444-555555555555",
				meta: { tag: "Decoded", inner: [{ name: "Archive" }] }
			}

			const unwrapped = vi.mocked(unwrapDirMeta)(sdkDir as any)
			const driveItem = vi.mocked(unwrappedDirIntoDriveItem)(unwrapped as any)

			expect(driveItem.type).toBe("directory")
			expect(driveItem.data.uuid).toBe("11111111-2222-3333-4444-555555555555")
			expect(driveItem.data.decryptedMeta?.name).toBe("Archive")
		})

		it("unwrappedDirIntoDriveItem: null meta yields null decryptedMeta (undecryptable dir)", async () => {
			const { unwrappedDirIntoDriveItem } = await import("@/lib/sdkUnwrap")
			const unwrapped = {
				dir: { uuid: "aaaabbbb-cccc-dddd-eeee-ffffaaaabbbb" },
				uuid: "aaaabbbb-cccc-dddd-eeee-ffffaaaabbbb",
				meta: null,
				undecryptable: true,
				shared: false
			}

			const driveItem = vi.mocked(unwrappedDirIntoDriveItem)(unwrapped as any)

			expect(driveItem.type).toBe("directory")
			expect(driveItem.data.decryptedMeta).toBeNull()
			expect(driveItem.data.undecryptable).toBe(true)
		})

		it("unwrapAnyDirUuid: Normal.Dir path extracts uuid from inner[0].inner[0].uuid", async () => {
			const { unwrapAnyDirUuid } = await import("@/lib/sdkUnwrap")
			// Matches the shape produced by makeParent(): AnyDirWithContext.Normal(AnyNormalDir.Dir({uuid}))
			// tag: "Normal", inner: [AnyNormalDir.Dir], inner[0].inner: [Dir { uuid }]
			const normalDir = {
				tag: "Normal",
				inner: [{ tag: "Dir", inner: [{ uuid: "99999999-8888-7777-6666-555555555555" }] }]
			}

			const uuid = vi.mocked(unwrapAnyDirUuid)(normalDir as any)

			// offline.ts uses this uuid to resolve parents during sync
			expect(uuid).toBe("99999999-8888-7777-6666-555555555555")
		})

		it("unwrapAnyDirUuid: null/undefined input returns null (not a uuid)", async () => {
			const { unwrapAnyDirUuid } = await import("@/lib/sdkUnwrap")

			expect(vi.mocked(unwrapAnyDirUuid)(null as any)).toBeNull()
			expect(vi.mocked(unwrapAnyDirUuid)(undefined as any)).toBeNull()
		})
	})

	describe("isItemStoredSync", () => {
		it("returns undefined while the index is not in memory, then seeds it from disk once", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "cold.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: { [uuid]: { item: fileItem, parent } },
				directories: {}
			})

			const offline = await createOffline()

			mockBumpStoredVersion.mockClear()

			expect(offline.isItemStoredSync(fileItem)).toBeUndefined()

			await vi.waitFor(() => {
				expect(offline.isItemStoredSync(fileItem)).toBe(true)
			})

			expect(mockBumpStoredVersion).toHaveBeenCalledTimes(1)
		})

		it("returns false for an item that is not in the index", async () => {
			writeIndex({ files: {}, directories: {} })

			const offline = await createOffline()
			const item = makeFileItem("99999999-9999-9999-9999-999999999999", "absent.txt")

			await offline.isItemStored(item)

			expect(offline.isItemStoredSync(item)).toBe(false)
		})

		it("matches isItemStored for a stored file", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "warm.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeIndex({
				files: { [uuid]: { item: fileItem, parent } },
				directories: {}
			})

			const offline = await createOffline()

			expect(await offline.isItemStored(fileItem)).toBe(true)
			expect(offline.isItemStoredSync(fileItem)).toBe(true)
		})
	})

	describe("storeFile signal propagation", () => {
		it("aborting the caller's signal aborts the signal passed to transfers.download", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const fileItem = makeFileItem(uuid, "signaled.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")
			const controller = new AbortController()
			const observed: (boolean | undefined)[] = []

			// Combined with the store's own cancel signal, so not the same instance.
			vi.mocked(transfers.download).mockImplementationOnce(async ({ signal }) => {
				observed.push(signal?.aborted)

				controller.abort()

				observed.push(signal?.aborted)

				return null
			})

			const offline = await createOffline()

			await expect(offline.storeFile({ file: fileItem, parent, signal: controller.signal })).resolves.toBe(false)

			expect(observed).toEqual([false, true])
		})

		it("resolves false without downloading or touching the disk when called with an already-aborted signal", async () => {
			const uuid = "22222222-2222-2222-2222-222222222222"
			const fileItem = makeFileItem(uuid, "aborted.txt")
			const parent = makeParent("33333333-3333-3333-3333-333333333333")

			const controller = new AbortController()

			controller.abort()

			const offline = await createOffline()

			await expect(offline.storeFile({ file: fileItem, parent, signal: controller.signal })).resolves.toBe(false)

			expect(transfers.download).not.toHaveBeenCalled()
			expect(fs.has(`${FILES_DIR_URI}/${uuid}`)).toBe(false)
		})
	})

	describe("redownloadStandaloneFile", () => {
		const uuid = "11111111-1111-1111-1111-111111111111"
		const healParentUuid = "22222222-2222-2222-2222-222222222222"

		it("re-downloads to the exact data path, rewrites the meta, and invalidates caches", async () => {
			const fileItem = makeFileItem(uuid, "heal.txt")
			const parent = makeParent(healParentUuid)

			// Stored per meta + index, but the data file on disk is gone (heal scenario).
			writeFileMeta(uuid, { item: fileItem, parent })
			writeIndex({
				files: { [uuid]: { item: fileItem, parent } },
				directories: {}
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }) => {
				if (destination instanceof File) {
					destination.writeSync(new Uint8Array([7, 7, 7]))
				}

				return { files: [], directories: [] }
			})

			const offline = await createOffline()

			expect(await offline.isItemStored(fileItem)).toBe(true)

			const mutationCounterBefore = offline.mutationCounter

			await expect(offline.redownloadStandaloneFile({ item: fileItem, parent })).resolves.toBe(true)

			expect(transfers.download).toHaveBeenCalledTimes(1)
			expect(Array.from(fs.get(`${FILES_DIR_URI}/${uuid}/heal.txt`) as Uint8Array)).toEqual([7, 7, 7])

			// Meta was rewritten on success.
			const meta = deserialize(
				new TextDecoder().decode(fs.get(`${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`) as Uint8Array)
			) as FileOrDirectoryOfflineMeta

			expect(meta.item.data.uuid).toBe(uuid)

			// Caches were invalidated after the heal.
			expect(offline.mutationCounter).toBeGreaterThan(mutationCounterBefore)
		})

		it("keeps the meta byte-identical and the data dir intact when the download fails", async () => {
			const fileItem = makeFileItem(uuid, "heal.txt")
			const parent = makeParent(healParentUuid)

			writeFileMeta(uuid, { item: fileItem, parent })

			const metaBefore = fs.get(`${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`)

			vi.mocked(transfers.download).mockRejectedValueOnce(new Error("Network error"))

			const offline = await createOffline()

			await expect(offline.redownloadStandaloneFile({ item: fileItem, parent })).rejects.toThrow("Network error")

			// The meta survives byte-identical and the data dir is NOT deleted — the item stays
			// listed offline so the next sync pass retries the heal.
			expect(fs.has(`${FILES_DIR_URI}/${uuid}`)).toBe(true)
			expect(fs.get(`${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`)).toBe(metaBefore)
		})

		it("resolves false and leaves the meta untouched when the download aborts (null result)", async () => {
			const fileItem = makeFileItem(uuid, "heal.txt")
			const parent = makeParent(healParentUuid)

			writeFileMeta(uuid, { item: fileItem, parent })

			const metaBefore = fs.get(`${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`)

			vi.mocked(transfers.download).mockResolvedValueOnce(null as any)

			const offline = await createOffline()

			await expect(offline.redownloadStandaloneFile({ item: fileItem, parent })).resolves.toBe(false)

			expect(fs.get(`${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`)).toBe(metaBefore)
		})

		it("removes a stale old-name data file while the meta survives (renamed-stale cleanup)", async () => {
			const oldItem = makeFileItem(uuid, "old-name.txt")
			const renamedItem = makeFileItem(uuid, "new-name.txt")
			const parent = makeParent(healParentUuid)

			// Meta + data still carry the old name; the heal is called with the renamed item.
			writeFileMeta(uuid, { item: oldItem, parent })
			writeFileData(uuid, "old-name.txt")

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }) => {
				if (destination instanceof File) {
					destination.writeSync(new Uint8Array([1, 2]))
				}

				return { files: [], directories: [] }
			})

			const offline = await createOffline()

			await offline.redownloadStandaloneFile({ item: renamedItem, parent })

			expect(fs.has(`${FILES_DIR_URI}/${uuid}/old-name.txt`)).toBe(false)
			expect(Array.from(fs.get(`${FILES_DIR_URI}/${uuid}/new-name.txt`) as Uint8Array)).toEqual([1, 2])

			const meta = deserialize(
				new TextDecoder().decode(fs.get(`${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`) as Uint8Array)
			) as FileOrDirectoryOfflineMeta

			expect(meta.item.data.decryptedMeta?.name).toBe("new-name.txt")
		})

		it("throws for non-file items and missing decrypted meta", async () => {
			const offline = await createOffline()
			const parent = makeParent(healParentUuid)

			await expect(offline.redownloadStandaloneFile({ item: makeDirItem(uuid, "not-a-file"), parent })).rejects.toThrow(
				"Item not of type file"
			)

			const noMetaFile = {
				type: "file",
				data: {
					uuid,
					decryptedMeta: null,
					undecryptable: false
				}
			} as unknown as DriveItem

			await expect(offline.redownloadStandaloneFile({ item: noMetaFile, parent })).rejects.toThrow("File missing decrypted meta")
		})
	})

	describe("reconcileTree", () => {
		const treeUuid = "11111111-1111-1111-1111-111111111111"
		const parentUuid = "99999999-9999-9999-9999-999999999999"
		const fileAUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
		const fileBUuid = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
		const subDirUuid = "cccccccc-cccc-cccc-cccc-cccccccccccc"
		const treeUri = `${DIRECTORIES_DIR_URI}/${treeUuid}`

		function seedTree({ entries, disk }: { entries: DirectoryOfflineMeta["entries"]; disk: Record<string, Uint8Array | "dir"> }): {
			dirItem: DriveItem
			parent: ReturnType<typeof makeParent>
		} {
			const dirItem = makeDirItem(treeUuid, "Tree")
			const parent = makeParent(parentUuid)

			writeDirectoryMeta(treeUuid, {
				item: dirItem,
				parent,
				entries
			})

			for (const relPath in disk) {
				const value = disk[relPath]

				if (value !== undefined) {
					fs.set(`${treeUri}${relPath}`, value)
				}
			}

			return { dirItem, parent }
		}

		function readTreeMeta(): DirectoryOfflineMeta {
			return deserialize(new TextDecoder().decode(fs.get(`${treeUri}/${treeUuid}.filenmeta`) as Uint8Array)) as DirectoryOfflineMeta
		}

		it("is a no-op fixed point when nothing changed (zero downloads, zero writes)", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 3n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				disk: { "/a.txt": new Uint8Array([1, 2, 3]) }
			})

			const offline = await createOffline()

			// First pass establishes the canonical serialized meta (entry items come from the listing).
			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })

			const firstErrors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(firstErrors).toEqual([])

			const metaAfterFirst = fs.get(`${treeUri}/${treeUuid}.filenmeta`)

			// Second pass with the identical listing must be a pure no-op: same meta bytes (by
			// reference — never rewritten), no download.
			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })

			const secondErrors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(secondErrors).toEqual([])
			expect(fs.get(`${treeUri}/${treeUuid}.filenmeta`)).toBe(metaAfterFirst)
			expect(transfers.download).not.toHaveBeenCalled()
		})

		it("moves a renamed entry in place without downloading (uuid stable ⟹ identical bytes)", async () => {
			const fileItem = makeFileItem(fileAUuid, "old.txt", 3n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/old.txt": fileItem }),
				disk: { "/old.txt": new Uint8Array([1, 2, 3]) }
			})

			const offline = await createOffline()

			// Remote: same uuid, new path.
			mockListing({ files: [makeListingFile(fileAUuid, "new.txt", "new.txt", 3n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(transfers.download).not.toHaveBeenCalled()
			expect(fs.has(`${treeUri}/old.txt`)).toBe(false)
			expect(Array.from(fs.get(`${treeUri}/new.txt`) as Uint8Array)).toEqual([1, 2, 3])

			const meta = readTreeMeta()

			expect(meta.entries[fileAUuid]?.path).toBe("/new.txt")
		})

		it("moves a nested entry into a renamed directory (two-phase, no download)", async () => {
			const subDirItem = makeDirItem(subDirUuid, "sub")
			const fileItem = makeFileItem(fileAUuid, "f.txt", 2n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({
					"/sub": subDirItem,
					"/sub/f.txt": fileItem
				}),
				disk: {
					"/sub": "dir",
					"/sub/f.txt": new Uint8Array([5, 6])
				}
			})

			const offline = await createOffline()

			// Remote: the directory was renamed sub → renamed; the child travels inside it.
			mockListing({
				files: [makeListingFile(fileAUuid, "renamed/f.txt", "f.txt", 2n)],
				dirs: [makeListingDir(subDirUuid, "renamed", "renamed")]
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(transfers.download).not.toHaveBeenCalled()
			expect(fs.get(`${treeUri}/renamed`)).toBe("dir")
			expect(Array.from(fs.get(`${treeUri}/renamed/f.txt`) as Uint8Array)).toEqual([5, 6])
			expect(fs.has(`${treeUri}/sub`)).toBe(false)

			const meta = readTreeMeta()

			expect(meta.entries[subDirUuid]?.path).toBe("/renamed")
			expect(meta.entries[fileAUuid]?.path).toBe("/renamed/f.txt")
		})

		it("deletes only-local entries when the listing is clean", async () => {
			const keepItem = makeFileItem(fileAUuid, "keep.txt", 1n)
			const goneItem = makeFileItem(fileBUuid, "gone.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({
					"/keep.txt": keepItem,
					"/gone.txt": goneItem
				}),
				disk: {
					"/keep.txt": new Uint8Array([1]),
					"/gone.txt": new Uint8Array([2])
				}
			})

			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "keep.txt", "keep.txt", 1n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(fs.has(`${treeUri}/keep.txt`)).toBe(true)
			expect(fs.has(`${treeUri}/gone.txt`)).toBe(false)

			const meta = readTreeMeta()

			expect(meta.entries[fileBUuid]).toBeUndefined()
			expect(meta.entries[fileAUuid]?.path).toBe("/keep.txt")
		})

		// Crash convergence: a previous pass deleted the bytes, then crashed BEFORE the meta
		// rewrite. The stale meta still lists the uuid and the remote also lacks it — an
		// INDEX-ONLY pass trusts the meta, plans the delete again, the executor's exists-guard
		// silently no-ops on the already-gone target, and the commit rewrites the meta without
		// the uuid. No download, no errors — the tree converges instead of erroring forever.
		it("converges a crashed delete on an INDEX-ONLY pass — stale meta entry with no bytes and no remote is dropped via a no-op delete", async () => {
			const keepItem = makeFileItem(fileAUuid, "keep.txt", 1n)
			const goneItem = makeFileItem(fileBUuid, "gone.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({
					"/keep.txt": keepItem,
					"/gone.txt": goneItem
				}),
				// The crashed pass already deleted /gone.txt — only the meta still claims it.
				disk: { "/keep.txt": new Uint8Array([1]) }
			})

			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "keep.txt", "keep.txt", 1n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(transfers.download).not.toHaveBeenCalled()
			expect(fs.has(`${treeUri}/keep.txt`)).toBe(true)

			const meta = readTreeMeta()

			expect(meta.entries[fileBUuid]).toBeUndefined()
			expect(meta.entries[fileAUuid]?.path).toBe("/keep.txt")
		})

		// Crash convergence: a previous pass MOVED the bytes /old.txt → /new.txt, then crashed
		// before the meta rewrite (both move phases completed — no .sync-tmp residue). The stale
		// meta still says /old.txt, so an INDEX-ONLY pass plans the same move again; the executor
		// finds the move SOURCE missing and silently skips both phases (the occupied destination
		// is never touched — no throw), and the commit records the remote path. Pins the
		// exists-guard executor semantics the design's crash-anywhere convergence relies on.
		it("converges a crashed move on an INDEX-ONLY pass — re-planned move no-ops on the missing source and the meta lands on the remote path", async () => {
			const fileItem = makeFileItem(fileAUuid, "old.txt", 3n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/old.txt": fileItem }),
				// The crashed pass already placed the bytes at the destination.
				disk: { "/new.txt": new Uint8Array([1, 2, 3]) }
			})

			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "new.txt", "new.txt", 3n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(transfers.download).not.toHaveBeenCalled()
			// Bytes untouched at the destination, no source resurrection, no temp residue.
			expect(Array.from(fs.get(`${treeUri}/new.txt`) as Uint8Array)).toEqual([1, 2, 3])
			expect(fs.has(`${treeUri}/old.txt`)).toBe(false)
			expect(fs.has(`${treeUri}/.sync-tmp-${fileAUuid}`)).toBe(false)

			const meta = readTreeMeta()

			expect(meta.entries[fileAUuid]?.path).toBe("/new.txt")
		})

		// Crash convergence for an interrupted SWAP (a.bin ↔ b.bin, different sizes): phase 2
		// placed A's bytes at /b.bin, then the pass crashed before placing B and B's extraction
		// temp was cleaned. The stale meta still claims the pre-swap paths. A THOROUGH pass stats
		// both meta paths — A's old path is empty and /b.bin size-mismatches B — so the planner
		// classifies BOTH uuids as missing (neither is physically present at its meta path: no
		// move ops at all) and ONE hash-idempotent download heals the tree: A's correct bytes at
		// /b.bin are skipped untouched, only B transfers to /a.bin.
		it("converges a crashed swap (different sizes) on a THOROUGH pass — both entries classified missing, exactly one download, meta lands on the swapped remote paths", async () => {
			const itemA = makeFileItem(fileAUuid, "a.bin", 3n)
			const itemB = makeFileItem(fileBUuid, "b.bin", 5n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({
					"/a.bin": itemA,
					"/b.bin": itemB
				}),
				// Crash state: A's 3 bytes already sit at /b.bin, nothing at /a.bin, no temps.
				disk: { "/b.bin": new Uint8Array([1, 2, 3]) }
			})

			const offline = await createOffline()

			// Remote: the swap — A now lives at /b.bin (3 bytes), B at /a.bin (5 bytes).
			mockListing({
				files: [makeListingFile(fileAUuid, "b.bin", "b.bin", 3n), makeListingFile(fileBUuid, "a.bin", "a.bin", 5n)]
			})

			// Hash-idempotent downloader: /b.bin already holds A's correct bytes (skipped, never
			// rewritten); only B's bytes are written to /a.bin.
			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				fs.set(`${(destination as { uri: string }).uri}/a.bin`, new Uint8Array([9, 9, 9, 9, 9]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true, thorough: true })

			// End state: both entries at their remote paths with correct sizes, exactly one
			// download, meta committed.
			expect(errors).toEqual([])
			expect(transfers.download).toHaveBeenCalledTimes(1)
			expect(Array.from(fs.get(`${treeUri}/b.bin`) as Uint8Array)).toEqual([1, 2, 3])
			expect(Array.from(fs.get(`${treeUri}/a.bin`) as Uint8Array)).toEqual([9, 9, 9, 9, 9])

			const meta = readTreeMeta()

			expect(meta.entries[fileAUuid]?.path).toBe("/b.bin")
			expect(meta.entries[fileBUuid]?.path).toBe("/a.bin")
		})

		it("skips deletions and returns a degraded marker when the listing reports scan errors (fixed point, no download)", async () => {
			const keepItem = makeFileItem(fileAUuid, "keep.txt", 1n)
			const goneItem = makeFileItem(fileBUuid, "undecryptable.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({
					"/keep.txt": keepItem,
					"/undecryptable.txt": goneItem
				}),
				disk: {
					"/keep.txt": new Uint8Array([1]),
					"/undecryptable.txt": new Uint8Array([2])
				}
			})

			const metaBefore = fs.get(`${treeUri}/${treeUuid}.filenmeta`)
			const offline = await createOffline()

			// The undecryptable entry is silently absent from the listing AND a scan error fires.
			mockDegradedListing({ files: [makeListingFile(fileAUuid, "keep.txt", "keep.txt", 1n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			// One DEGRADED listing marker, the local copy survives. With nothing else changed the
			// committed union is byte-identical to the existing meta — a fixed point: zero writes,
			// zero downloads, meta untouched.
			expect(errors).toHaveLength(1)
			expect(errors[0]?.kind).toBe("listing")
			expect(errors[0]?.degraded).toBe(true)
			expect(errors[0]?.topLevelUuid).toBe(treeUuid)
			expect(fs.has(`${treeUri}/undecryptable.txt`)).toBe(true)
			expect(fs.get(`${treeUri}/${treeUuid}.filenmeta`)).toBe(metaBefore)
			expect(transfers.download).not.toHaveBeenCalled()
		})

		// Fix: a PERMANENT scan error (e.g. a legacy undecryptable nested meta) must not block the
		// commit forever — that regime re-downloaded/re-hashed the whole tree every pass while new
		// files never entered the meta (an eternal-resync relative).
		it("commits the verified union on a degraded pass — new remote file enters the meta, the unlisted local entry survives the sweep, second pass is a no-op", async () => {
			const keepItem = makeFileItem(fileAUuid, "keep.txt", 1n)
			const unlistedItem = makeFileItem(subDirUuid, "undecryptable.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({
					"/keep.txt": keepItem,
					"/undecryptable.txt": unlistedItem
				}),
				disk: {
					"/keep.txt": new Uint8Array([1]),
					"/undecryptable.txt": new Uint8Array([2])
				}
			})

			const offline = await createOffline()

			// Degraded listing: the undecryptable entry is silently absent, a NEW remote file appears.
			mockDegradedListing({
				files: [makeListingFile(fileAUuid, "keep.txt", "keep.txt", 1n), makeListingFile(fileBUuid, "new.txt", "new.txt", 1n)]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				fs.set(`${(destination as { uri: string }).uri}/new.txt`, new Uint8Array([3]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const firstErrors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			// Only the degraded marker — the pass verified clean and COMMITTED.
			expect(firstErrors).toHaveLength(1)
			expect(firstErrors[0]?.kind).toBe("listing")
			expect(firstErrors[0]?.degraded).toBe(true)
			expect(transfers.download).toHaveBeenCalledTimes(1)

			// Union meta: both remote entries AND the preserved unlisted entry (existing item + path).
			const meta = readTreeMeta()

			expect(meta.entries[fileAUuid]?.path).toBe("/keep.txt")
			expect(meta.entries[fileBUuid]?.path).toBe("/new.txt")
			expect(meta.entries[subDirUuid]?.path).toBe("/undecryptable.txt")
			expect(meta.entries[subDirUuid]?.item.data.uuid).toBe(subDirUuid)

			// The orphan sweep ran (a download happened) — the preserved entry's bytes are
			// sweep-protected via the committed-union keep-set.
			expect(fs.has(`${treeUri}/undecryptable.txt`)).toBe(true)
			expect(Array.from(fs.get(`${treeUri}/undecryptable.txt`) as Uint8Array)).toEqual([2])

			const metaAfterFirst = fs.get(`${treeUri}/${treeUuid}.filenmeta`)

			// Treadmill regression: a second degraded pass over unchanged state must be a TRUE
			// no-op — the union meta now lists the new file, so nothing is missing, nothing
			// downloads, and the meta is not rewritten.
			mockDegradedListing({
				files: [makeListingFile(fileAUuid, "keep.txt", "keep.txt", 1n), makeListingFile(fileBUuid, "new.txt", "new.txt", 1n)]
			})

			const secondErrors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(secondErrors).toHaveLength(1)
			expect(secondErrors[0]?.degraded).toBe(true)
			expect(transfers.download).toHaveBeenCalledTimes(1)
			expect(fs.get(`${treeUri}/${treeUuid}.filenmeta`)).toBe(metaAfterFirst)
		})

		it("still blocks the commit when a degraded pass also collects a non-degraded error (verify failure)", async () => {
			const keepItem = makeFileItem(fileAUuid, "keep.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/keep.txt": keepItem }),
				disk: { "/keep.txt": new Uint8Array([1]) }
			})

			const metaBefore = fs.get(`${treeUri}/${treeUuid}.filenmeta`)
			const offline = await createOffline()

			// Degraded listing with a new remote file whose download never materializes → verify error.
			mockDegradedListing({
				files: [makeListingFile(fileAUuid, "keep.txt", "keep.txt", 1n), makeListingFile(fileBUuid, "ghost.txt", "ghost.txt", 1n)]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async (): Promise<any> => {
				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors.some((e: { kind: string }) => e.kind === "verify")).toBe(true)
			expect(errors.some((e: { degraded?: boolean }) => e.degraded === true)).toBe(true)
			// The non-degraded verify error blocks the commit — meta untouched.
			expect(fs.get(`${treeUri}/${treeUuid}.filenmeta`)).toBe(metaBefore)
		})

		it("treats listed files with unreadable metas as degradation — local bytes survive, no deletions", async () => {
			const keepItem = makeFileItem(fileAUuid, "keep.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/keep.txt": keepItem }),
				disk: { "/keep.txt": new Uint8Array([1]) }
			})

			const metaBefore = fs.get(`${treeUri}/${treeUuid}.filenmeta`)
			const offline = await createOffline()

			// The same file IS listed but its meta cannot be decoded, so it drops out of the remote
			// map. Without degradation that would classify keep.txt as only-local and DELETE it.
			mockListing({ files: [makeListingFileUndecodable(fileAUuid, "keep.txt")] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toHaveLength(1)
			expect(errors[0]?.kind).toBe("listing")
			expect(errors[0]?.degraded).toBe(true)
			expect(fs.has(`${treeUri}/keep.txt`)).toBe(true)
			// The union (= the preserved entry alone) is byte-identical to the existing meta — fixed point.
			expect(fs.get(`${treeUri}/${treeUuid}.filenmeta`)).toBe(metaBefore)
			expect(transfers.download).not.toHaveBeenCalled()
		})

		// INDEX-ONLY + degraded coherence: the union's pre-pass gate trusts the all-true index
		// view, so the commit-time RE-STAT is the only presence guard — a preserved (unlisted)
		// entry whose bytes are externally gone is dropped from the union, and the committed meta
		// never claims absent bytes. (Once the listing reads clean again the entry re-enters via
		// the normal listing → download path if it is still alive remotely.)
		it("degraded INDEX-ONLY pass drops a preserved entry whose bytes are gone at the commit re-stat — the committed meta never claims absent bytes", async () => {
			const keepItem = makeFileItem(fileAUuid, "keep.txt", 1n)
			const unlistedItem = makeFileItem(fileBUuid, "u.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({
					"/keep.txt": keepItem,
					"/u.txt": unlistedItem
				}),
				// The unlisted entry's bytes are externally gone — invisible to the index-only
				// pre-pass view, caught only by the union's commit re-stat.
				disk: { "/keep.txt": new Uint8Array([1]) }
			})

			const offline = await createOffline()

			mockDegradedListing({ files: [makeListingFile(fileAUuid, "keep.txt", "keep.txt", 1n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			// Degraded marker only — the union commit still advances.
			expect(errors).toHaveLength(1)
			expect(errors[0]?.kind).toBe("listing")
			expect(errors[0]?.degraded).toBe(true)
			expect(transfers.download).not.toHaveBeenCalled()
			expect(fs.has(`${treeUri}/keep.txt`)).toBe(true)

			const meta = readTreeMeta()

			expect(meta.entries[fileAUuid]?.path).toBe("/keep.txt")
			expect(meta.entries[fileBUuid]).toBeUndefined()
		})

		// Degraded-union move-replay: an unlisted (scan-error-hidden) child rides inside its
		// renamed parent directory through the two-phase move; the union must record the entry at
		// its CURRENT on-disk path (the planner's prefix rewrites replayed over both temp phases),
		// not the stale pre-move path — otherwise the committed meta would lie about the disk.
		it("replays planner moves on the degraded union — an unlisted child carried inside a renamed directory commits at its current path", async () => {
			const subDirItem = makeDirItem(subDirUuid, "sub")
			const unlistedItem = makeFileItem(fileAUuid, "u.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({
					"/sub": subDirItem,
					"/sub/u.txt": unlistedItem
				}),
				disk: {
					"/sub": "dir",
					"/sub/u.txt": new Uint8Array([7])
				}
			})

			const offline = await createOffline()

			// Degraded listing: the directory was renamed sub → renamed; the child is hidden by
			// the scan error and would be only-local (delete phase is skipped while degraded).
			mockDegradedListing({ dirs: [makeListingDir(subDirUuid, "renamed", "renamed")] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toHaveLength(1)
			expect(errors[0]?.degraded).toBe(true)
			expect(transfers.download).not.toHaveBeenCalled()

			// The child physically travelled inside the renamed directory.
			expect(Array.from(fs.get(`${treeUri}/renamed/u.txt`) as Uint8Array)).toEqual([7])
			expect(fs.has(`${treeUri}/sub`)).toBe(false)
			expect(fs.has(`${treeUri}/sub/u.txt`)).toBe(false)
			expect(fs.has(`${treeUri}/.sync-tmp-${subDirUuid}`)).toBe(false)

			const meta = readTreeMeta()

			expect(meta.entries[subDirUuid]?.path).toBe("/renamed")
			expect(meta.entries[fileAUuid]?.path).toBe("/renamed/u.txt")
		})

		// Degraded move-destination collision: with deletes skipped, the mover's destination
		// stays occupied by a kept only-local entry, so the executor's never-overwrite move would
		// throw a non-degraded store error and block the commit EVERY pass (livelock). The planner
		// defers the move instead; the meta commits at the CURRENT path and the next clean pass
		// (deletes allowed) completes the move.
		it("defers a degraded-pass move onto a kept occupant — commits at the old path without a store error; the follow-up clean pass completes the move", async () => {
			const moverItem = makeFileItem(fileAUuid, "old.txt", 3n)
			const occupantItem = makeFileItem(fileBUuid, "new.txt", 2n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({
					"/old.txt": moverItem,
					"/new.txt": occupantItem
				}),
				disk: {
					"/old.txt": new Uint8Array([1, 2, 3]),
					"/new.txt": new Uint8Array([9, 9])
				}
			})

			const offline = await createOffline()

			// Degraded listing: the occupant is hidden by a scan error (so it is kept), while the
			// mover's remote path is exactly the occupant's spot.
			mockDegradedListing({ files: [makeListingFile(fileAUuid, "new.txt", "new.txt", 3n)] })

			const firstErrors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			// ONLY the degraded marker — no store error from a throwing move; the pass COMMITTED.
			expect(firstErrors).toHaveLength(1)
			expect(firstErrors[0]?.kind).toBe("listing")
			expect(firstErrors[0]?.degraded).toBe(true)
			expect(transfers.download).not.toHaveBeenCalled()

			// Nothing moved on disk: both files still at their original paths.
			expect(Array.from(fs.get(`${treeUri}/old.txt`) as Uint8Array)).toEqual([1, 2, 3])
			expect(Array.from(fs.get(`${treeUri}/new.txt`) as Uint8Array)).toEqual([9, 9])

			const firstMeta = readTreeMeta()

			// The deferred mover commits at its CURRENT path; the occupant survives via the union.
			expect(firstMeta.entries[fileAUuid]?.path).toBe("/old.txt")
			expect(firstMeta.entries[fileBUuid]?.path).toBe("/new.txt")

			// The listing heals: the clean pass deletes the occupant and completes the move.
			mockListing({ files: [makeListingFile(fileAUuid, "new.txt", "new.txt", 3n)] })

			const secondErrors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(secondErrors).toEqual([])
			expect(transfers.download).not.toHaveBeenCalled()
			expect(fs.has(`${treeUri}/old.txt`)).toBe(false)
			expect(Array.from(fs.get(`${treeUri}/new.txt`) as Uint8Array)).toEqual([1, 2, 3])

			const secondMeta = readTreeMeta()

			expect(secondMeta.entries[fileAUuid]?.path).toBe("/new.txt")
			expect(secondMeta.entries[fileBUuid]).toBeUndefined()
		})

		// Deferred-pass + download interplay: an entry the plan classified MISSING is downloaded to
		// its REMOTE path even when its stale meta path differs — the deferred-pass verify/commit
		// must expect it there (replaying the stale meta path would block the commit forever).
		it("verifies and commits a missing renamed entry at its REMOTE path on a deferred-move pass", async () => {
			const moverItem = makeFileItem(fileAUuid, "old.txt", 3n)
			const occupantItem = makeFileItem(fileBUuid, "new.txt", 2n)
			const renamedMissingItem = makeFileItem(subDirUuid, "r-old.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({
					"/old.txt": moverItem,
					"/new.txt": occupantItem,
					"/r-old.txt": renamedMissingItem
				}),
				// r's bytes are missing on disk — the THOROUGH stat detects it.
				disk: {
					"/old.txt": new Uint8Array([1, 2, 3]),
					"/new.txt": new Uint8Array([9, 9])
				}
			})

			const offline = await createOffline()

			// Degraded listing hides the occupant; m's move collides (deferred); r was renamed
			// remotely while its local bytes are gone (missing → downloaded at the remote path).
			mockDegradedListing({
				files: [makeListingFile(fileAUuid, "new.txt", "new.txt", 3n), makeListingFile(subDirUuid, "r-new.txt", "r-new.txt", 1n)]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				fs.set(`${(destination as { uri: string }).uri}/r-new.txt`, new Uint8Array([7]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true, thorough: true })

			// Only the degraded marker — the verify must NOT fail on r's stale meta path.
			expect(errors).toHaveLength(1)
			expect(errors[0]?.degraded).toBe(true)
			expect(transfers.download).toHaveBeenCalledTimes(1)

			const meta = readTreeMeta()

			// Deferred mover at its current path, downloaded entry at its remote path, occupant
			// preserved via the union.
			expect(meta.entries[fileAUuid]?.path).toBe("/old.txt")
			expect(meta.entries[subDirUuid]?.path).toBe("/r-new.txt")
			expect(meta.entries[fileBUuid]?.path).toBe("/new.txt")
			expect(Array.from(fs.get(`${treeUri}/r-new.txt`) as Uint8Array)).toEqual([7])
		})

		// Pinning the dedup contract: two per-entry download errors that resolve to the SAME
		// remote entry (same `${itemUuid}:${kind}` id) surface as ONE error.
		it("dedups same-id errors within a pass — two download errors resolving to the same entry surface once", async () => {
			const { dirItem, parent } = seedTree({
				entries: {},
				disk: {}
			})

			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "big.bin", "big.bin", 4n)] })

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				const base = `${(destination as { uri: string }).uri.replace(/^file:\/+/, "/private/")}/big.bin`

				return {
					files: [],
					directories: [],
					errors: [
						{
							error: { message: () => "chunk 1 failed", kind: () => "IO" },
							path: base,
							item: {}
						},
						{
							error: { message: () => "chunk 2 failed", kind: () => "IO" },
							path: base,
							item: {}
						}
					]
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true, thorough: true })

			const downloadErrors = errors.filter((e: { kind: string }) => e.kind === "download")

			expect(downloadErrors).toHaveLength(1)
			expect(downloadErrors[0]?.id).toBe(`${fileAUuid}:download`)
			// First error wins; the duplicate id is dropped.
			expect(downloadErrors[0]?.message).toBe("chunk 1 failed")
		})

		it("returns a listing error and leaves state untouched when the remote listing fails", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				disk: { "/a.txt": new Uint8Array([1]) }
			})

			const metaBefore = fs.get(`${treeUri}/${treeUuid}.filenmeta`)
			const offline = await createOffline()

			vi.mocked(auth.getSdkClients).mockResolvedValueOnce({
				authedSdkClient: {
					listDirRecursiveWithPaths: vi.fn().mockRejectedValue(new Error("Network down"))
				}
			} as any)

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toHaveLength(1)
			expect(errors[0]?.kind).toBe("listing")
			expect(errors[0]?.message).toBe("Network down")
			expect(fs.has(`${treeUri}/a.txt`)).toBe(true)
			expect(fs.get(`${treeUri}/${treeUuid}.filenmeta`)).toBe(metaBefore)
		})

		// Regression: a failed initialStore pass must only delete the tree when there was NO readable
		// meta at pass start. Over a committed tree (concurrent-store race) it keeps state and returns
		// the errors like a sync pass.
		it("keeps the committed tree when an initialStore pass fails over a readable prior meta", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				disk: { "/a.txt": new Uint8Array([1]) }
			})

			const metaBefore = fs.get(`${treeUri}/${treeUuid}.filenmeta`)
			const offline = await createOffline()

			// The pass fails outright at the listing — with no readable meta this would delete + throw.
			vi.mocked(auth.getSdkClients).mockResolvedValueOnce({
				authedSdkClient: {
					listDirRecursiveWithPaths: vi.fn().mockRejectedValue(new Error("Network down"))
				}
			} as any)

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true, initialStore: true })

			expect(errors).toHaveLength(1)
			expect(errors[0]?.kind).toBe("listing")
			expect(fs.has(treeUri)).toBe(true)
			expect(fs.get(`${treeUri}/${treeUuid}.filenmeta`)).toBe(metaBefore)
			expect(fs.has(`${treeUri}/a.txt`)).toBe(true)
		})

		// Truncation detection requires the disk-verified local view — a THOROUGH pass (user-explicit
		// trigger). The index-only counterpart is pinned by the paired "INDEX-ONLY pass trusts the
		// meta" test below.
		it("re-downloads a truncated file on a THOROUGH pass (size mismatch counts as missing) and commits after verify", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 5n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				// Truncated: meta says 5 bytes, disk has 2.
				disk: { "/a.txt": new Uint8Array([1, 2]) }
			})

			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 5n)] })

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				fs.set(`${(destination as { uri: string }).uri}/a.txt`, new Uint8Array([1, 2, 3, 4, 5]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true, thorough: true })

			expect(errors).toEqual([])
			expect(transfers.download).toHaveBeenCalledTimes(1)
			expect((fs.get(`${treeUri}/a.txt`) as Uint8Array).length).toBe(5)
		})

		// Paired tests pinning the local-view semantics precisely: the SAME externally damaged
		// tree (meta claims an entry whose bytes are gone) with an UNCHANGED remote is a TRUE no-op
		// on an automatic (index-only) pass — the meta is trusted, zero per-entry stats, so nothing
		// is detected, downloaded, or written — while a thorough pass stat-checks, detects, and
		// re-downloads.
		it("INDEX-ONLY (default) pass trusts the meta: an externally deleted entry with an unchanged remote is a TRUE no-op (no download, no errors, no writes)", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 3n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				disk: { "/a.txt": new Uint8Array([1, 2, 3]) }
			})

			const offline = await createOffline()

			// First pass establishes the canonical serialized meta.
			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })
			await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			const metaAfterFirst = fs.get(`${treeUri}/${treeUuid}.filenmeta`)

			// External damage behind the meta's back.
			fs.delete(`${treeUri}/a.txt`)

			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(transfers.download).not.toHaveBeenCalled()
			expect(fs.get(`${treeUri}/${treeUuid}.filenmeta`)).toBe(metaAfterFirst)
			// The damage stays — healed only by a thorough pass or at file-access time.
			expect(fs.has(`${treeUri}/a.txt`)).toBe(false)
		})

		it("THOROUGH pass stat-checks the meta: the same externally deleted entry is detected and re-downloaded", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 3n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				// The meta claims /a.txt but its bytes are gone (external deletion).
				disk: {}
			})

			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				fs.set(`${(destination as { uri: string }).uri}/a.txt`, new Uint8Array([1, 2, 3]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true, thorough: true })

			expect(errors).toEqual([])
			expect(transfers.download).toHaveBeenCalledTimes(1)
			expect(Array.from(fs.get(`${treeUri}/a.txt`) as Uint8Array)).toEqual([1, 2, 3])
		})

		// THOROUGH counterpart of the no-op fixed point: the disk-verified pass stats every entry
		// and runs the verify loop even without a download, but a fully healthy unchanged tree
		// must still write nothing, download nothing, and NOT sweep — the orphan sweep requires a
		// download or an unreadable meta, never a clean thorough no-op.
		it("THOROUGH no-op pass over a healthy unchanged tree: stats verify clean, zero writes, no download, no orphan sweep", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 3n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				disk: { "/a.txt": new Uint8Array([1, 2, 3]) }
			})

			const offline = await createOffline()

			// First pass establishes the canonical serialized meta.
			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })
			await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			const metaAfterFirst = fs.get(`${treeUri}/${treeUuid}.filenmeta`)

			// A stray the meta does not claim — a sweep would delete it, a true no-op must not.
			fs.set(`${treeUri}/stray.txt`, new Uint8Array([9]))

			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true, thorough: true })

			expect(errors).toEqual([])
			expect(transfers.download).not.toHaveBeenCalled()
			// Same meta bytes by reference — never rewritten.
			expect(fs.get(`${treeUri}/${treeUuid}.filenmeta`)).toBe(metaAfterFirst)
			expect(fs.has(`${treeUri}/stray.txt`)).toBe(true)
		})

		it("fails the pass (no commit) when the download reports per-entry errors, resolving the entry by path suffix", async () => {
			const okItem = makeFileItem(fileAUuid, "ok.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/ok.txt": okItem }),
				disk: { "/ok.txt": new Uint8Array([1]) }
			})

			const metaBefore = fs.get(`${treeUri}/${treeUuid}.filenmeta`)
			const offline = await createOffline()

			mockListing({
				files: [makeListingFile(fileAUuid, "ok.txt", "ok.txt", 1n), makeListingFile(fileBUuid, "sub/broken.txt", "broken.txt", 1n)]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				return {
					files: [],
					directories: [],
					errors: [
						{
							error: { message: () => "chunk fetch failed", kind: () => "IO" },
							path: `${(destination as { uri: string }).uri.replace(/^file:\/+/, "/private/")}/sub/broken.txt`,
							item: {}
						}
					]
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true, thorough: true })

			const downloadError = errors.find((e: { kind: string }) => e.kind === "download")

			expect(downloadError).toBeDefined()
			expect(downloadError?.itemUuid).toBe(fileBUuid)
			expect(downloadError?.message).toBe("chunk fetch failed")
			expect(downloadError?.topLevelUuid).toBe(treeUuid)

			// Meta did not advance, healthy local data untouched.
			expect(fs.get(`${treeUri}/${treeUuid}.filenmeta`)).toBe(metaBefore)
			expect(fs.has(`${treeUri}/ok.txt`)).toBe(true)
		})

		it("attributes a download error to the LONGEST matching remote path suffix and falls back to the tree root on no match", async () => {
			const { dirItem, parent } = seedTree({
				entries: {},
				disk: {}
			})

			const offline = await createOffline()

			// "/x.txt" is also a suffix of ".../sub/x.txt" — the longer "/sub/x.txt" must win.
			mockListing({
				files: [makeListingFile(fileAUuid, "x.txt", "x.txt", 1n), makeListingFile(fileBUuid, "sub/x.txt", "x.txt", 1n)]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				const base = (destination as { uri: string }).uri.replace(/^file:\/+/, "/private/")

				return {
					files: [],
					directories: [],
					errors: [
						{
							error: { message: () => "nested failed", kind: () => "IO" },
							path: `${base}/sub/x.txt`,
							item: {}
						},
						{
							error: { message: () => "unknown failed", kind: () => "IO" },
							path: `${base}/elsewhere/nothing.bin`,
							item: {}
						}
					]
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true, thorough: true })
			const downloadErrors = errors.filter((e: { kind: string }) => e.kind === "download")

			expect(downloadErrors.map((e: { itemUuid: string; message: string }) => [e.itemUuid, e.message])).toEqual([
				[fileBUuid, "nested failed"],
				[treeUuid, "unknown failed"]
			])
		})

		it("fails the pass with a verify error when a remote entry is missing after the download", async () => {
			const { dirItem, parent } = seedTree({
				entries: {},
				disk: {}
			})

			const metaBefore = fs.get(`${treeUri}/${treeUuid}.filenmeta`)
			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "ghost.txt", "ghost.txt", 3n)] })

			// Download resolves cleanly but never writes the file.
			vi.mocked(transfers.download).mockImplementationOnce(async (): Promise<any> => {
				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toHaveLength(1)
			expect(errors[0]?.kind).toBe("verify")
			expect(errors[0]?.itemUuid).toBe(fileAUuid)
			expect(fs.get(`${treeUri}/${treeUuid}.filenmeta`)).toBe(metaBefore)
		})

		it("rebuilds an unreadable meta from the listing while the healthy bytes survive", async () => {
			const dirItem = makeDirItem(treeUuid, "Tree")
			const parent = makeParent(parentUuid)

			// Corrupt meta + a healthy data file on disk.
			fs.set(treeUri, "dir")
			fs.set(`${treeUri}/${treeUuid}.filenmeta`, new Uint8Array([0xff, 0xfe]))
			fs.set(`${treeUri}/a.txt`, new Uint8Array([1, 2, 3]))

			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })

			// Local view is empty (meta unreadable) → download runs; the hash-idempotent downloader
			// would skip the healthy bytes, so the mock writes nothing.
			vi.mocked(transfers.download).mockImplementationOnce(async (): Promise<any> => {
				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(transfers.download).toHaveBeenCalledTimes(1)
			expect(fs.has(`${treeUri}/a.txt`)).toBe(true)

			const meta = readTreeMeta()

			expect(meta.entries[fileAUuid]?.path).toBe("/a.txt")
		})

		it("deletes a leftover /.sync-tmp-* temp whose uuid the meta does not claim (crash recovery)", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				disk: { "/a.txt": new Uint8Array([1]) }
			})

			fs.set(`${treeUri}/.sync-tmp-deaddead-dead-dead-dead-deaddeaddead`, "dir")
			fs.set(`${treeUri}/.sync-tmp-deaddead-dead-dead-dead-deaddeaddead/orphan.txt`, new Uint8Array([9]))

			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 1n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(fs.has(`${treeUri}/.sync-tmp-deaddead-dead-dead-dead-deaddeaddead`)).toBe(false)
			expect(fs.has(`${treeUri}/.sync-tmp-deaddead-dead-dead-dead-deaddeaddead/orphan.txt`)).toBe(false)
		})

		it("a real user file whose name merely starts with .sync-tmp- SURVIVES crash recovery (no delete, no churn)", async () => {
			// Temps are always /.sync-tmp-{canonical uuid}; a prefix-only name is user content —
			// deleting it caused a delete/re-download loop with a bogus crash warning every pass.
			const fileItem = makeFileItem(fileAUuid, ".sync-tmp-backup", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/.sync-tmp-backup": fileItem }),
				disk: { "/.sync-tmp-backup": new Uint8Array([7]) }
			})

			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, ".sync-tmp-backup", ".sync-tmp-backup", 1n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			// The file is untouched on disk — never classified as residue.
			expect(fs.has(`${treeUri}/.sync-tmp-backup`)).toBe(true)
		})

		it("RESCUES a /.sync-tmp-{uuid} temp back to its free meta path (bytes preserved, no download, temp gone)", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 3n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				// The crashed move phase extracted the entry: its meta path is free, the temp holds
				// the bytes.
				disk: {}
			})

			fs.set(`${treeUri}/.sync-tmp-${fileAUuid}`, new Uint8Array([1, 2, 3]))

			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(transfers.download).not.toHaveBeenCalled()
			expect(Array.from(fs.get(`${treeUri}/a.txt`) as Uint8Array)).toEqual([1, 2, 3])
			expect(fs.has(`${treeUri}/.sync-tmp-${fileAUuid}`)).toBe(false)
		})

		it("deletes a /.sync-tmp-{uuid} temp whose meta path is occupied on disk (no overwrite)", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 3n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				disk: { "/a.txt": new Uint8Array([7, 8, 9]) }
			})

			// Crash residue for a uuid whose meta path is already occupied — never rescued.
			fs.set(`${treeUri}/.sync-tmp-${fileAUuid}`, new Uint8Array([1, 2, 3]))

			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(transfers.download).not.toHaveBeenCalled()
			expect(fs.has(`${treeUri}/.sync-tmp-${fileAUuid}`)).toBe(false)
			// The occupied bytes stay exactly as they were.
			expect(Array.from(fs.get(`${treeUri}/a.txt`) as Uint8Array)).toEqual([7, 8, 9])
		})

		it("a leftover temp ESCALATES an automatic pass to the disk-verified view — a missing sibling entry is detected and downloaded", async () => {
			const okItem = makeFileItem(fileAUuid, "ok.txt", 1n)
			const goneItem = makeFileItem(fileBUuid, "gone.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({
					"/ok.txt": okItem,
					"/gone.txt": goneItem
				}),
				// gone.txt is missing on disk — invisible to a plain automatic pass (see the
				// INDEX-ONLY no-op test above) but visible to this crash-escalated one.
				disk: { "/ok.txt": new Uint8Array([1]) }
			})

			// Crash residue from an unknown uuid — not rescuable, but still escalation proof.
			fs.set(`${treeUri}/.sync-tmp-deaddead-dead-dead-dead-deaddeaddead`, new Uint8Array([9]))

			const offline = await createOffline()

			mockListing({
				files: [makeListingFile(fileAUuid, "ok.txt", "ok.txt", 1n), makeListingFile(fileBUuid, "gone.txt", "gone.txt", 1n)]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				fs.set(`${(destination as { uri: string }).uri}/gone.txt`, new Uint8Array([2]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(transfers.download).toHaveBeenCalledTimes(1)
			expect(fs.has(`${treeUri}/.sync-tmp-deaddead-dead-dead-dead-deaddeaddead`)).toBe(false)
			expect(Array.from(fs.get(`${treeUri}/gone.txt`) as Uint8Array)).toEqual([2])
		})

		// Rescue requires a META CLAIM: with the tree meta unreadable there is no claimed path to
		// rescue a /.sync-tmp-{uuid} back to, so the temp is deleted, the empty local view
		// downloads the listing, and the meta is rebuilt — double crash residue (move temp +
		// corrupt meta) converges in a single pass.
		it("deletes a rescuable-looking temp when the meta is ALSO unreadable, then rebuilds via download (no rescue without a meta claim)", async () => {
			const dirItem = makeDirItem(treeUuid, "Tree")
			const parent = makeParent(parentUuid)

			// Corrupt meta + a temp whose uuid a READABLE meta would have rescued.
			fs.set(treeUri, "dir")
			fs.set(`${treeUri}/${treeUuid}.filenmeta`, new Uint8Array([0xff, 0xfe]))
			fs.set(`${treeUri}/.sync-tmp-${fileAUuid}`, new Uint8Array([1, 2, 3]))

			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				fs.set(`${(destination as { uri: string }).uri}/a.txt`, new Uint8Array([1, 2, 3]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(transfers.download).toHaveBeenCalledTimes(1)
			expect(fs.has(`${treeUri}/.sync-tmp-${fileAUuid}`)).toBe(false)
			expect(Array.from(fs.get(`${treeUri}/a.txt`) as Uint8Array)).toEqual([1, 2, 3])

			const meta = readTreeMeta()

			expect(meta.entries[fileAUuid]?.path).toBe("/a.txt")
		})

		// Mixed crash residue in ONE pass: a claimed temp whose meta path is free is rescued
		// (bytes preserved), an unknown temp is deleted, and — since the rescue restored the only
		// entry — the escalated disk-verified view finds the tree whole, so nothing downloads.
		it("handles multiple temps in one pass — rescues the claimed-free one, deletes the unknown one, no download needed", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 3n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				// The crashed move phase extracted the entry — its meta path is free.
				disk: {}
			})

			fs.set(`${treeUri}/.sync-tmp-${fileAUuid}`, new Uint8Array([1, 2, 3]))
			fs.set(`${treeUri}/.sync-tmp-deaddead-dead-dead-dead-deaddeaddead`, new Uint8Array([9]))

			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(transfers.download).not.toHaveBeenCalled()
			expect(fs.has(`${treeUri}/.sync-tmp-${fileAUuid}`)).toBe(false)
			expect(fs.has(`${treeUri}/.sync-tmp-deaddead-dead-dead-dead-deaddeaddead`)).toBe(false)
			expect(Array.from(fs.get(`${treeUri}/a.txt`) as Uint8Array)).toEqual([1, 2, 3])

			const meta = readTreeMeta()

			expect(meta.entries[fileAUuid]?.path).toBe("/a.txt")
		})

		it("sweeps unclaimed orphans after a committed pass that downloaded", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				disk: {
					"/a.txt": new Uint8Array([1]),
					"/stray.txt": new Uint8Array([9]),
					"/partial.bin.filendl": new Uint8Array([9, 9])
				}
			})

			const offline = await createOffline()

			// One missing entry forces a download (→ sweep eligibility).
			mockListing({
				files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 1n), makeListingFile(fileBUuid, "b.txt", "b.txt", 1n)]
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				fs.set((destination as { uri: string }).uri, new Uint8Array([2]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])

			// Claimed paths survive, orphans (incl. .filendl partials) are gone, meta survives.
			expect(fs.has(`${treeUri}/a.txt`)).toBe(true)
			expect(fs.has(`${treeUri}/b.txt`)).toBe(true)
			expect(fs.has(`${treeUri}/${treeUuid}.filenmeta`)).toBe(true)
			expect(fs.has(`${treeUri}/stray.txt`)).toBe(false)
			expect(fs.has(`${treeUri}/partial.bin.filendl`)).toBe(false)
		})

		it("does NOT sweep orphans on a no-op pass", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 1n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				disk: { "/a.txt": new Uint8Array([1]) }
			})

			const offline = await createOffline()

			// Establish the canonical meta first.
			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 1n)] })
			await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			// Drop a stray AFTER commit, then run a no-op pass.
			fs.set(`${treeUri}/stray.txt`, new Uint8Array([9]))

			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 1n)] })

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			expect(errors).toEqual([])
			expect(fs.has(`${treeUri}/stray.txt`)).toBe(true)
		})

		// Regression: a pure self-heal pass (download ran, rebuilt meta byte-identical) must still
		// sweep — otherwise crashed .filendl partials linger forever on trees that never change.
		// Detecting the truncation requires the disk-verified local view, so this is a THOROUGH pass.
		it("sweeps a stray .filendl partial on a THOROUGH heal pass even when the meta is byte-identical", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 3n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				disk: { "/a.txt": new Uint8Array([1, 2, 3]) }
			})

			const offline = await createOffline()

			// First pass establishes the canonical serialized meta.
			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })
			await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			const metaAfterFirst = fs.get(`${treeUri}/${treeUuid}.filenmeta`)

			// Crash aftermath: the data file is truncated and a .filendl partial lingers.
			fs.set(`${treeUri}/a.txt`, new Uint8Array([1]))
			fs.set(`${treeUri}/a.txt.filendl`, new Uint8Array([9, 9]))

			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)] })

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				fs.set(`${(destination as { uri: string }).uri}/a.txt`, new Uint8Array([1, 2, 3]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			const errors = await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true, thorough: true })

			expect(errors).toEqual([])
			expect(transfers.download).toHaveBeenCalledTimes(1)

			// The meta is byte-identical (never rewritten) yet the heal pass still swept the partial.
			expect(fs.get(`${treeUri}/${treeUuid}.filenmeta`)).toBe(metaAfterFirst)
			expect(fs.has(`${treeUri}/a.txt.filendl`)).toBe(false)
			expect((fs.get(`${treeUri}/a.txt`) as Uint8Array).length).toBe(3)
		})

		it("returns collected errors without committing when the signal aborts before the download — committed tree untouched", async () => {
			const { dirItem, parent } = seedTree({
				entries: {},
				disk: {}
			})

			const metaBefore = fs.get(`${treeUri}/${treeUuid}.filenmeta`)
			const offline = await createOffline()

			const controller = new AbortController()

			vi.mocked(auth.getSdkClients).mockResolvedValueOnce({
				authedSdkClient: {
					listDirRecursiveWithPaths: vi.fn(async () => {
						controller.abort()

						return { files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 1n)], dirs: [] }
					})
				}
			} as any)

			const errors = await offline.reconcileTree({
				directory: dirItem,
				parent,
				skipIndexUpdate: true,
				signal: controller.signal
			})

			expect(errors).toEqual([])
			expect(transfers.download).not.toHaveBeenCalled()
			// A sync-pass abort over an existing committed meta keeps the tree fully intact.
			expect(fs.has(treeUri)).toBe(true)
			expect(fs.get(`${treeUri}/${treeUuid}.filenmeta`)).toBe(metaBefore)
		})

		// Fix: an aborted INITIAL store used to strand an invisible meta-less directories/{uuid}/
		// partial forever (no meta → listed nowhere). The abort stays silent (no throw, no errors)
		// but must delete the partial tree.
		it("deletes the partial tree when an initial store aborts mid-download (no throw)", async () => {
			const dirItem = makeDirItem(treeUuid, "Tree")
			const parent = makeParent(parentUuid)
			const offline = await createOffline()

			mockListing({ files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 1n)] })

			// transfers.download resolving null = aborted download.
			vi.mocked(transfers.download).mockResolvedValueOnce(null as any)

			const errors = await offline.reconcileTree({
				directory: dirItem,
				parent,
				skipIndexUpdate: true,
				initialStore: true
			})

			expect(errors).toEqual([])
			expect(fs.has(treeUri)).toBe(false)
			expect(fs.has(`${treeUri}/${treeUuid}.filenmeta`)).toBe(false)
		})

		it("deletes the partial tree when an initial store's signal is aborted before the download (no throw)", async () => {
			const dirItem = makeDirItem(treeUuid, "Tree")
			const parent = makeParent(parentUuid)
			const offline = await createOffline()

			const controller = new AbortController()

			vi.mocked(auth.getSdkClients).mockResolvedValueOnce({
				authedSdkClient: {
					listDirRecursiveWithPaths: vi.fn(async () => {
						controller.abort()

						return { files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 1n)], dirs: [] }
					})
				}
			} as any)

			const errors = await offline.reconcileTree({
				directory: dirItem,
				parent,
				skipIndexUpdate: true,
				initialStore: true,
				signal: controller.signal
			})

			expect(errors).toEqual([])
			expect(transfers.download).not.toHaveBeenCalled()
			expect(fs.has(treeUri)).toBe(false)
		})

		it("threads the abort signal into the recursive listing call (4th asyncOpts arg)", async () => {
			const fileItem = makeFileItem(fileAUuid, "a.txt", 3n)
			const { dirItem, parent } = seedTree({
				entries: makeEntries({ "/a.txt": fileItem }),
				disk: { "/a.txt": new Uint8Array([1, 2, 3]) }
			})

			const offline = await createOffline()
			const controller = new AbortController()
			const observed: (boolean | undefined)[] = []
			const listMock = vi.fn(async (_dir: unknown, _progress: unknown, _errors: unknown, asyncOpts?: { signal: AbortSignal }) => {
				observed.push(asyncOpts?.signal.aborted)

				controller.abort()

				observed.push(asyncOpts?.signal.aborted)

				return { files: [makeListingFile(fileAUuid, "a.txt", "a.txt", 3n)], dirs: [] }
			})

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					listDirRecursiveWithPaths: listMock
				}
			} as any)

			await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true, signal: controller.signal })
			await offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			// asyncOpts { signal } as the 4th arg (generated-bindings contract): the caller's signal reaches it when
			// there is one, otherwise only the store's own cancel does.
			expect(listMock).toHaveBeenCalledTimes(2)
			expect(observed).toEqual([false, true, false, false])
		})

		it("throws on non-directory items and missing decrypted meta", async () => {
			const offline = await createOffline()
			const parent = makeParent(parentUuid)

			await expect(offline.reconcileTree({ directory: makeFileItem(fileAUuid, "not-a-dir.txt"), parent })).rejects.toThrow(
				"Item not of type directory"
			)

			const noMetaDir = {
				type: "directory",
				data: {
					uuid: treeUuid,
					decryptedMeta: null,
					undecryptable: false
				}
			} as unknown as DriveItem

			await expect(offline.reconcileTree({ directory: noMetaDir, parent })).rejects.toThrow("Directory missing decrypted meta")
		})
	})

	describe("updateTreeRootMeta", () => {
		it("rewrites item and parent while preserving entries", async () => {
			const treeUuid = "11111111-1111-1111-1111-111111111111"
			const fileUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
			const dirItem = makeDirItem(treeUuid, "OldName")
			const renamedItem = makeDirItem(treeUuid, "NewName")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")
			const newParent = makeParent("33333333-3333-3333-3333-333333333333")
			const nestedFile = makeFileItem(fileUuid, "nested.txt")

			writeDirectoryMeta(treeUuid, {
				item: dirItem,
				parent,
				entries: makeEntries({ "/nested.txt": nestedFile })
			})

			const offline = await createOffline()

			await offline.updateTreeRootMeta({ uuid: treeUuid, item: renamedItem, parent: newParent })

			const metaUri = `${DIRECTORIES_DIR_URI}/${treeUuid}/${treeUuid}.filenmeta`
			const meta = deserialize(new TextDecoder().decode(fs.get(metaUri) as Uint8Array)) as DirectoryOfflineMeta

			expect(meta.item.data.decryptedMeta?.name).toBe("NewName")
			expect(meta.entries[fileUuid]?.path).toBe("/nested.txt")
			expect(meta.entries[fileUuid]?.item.data.uuid).toBe(fileUuid)
		})

		it("is a no-op when the tree meta is missing or unreadable", async () => {
			const treeUuid = "11111111-1111-1111-1111-111111111111"
			const dirItem = makeDirItem(treeUuid, "Ghost")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			const offline = await createOffline()

			await expect(offline.updateTreeRootMeta({ uuid: treeUuid, item: dirItem, parent })).resolves.toBeUndefined()

			expect(fs.has(`${DIRECTORIES_DIR_URI}/${treeUuid}/${treeUuid}.filenmeta`)).toBe(false)
		})
	})

	describe("renameStandaloneFile", () => {
		it("renames the data file in place and rewrites the meta", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const oldItem = makeFileItem(uuid, "old-name.txt")
			const newItem = makeFileItem(uuid, "new-name.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			writeFileData(uuid, "old-name.txt", new Uint8Array([1, 2, 3]))
			writeFileMeta(uuid, { item: oldItem, parent })

			const offline = await createOffline()

			await offline.renameStandaloneFile({ item: newItem, parent })

			expect(fs.has(`${FILES_DIR_URI}/${uuid}/old-name.txt`)).toBe(false)
			expect(Array.from(fs.get(`${FILES_DIR_URI}/${uuid}/new-name.txt`) as Uint8Array)).toEqual([1, 2, 3])

			const metaUri = `${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`
			const meta = deserialize(new TextDecoder().decode(fs.get(metaUri) as Uint8Array)) as FileOrDirectoryOfflineMeta

			expect(meta.item.data.decryptedMeta?.name).toBe("new-name.txt")
		})

		it("locates the data file even when its on-disk name does not match the old meta", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const newItem = makeFileItem(uuid, "corrected.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			// The single non-.filenmeta file has a stale name unrelated to any meta.
			writeFileData(uuid, "stale-on-disk.txt", new Uint8Array([7]))
			writeFileMeta(uuid, { item: makeFileItem(uuid, "meta-name.txt"), parent })

			const offline = await createOffline()

			await offline.renameStandaloneFile({ item: newItem, parent })

			expect(fs.has(`${FILES_DIR_URI}/${uuid}/stale-on-disk.txt`)).toBe(false)
			expect(fs.has(`${FILES_DIR_URI}/${uuid}/corrected.txt`)).toBe(true)
		})

		// The meta rewrite must not require a data file: a bytes-missing standalone that was
		// MOVED remotely must converge (meta parent re-anchored), otherwise the sync re-anchor
		// no-ops every pass forever and the heal never gets a meta pointing at the new parent.
		it("rewrites the meta {item, parent} even when no data file exists (bytes-missing standalone converges on a remote move)", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const oldParent = makeParent("22222222-2222-2222-2222-222222222222")
			const newParent = makeParent("33333333-3333-3333-3333-333333333333")
			const movedItem = makeFileItem(uuid, "moved.txt")

			// Meta only — the data file is gone (deleted bytes / crash residue).
			writeFileMeta(uuid, { item: makeFileItem(uuid, "doc.txt"), parent: oldParent })

			const offline = await createOffline()

			await offline.renameStandaloneFile({ item: movedItem, parent: newParent })

			const metaUri = `${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`
			const meta = deserialize(new TextDecoder().decode(fs.get(metaUri) as Uint8Array)) as FileOrDirectoryOfflineMeta

			// Meta converged: refreshed item + re-anchored parent — the subsequent heal path can
			// now redownload the bytes into the right place.
			expect(meta.item.data.decryptedMeta?.name).toBe("moved.txt")
			expect((meta.parent as InstanceType<typeof AnyDirWithContext.Normal>).inner[0]).toMatchObject({
				inner: [{ uuid: "33333333-3333-3333-3333-333333333333" }]
			})

			// No data file was conjured up — only the meta exists in the standalone dir.
			const standaloneEntries = [...fs.keys()].filter(key => key.startsWith(`${FILES_DIR_URI}/${uuid}/`))

			expect(standaloneEntries).toEqual([metaUri])
		})

		it("is a no-op when the standalone directory does not exist", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const item = makeFileItem(uuid, "nowhere.txt")
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			const offline = await createOffline()

			await expect(offline.renameStandaloneFile({ item, parent })).resolves.toBeUndefined()
		})

		it("throws for non-file items and missing decrypted meta", async () => {
			const offline = await createOffline()
			const parent = makeParent("22222222-2222-2222-2222-222222222222")

			await expect(
				offline.renameStandaloneFile({ item: makeDirItem("11111111-1111-1111-1111-111111111111", "dir"), parent })
			).rejects.toThrow("Item not of type file")

			const noMetaFile = {
				type: "file",
				data: {
					uuid: "11111111-1111-1111-1111-111111111111",
					decryptedMeta: null,
					undecryptable: false
				}
			} as unknown as DriveItem

			await expect(offline.renameStandaloneFile({ item: noMetaFile, parent })).rejects.toThrow("File missing decrypted meta")
		})
	})

	describe("listBrokenStandaloneUuids", () => {
		it("reports uuid dirs with missing, empty, or undecodable metas — and only those — with hasDataFile", async () => {
			const healthyUuid = "11111111-1111-1111-1111-111111111111"
			const missingMetaUuid = "22222222-2222-2222-2222-222222222222"
			const emptyMetaUuid = "33333333-3333-3333-3333-333333333333"
			const corruptMetaUuid = "44444444-4444-4444-4444-444444444444"
			const noDataUuid = "55555555-5555-5555-5555-555555555555"
			const parent = makeParent("99999999-9999-9999-9999-999999999999")

			// Healthy
			writeFileData(healthyUuid, "ok.txt")
			writeFileMeta(healthyUuid, { item: makeFileItem(healthyUuid, "ok.txt"), parent })

			// Missing meta
			writeFileData(missingMetaUuid, "data.txt")

			// Empty meta
			writeFileData(emptyMetaUuid, "data.txt")
			fs.set(`${FILES_DIR_URI}/${emptyMetaUuid}/${emptyMetaUuid}.filenmeta`, new Uint8Array([]))

			// Corrupt meta
			writeFileData(corruptMetaUuid, "data.txt")
			fs.set(`${FILES_DIR_URI}/${corruptMetaUuid}/${corruptMetaUuid}.filenmeta`, new Uint8Array([0xff, 0xfe]))

			// Empty meta-less dir with NO data file (crash / aborted-adoption residue)
			fs.set(`${FILES_DIR_URI}/${noDataUuid}`, "dir")

			// Non-uuid dir is ignored entirely
			fs.set(`${FILES_DIR_URI}/not-a-uuid`, "dir")

			const offline = await createOffline()
			const broken = (await offline.listBrokenStandaloneUuids()) as {
				uuid: string
				hasDataFile: boolean
				dataFileSize: number | null
			}[]

			expect(broken.map(entry => entry.uuid).sort()).toEqual([missingMetaUuid, emptyMetaUuid, corruptMetaUuid, noDataUuid].sort())

			const byUuid = new Map(broken.map(entry => [entry.uuid, entry]))

			// hasDataFile = any non-.filenmeta file present, dataFileSize = its on-disk byte size
			// (null without one) — together they drive rebuild vs redownload in the heal (a meta
			// rewrite is only allowed around bytes at the remote meta's exact size).
			expect(byUuid.get(missingMetaUuid)).toMatchObject({ hasDataFile: true, dataFileSize: 3 })
			expect(byUuid.get(emptyMetaUuid)).toMatchObject({ hasDataFile: true, dataFileSize: 3 })
			expect(byUuid.get(corruptMetaUuid)).toMatchObject({ hasDataFile: true, dataFileSize: 3 })
			expect(byUuid.get(noDataUuid)).toMatchObject({ hasDataFile: false, dataFileSize: null })
		})

		it("returns an empty array when everything is healthy", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const parent = makeParent("99999999-9999-9999-9999-999999999999")

			writeFileData(uuid, "ok.txt")
			writeFileMeta(uuid, { item: makeFileItem(uuid, "ok.txt"), parent })

			const offline = await createOffline()

			expect(await offline.listBrokenStandaloneUuids()).toEqual([])
		})

		it("skips re-reading metas listFiles already read, with the same result as a cold scan", async () => {
			const healthyUuid = "11111111-1111-1111-1111-111111111111"
			const dirMetaUuid = "22222222-2222-2222-2222-222222222222"
			const missingMetaUuid = "33333333-3333-3333-3333-333333333333"
			const parent = makeParent("99999999-9999-9999-9999-999999999999")

			writeFileData(healthyUuid, "ok.txt")
			writeFileMeta(healthyUuid, { item: makeFileItem(healthyUuid, "ok.txt"), parent })
			// Readable meta holding a non-file item: not listed, but listFiles already parsed it
			writeFileMeta(dirMetaUuid, { item: makeDirItem(dirMetaUuid, "dir"), parent })
			writeFileData(missingMetaUuid, "data.txt")

			const cold = await (await createOffline()).listBrokenStandaloneUuids()

			const offline = await createOffline()

			await offline.listFiles()

			const textSpy = vi.spyOn(File.prototype, "text")
			const warm = await offline.listBrokenStandaloneUuids()

			expect(warm).toEqual(cold)
			expect(warm.map((entry: { uuid: string }) => entry.uuid)).toEqual([missingMetaUuid])
			// Every meta listFiles read (incl. the missing one's null) is served from the parsed-meta cache
			expect(textSpy).not.toHaveBeenCalled()

			textSpy.mockRestore()
		})

		it("re-reads every meta after invalidation", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"
			const parent = makeParent("99999999-9999-9999-9999-999999999999")

			writeFileData(uuid, "ok.txt")
			writeFileMeta(uuid, { item: makeFileItem(uuid, "ok.txt"), parent })

			const offline = await createOffline()

			await offline.listFiles()

			// What every in-process meta writer does
			offline.invalidateStandaloneMeta(uuid)
			offline.invalidateCaches()
			fs.set(`${FILES_DIR_URI}/${uuid}/${uuid}.filenmeta`, new Uint8Array([0xff, 0xfe]))

			expect((await offline.listBrokenStandaloneUuids()).map((entry: { uuid: string }) => entry.uuid)).toEqual([uuid])
		})
	})

	describe("parsed metas are invalidated per uuid", () => {
		const treeA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
		const treeB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
		const fileS = "cccccccc-cccc-cccc-cccc-cccccccccccc"
		const parent = makeParent("99999999-9999-9999-9999-999999999999")

		function writeStore(): void {
			writeDirectoryMeta(treeA, {
				item: makeDirItem(treeA, "A"),
				parent,
				entries: makeEntries({ "/a.txt": makeFileItem("dddddddd-dddd-dddd-dddd-dddddddddddd", "a.txt") })
			})
			writeDirectoryMeta(treeB, {
				item: makeDirItem(treeB, "B"),
				parent,
				entries: makeEntries({ "/b.txt": makeFileItem("eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee", "b.txt") })
			})
			writeFileData(fileS, "s.txt")
			writeFileMeta(fileS, { item: makeFileItem(fileS, "s.txt"), parent })
		}

		it("a standalone rename re-reads only its own meta and rebuilds the same index as a cold instance", async () => {
			writeStore()

			const offline = await createOffline()

			await offline.updateIndex()

			const textSpy = vi.spyOn(File.prototype, "text")

			await offline.renameStandaloneFile({ item: makeFileItem(fileS, "renamed.txt"), parent })
			await offline.updateIndex()

			expect(textSpy).toHaveBeenCalledTimes(1)

			textSpy.mockRestore()

			const cold = await createOffline()

			await cold.updateIndex()

			expect(serialize(offline.indexCache)).toBe(serialize(cold.indexCache))
			expect(offline.indexCache.files[fileS].item.data.decryptedMeta.name).toBe("renamed.txt")
		})

		it("storeFile re-reads only the new file's meta, not every tree and standalone", async () => {
			writeStore()

			const offline = await createOffline()

			await offline.updateIndex()

			const newUuid = "ffffffff-ffff-ffff-ffff-ffffffffffff"

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }) => {
				if (destination instanceof File) {
					destination.writeSync(new Uint8Array([1]))
				}

				return { files: [], directories: [] }
			})

			const textSpy = vi.spyOn(File.prototype, "text")

			await expect(offline.storeFile({ file: makeFileItem(newUuid, "new.txt"), parent })).resolves.toBe(true)

			expect(textSpy).toHaveBeenCalledTimes(1)

			textSpy.mockRestore()

			expect(offline.indexCache.files[newUuid]).toBeDefined()
			expect(offline.indexCache.files[fileS]).toBeDefined()
			expect(offline.indexCache.directories[treeA]).toBeDefined()
			expect(offline.indexCache.directories[treeB]).toBeDefined()
		})

		it("updateTreeRootMeta re-parses only its own tree", async () => {
			writeStore()

			const offline = await createOffline()
			const metaB = await offline.readDirectoryMeta(treeB)

			await offline.readDirectoryMeta(treeA)

			const textSpy = vi.spyOn(File.prototype, "text")

			await offline.updateTreeRootMeta({ uuid: treeA, item: makeDirItem(treeA, "A2"), parent })

			expect((await offline.readDirectoryMeta(treeA)).item.data.decryptedMeta.name).toBe("A2")
			expect(await offline.readDirectoryMeta(treeB)).toBe(metaB)
			expect(textSpy).toHaveBeenCalledTimes(1)

			textSpy.mockRestore()
		})

		it("removeItem drops the removed tree's meta and keeps the other tree's", async () => {
			writeStore()

			const offline = await createOffline()

			await offline.updateIndex()

			const metaB = await offline.readDirectoryMeta(treeB)

			await offline.removeItem(makeDirItem(treeA, "A"))

			expect(await offline.readDirectoryMeta(treeA)).toBeNull()
			expect(await offline.readDirectoryMeta(treeB)).toBe(metaB)
			expect(offline.indexCache.directories[treeA]).toBeUndefined()
		})

		it("caches a broken standalone meta until this class rewrites it", async () => {
			writeFileData(fileS, "s.txt")
			fs.set(`${FILES_DIR_URI}/${fileS}/${fileS}.filenmeta`, new Uint8Array([0xff, 0xfe]))

			const offline = await createOffline()
			const textSpy = vi.spyOn(File.prototype, "text")

			expect((await offline.listBrokenStandaloneUuids()).map((entry: { uuid: string }) => entry.uuid)).toEqual([fileS])
			expect((await offline.listBrokenStandaloneUuids()).map((entry: { uuid: string }) => entry.uuid)).toEqual([fileS])
			expect(textSpy).toHaveBeenCalledTimes(1)

			textSpy.mockRestore()

			await offline.renameStandaloneFile({ item: makeFileItem(fileS, "s.txt"), parent })

			expect(await offline.listBrokenStandaloneUuids()).toEqual([])
		})

		it("an in-flight standalone read racing a write does not cache the old meta", async () => {
			writeFileMeta(fileS, { item: makeFileItem(fileS, "old.txt"), parent })

			const offline = await createOffline()
			const pending = offline.readStandaloneMeta(fileS)

			writeFileMeta(fileS, { item: makeFileItem(fileS, "new.txt"), parent })
			offline.invalidateStandaloneMeta(fileS)

			await pending

			expect((await offline.readStandaloneMeta(fileS)).item.data.decryptedMeta.name).toBe("new.txt")
		})

		it("an in-flight tree read racing a write does not cache the old meta", async () => {
			writeDirectoryMeta(treeA, { item: makeDirItem(treeA, "Old"), parent, entries: makeEntries({}) })

			const offline = await createOffline()
			const pending = offline.readDirectoryMeta(treeA)

			writeDirectoryMeta(treeA, { item: makeDirItem(treeA, "New"), parent, entries: makeEntries({}) })
			offline.invalidateTreeMeta(treeA)

			await pending

			expect((await offline.readDirectoryMeta(treeA)).item.data.decryptedMeta.name).toBe("New")
		})

		it("a read in flight across a full clear does not cache", async () => {
			writeDirectoryMeta(treeA, { item: makeDirItem(treeA, "Old"), parent, entries: makeEntries({}) })
			writeFileMeta(fileS, { item: makeFileItem(fileS, "old.txt"), parent })

			const offline = await createOffline()
			const pendingTree = offline.readDirectoryMeta(treeA)
			const pendingFile = offline.readStandaloneMeta(fileS)

			offline.invalidateAllMetas()
			writeDirectoryMeta(treeA, { item: makeDirItem(treeA, "New"), parent, entries: makeEntries({}) })
			writeFileMeta(fileS, { item: makeFileItem(fileS, "new.txt"), parent })

			await Promise.all([pendingTree, pendingFile])

			expect((await offline.readDirectoryMeta(treeA)).item.data.decryptedMeta.name).toBe("New")
			expect((await offline.readStandaloneMeta(fileS)).item.data.decryptedMeta.name).toBe("new.txt")
		})

		it("clearAll drops every parsed meta", async () => {
			writeStore()

			const offline = await createOffline()

			await offline.updateIndex()

			expect(await offline.readDirectoryMeta(treeA)).not.toBeNull()
			expect(await offline.readStandaloneMeta(fileS)).not.toBeNull()

			await offline.clearAll()

			expect(await offline.readDirectoryMeta(treeA)).toBeNull()
			expect(await offline.readStandaloneMeta(fileS)).toBeNull()
		})
	})

	describe("listBrokenTreeUuids", () => {
		it("reports uuid tree dirs with missing, empty, undecodable, or entries-less metas — and only those", async () => {
			const healthyUuid = "11111111-1111-1111-1111-111111111111"
			const missingMetaUuid = "22222222-2222-2222-2222-222222222222"
			const emptyMetaUuid = "33333333-3333-3333-3333-333333333333"
			const corruptMetaUuid = "44444444-4444-4444-4444-444444444444"
			const entriesLessUuid = "55555555-5555-5555-5555-555555555555"
			const parent = makeParent("99999999-9999-9999-9999-999999999999")

			// Healthy committed tree.
			writeDirectoryMeta(healthyUuid, {
				item: makeDirItem(healthyUuid, "Healthy"),
				parent,
				entries: {}
			})

			// Meta-less partial (crash residue) — invisible to listDirectories, must be reported.
			fs.set(`${DIRECTORIES_DIR_URI}/${missingMetaUuid}`, "dir")
			fs.set(`${DIRECTORIES_DIR_URI}/${missingMetaUuid}/orphan.txt`, new Uint8Array([1]))

			// Zero-byte meta.
			fs.set(`${DIRECTORIES_DIR_URI}/${emptyMetaUuid}`, "dir")
			fs.set(`${DIRECTORIES_DIR_URI}/${emptyMetaUuid}/${emptyMetaUuid}.filenmeta`, new Uint8Array([]))

			// Undecodable meta bytes.
			fs.set(`${DIRECTORIES_DIR_URI}/${corruptMetaUuid}`, "dir")
			fs.set(`${DIRECTORIES_DIR_URI}/${corruptMetaUuid}/${corruptMetaUuid}.filenmeta`, new Uint8Array([0xff, 0xfe]))

			// Directory-item meta without an entries field (legacy corrupt write) — rejected by
			// readDirectoryMeta, so it is broken for every tree reader.
			fs.set(`${DIRECTORIES_DIR_URI}/${entriesLessUuid}`, "dir")
			fs.set(
				`${DIRECTORIES_DIR_URI}/${entriesLessUuid}/${entriesLessUuid}.filenmeta`,
				new Uint8Array(
					new TextEncoder().encode(
						serialize({
							item: makeDirItem(entriesLessUuid, "Legacy"),
							parent
						})
					)
				)
			)

			// Non-uuid dirs are ignored entirely.
			fs.set(`${DIRECTORIES_DIR_URI}/not-a-uuid`, "dir")

			const offline = await createOffline()
			const broken = (await offline.listBrokenTreeUuids()) as string[]

			expect(broken.sort()).toEqual([missingMetaUuid, emptyMetaUuid, corruptMetaUuid, entriesLessUuid].sort())
		})

		it("returns an empty array when everything is healthy", async () => {
			writeDirectoryMeta("11111111-1111-1111-1111-111111111111", {
				item: makeDirItem("11111111-1111-1111-1111-111111111111", "Healthy"),
				parent: makeParent("99999999-9999-9999-9999-999999999999"),
				entries: {}
			})

			const offline = await createOffline()

			expect(await offline.listBrokenTreeUuids()).toEqual([])
		})
	})

	describe("removeTreeDirectory", () => {
		it("deletes directories/{uuid} recursively without touching the index", async () => {
			const uuid = "11111111-1111-1111-1111-111111111111"

			fs.set(`${DIRECTORIES_DIR_URI}/${uuid}`, "dir")
			fs.set(`${DIRECTORIES_DIR_URI}/${uuid}/orphan.txt`, new Uint8Array([1]))

			const offline = await createOffline()

			await offline.removeTreeDirectory(uuid)

			expect(fs.has(`${DIRECTORIES_DIR_URI}/${uuid}`)).toBe(false)
			expect(fs.has(`${DIRECTORIES_DIR_URI}/${uuid}/orphan.txt`)).toBe(false)
			// NO index update — broken trees were never indexed; callers batch one per pass.
			expect(fs.has(INDEX_FILE_URI)).toBe(false)
		})

		it("is a no-op for a uuid with no tree dir", async () => {
			const offline = await createOffline()

			await expect(offline.removeTreeDirectory("22222222-2222-2222-2222-222222222222")).resolves.toBeUndefined()
		})
	})

	describe("reads racing a commit", () => {
		const uuid = "11111111-1111-1111-1111-111111111111"
		const parent = makeParent("22222222-2222-2222-2222-222222222222")

		// Holds the next meta text() read open: its content is taken at call time, as a native read
		// that opened the file before an atomic rename would return the pre-commit bytes.
		function gateNextTextRead(): { started: Promise<void>; release: () => void } {
			let release!: () => void
			let markStarted!: () => void
			const gate = new Promise<void>(resolve => {
				release = resolve
			})
			const started = new Promise<void>(resolve => {
				markStarted = resolve
			})

			vi.spyOn(File.prototype, "text").mockImplementationOnce(function (this: File) {
				const content = this.textSync()

				markStarted()

				return gate.then(() => content)
			})

			return { started, release }
		}

		afterEach(() => {
			vi.restoreAllMocks()
		})

		it("a listing that started before a commit does not repopulate the cleared cache", async () => {
			writeFileData(uuid, "old.txt")
			writeFileMeta(uuid, { item: makeFileItem(uuid, "old.txt"), parent })

			const offline = await createOffline()
			const { started, release } = gateNextTextRead()
			const listing = offline.listFiles()

			await started
			await offline.renameStandaloneFile({ item: makeFileItem(uuid, "new.txt"), parent })

			release()

			// The racing read itself still answers with what it read.
			expect((await listing)[0].item.data.decryptedMeta.name).toBe("old.txt")
			expect(offline.listFilesCache).toBeNull()
			expect((await offline.listFiles())[0].item.data.decryptedMeta.name).toBe("new.txt")
		})

		it("a commit landing mid-rebuild is not covered by that rebuild's no-mutation skip", async () => {
			writeFileData(uuid, "old.txt")
			writeFileMeta(uuid, { item: makeFileItem(uuid, "old.txt"), parent })

			const offline = await createOffline()

			await offline.updateIndex()
			await offline.renameStandaloneFile({ item: makeFileItem(uuid, "mid.txt"), parent })

			const { started, release } = gateNextTextRead()
			const rebuild = offline.updateIndex()

			await started
			await offline.renameStandaloneFile({ item: makeFileItem(uuid, "new.txt"), parent })

			release()

			await rebuild

			expect(offline.indexCache.files[uuid].item.data.decryptedMeta.name).toBe("mid.txt")
			expect(offline.uuidToTopLevelCache).not.toBeNull()

			await offline.updateIndex()

			expect(offline.indexCache.files[uuid].item.data.decryptedMeta.name).toBe("new.txt")
		})
	})

	describe("removeItem per-uuid lock", () => {
		// Fix: without the per-uuid lock, a removeItem racing a same-uuid reconcileTree could
		// delete the tree mid-download and then be resurrected by that pass's meta commit.
		it("waits for an in-flight same-uuid reconcile, so the removal lands after the commit (no resurrection)", async () => {
			const treeUuid = "11111111-1111-1111-1111-111111111111"
			const fileUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
			const parent = makeParent("99999999-9999-9999-9999-999999999999")
			const dirItem = makeDirItem(treeUuid, "Tree")
			const treeUri = `${DIRECTORIES_DIR_URI}/${treeUuid}`

			// Committed tree on disk so removeItem finds its meta.
			writeDirectoryMeta(treeUuid, {
				item: dirItem,
				parent,
				entries: {}
			})

			const offline = await createOffline()

			let releaseDownload!: () => void
			const downloadGate = new Promise<void>(resolve => {
				releaseDownload = resolve
			})

			let downloadStarted!: () => void
			const downloadStartedPromise = new Promise<void>(resolve => {
				downloadStarted = resolve
			})

			vi.mocked(transfers.download).mockImplementationOnce(async ({ destination }): Promise<any> => {
				downloadStarted()

				await downloadGate

				fs.set((destination as { uri: string }).uri, new Uint8Array([1]))

				return {
					files: [],
					directories: [],
					errors: []
				}
			})

			mockListing({ files: [makeListingFile(fileUuid, "a.txt", "a.txt", 1n)] })

			const reconcile = offline.reconcileTree({ directory: dirItem, parent, skipIndexUpdate: true })

			await downloadStartedPromise

			// removeItem for the SAME uuid must park on the per-uuid lock, not interleave.
			let removed = false
			const removal = (offline.removeItem(dirItem) as Promise<void>).then(() => {
				removed = true
			})

			await Promise.resolve()
			await Promise.resolve()
			await Promise.resolve()

			expect(removed).toBe(false)
			expect(fs.has(treeUri)).toBe(true)

			releaseDownload()

			await expect(reconcile).resolves.toEqual([])
			await removal

			// The removal ran strictly AFTER the commit — final state is removed, not resurrected.
			expect(removed).toBe(true)
			expect(fs.has(treeUri)).toBe(false)
			expect(fs.has(`${treeUri}/${treeUuid}.filenmeta`)).toBe(false)
		})
	})
})

describe("Offline: concurrent stores, removals and passes", () => {
	const parent = makeParent("99999999-9999-9999-9999-999999999999")
	const treeUuid = "11111111-1111-1111-1111-111111111111"
	const treeUri = `${DIRECTORIES_DIR_URI}/${treeUuid}`
	const ErrorKindMock = ErrorKind as unknown as { ContentHashMismatch: number; Reqwest: number; TlsVerification: number }

	function uuidAt(index: number): string {
		return `${index.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`
	}

	function deferred(): { promise: Promise<void>; resolve: () => void } {
		let resolve!: () => void
		const promise = new Promise<void>(r => {
			resolve = r
		})

		return { promise, resolve }
	}

	async function settle(): Promise<void> {
		for (let i = 0; i < 50; i++) {
			await Promise.resolve()
		}
	}

	type DownloadArgs = { item: DriveItem; destination: { uri: string }; signal?: AbortSignal; automatic?: boolean }

	// Writes the bytes a file download delivers.
	function deliver({ item, destination }: DownloadArgs): any {
		fs.set(destination.uri, new Uint8Array(Number((item.data.decryptedMeta as { size: bigint }).size)))

		return { files: [], directories: [] }
	}

	// Every download waits for its gate, or resolves null when its signal aborts, like transferCore.
	function gateDownloads(): { release: () => void; started: DownloadArgs[] } {
		const gate = deferred()
		const started: DownloadArgs[] = []

		vi.mocked(transfers.download).mockImplementation((async (args: DownloadArgs) => {
			started.push(args)

			const aborted = new Promise<"aborted">(resolve => {
				if (args.signal?.aborted) {
					resolve("aborted")
				}

				args.signal?.addEventListener("abort", () => resolve("aborted"))
			})

			if ((await Promise.race([gate.promise, aborted])) === "aborted") {
				return null
			}

			return deliver(args)
		}) as any)

		return { release: gate.resolve, started }
	}

	function sdkError(kind: number, message = "sdk error"): Error & { kind: () => number } {
		return Object.assign(new Error(message), { kind: () => kind })
	}

	function countIndexWrites(): () => number {
		const spy = vi.spyOn(fs, "set")

		return () => spy.mock.calls.filter(call => call[0] === INDEX_FILE_URI).length
	}

	function listing({ files = [], dirs = [] }: { files?: unknown[]; dirs?: unknown[] }): void {
		vi.mocked(auth.getSdkClients).mockResolvedValue({
			authedSdkClient: {
				listDirRecursiveWithPaths: vi.fn().mockResolvedValue({ files, dirs })
			}
		} as any)
	}

	// A committed tree holding `names`, two bytes each.
	function seedTree(names: string[]): { dirItem: DriveItem; files: { uuid: string; name: string }[] } {
		const dirItem = makeDirItem(treeUuid, "Tree")
		const files = names.map((name, i) => ({ uuid: uuidAt(i + 1), name }))
		const byPath: Record<string, DriveItem> = {}

		for (const { uuid, name } of files) {
			byPath[`/${name}`] = makeFileItem(uuid, name, 2n)
		}

		writeDirectoryMeta(treeUuid, { item: dirItem, parent, entries: makeEntries(byPath) })

		for (const { name } of files) {
			fs.set(`${treeUri}/${name}`, new Uint8Array(2))
		}

		return { dirItem, files }
	}

	function listed(files: { uuid: string; name: string }[]): unknown[] {
		return files.map(({ uuid, name }) => makeListingFile(uuid, name, name, 2n))
	}

	beforeEach(() => {
		fs.clear()
		vi.clearAllMocks()
		vi.mocked(transfers.download)
			.mockReset()
			.mockImplementation((async (args: DownloadArgs) => deliver(args)) as any)
		vi.mocked(auth.getSdkClients).mockReset()
		listing({})
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.useRealTimers()
	})

	describe("heals against a running store", () => {
		const fileUuid = uuidAt(1)
		const file = makeFileItem(fileUuid, "video.mp4", 2n)

		it("a queued heal removal keeps a standalone file that was committed meanwhile", async () => {
			const offline = await createOffline()
			const { release } = gateDownloads()
			const store = offline.storeFile({ file, parent })

			await settle()

			const removal = offline.removeStandaloneDirectory(fileUuid)

			release()

			await expect(store).resolves.toBe(true)
			await removal

			expect(fs.has(`${FILES_DIR_URI}/${fileUuid}/video.mp4`)).toBe(true)
			await expect(offline.isItemStored(file)).resolves.toBe(true)
		})

		it("a queued heal removal keeps a tree that was committed meanwhile", async () => {
			const offline = await createOffline()
			const directory = makeDirItem(treeUuid, "Tree")
			const gate = deferred()

			listing({ files: [makeListingFile(fileUuid, "a.txt", "a.txt", 2n)] })
			vi.mocked(transfers.download).mockImplementation((async ({ destination }: DownloadArgs) => {
				await gate.promise

				fs.set(`${destination.uri}/a.txt`, new Uint8Array(2))

				return { errors: [], scanErrors: [] }
			}) as any)

			const store = offline.storeDirectory({ directory, parent })

			await settle()

			const removal = offline.removeTreeDirectory(treeUuid)

			gate.resolve()

			await expect(store).resolves.toEqual([])
			await removal

			expect(fs.has(`${treeUri}/a.txt`)).toBe(true)
			await expect(offline.isItemStored(directory)).resolves.toBe(true)
		})

		it("the broken scans leave out entries that are being stored or queue for it", async () => {
			const offline = await createOffline()
			const { release } = gateDownloads()

			listing({ files: [makeListingFile(uuidAt(9), "a.txt", "a.txt", 2n)] })
			fs.set(`${FILES_DIR_URI}/${uuidAt(7)}`, "dir")

			const stores = [
				offline.storeFile({ file, parent }),
				offline.storeDirectory({ directory: makeDirItem(treeUuid, "Tree"), parent })
			]

			await settle()

			expect(fs.has(`${FILES_DIR_URI}/${fileUuid}`)).toBe(true)
			expect(fs.has(treeUri)).toBe(true)
			expect((await offline.listBrokenStandaloneUuids()).map(({ uuid }: { uuid: string }) => uuid)).toEqual([uuidAt(7)])
			await expect(offline.listBrokenTreeUuids()).resolves.toEqual([])

			release()

			await Promise.allSettled(stores)

			expect(offline.activeSections.size).toBe(0)
		})

		it("redownloadStandaloneFile with onlyIfBroken leaves a committed file alone", async () => {
			const offline = await createOffline()
			const { release, started } = gateDownloads()
			const store = offline.storeFile({ file, parent })

			await settle()

			const heal = offline.redownloadStandaloneFile({ item: file, parent, onlyIfBroken: true })

			release()

			await expect(store).resolves.toBe(true)
			await expect(heal).resolves.toBe(false)
			expect(started).toHaveLength(1)
		})

		it("redownloadStandaloneFile does not bring back a store that was cancelled while it waited", async () => {
			const offline = await createOffline()
			const controller = new AbortController()
			const { started } = gateDownloads()
			const store = offline.storeFile({ file, parent, signal: controller.signal })

			await settle()

			const heal = offline.redownloadStandaloneFile({ item: file, parent, onlyIfBroken: true })

			controller.abort()

			await expect(store).resolves.toBe(false)
			await expect(heal).resolves.toBe(false)
			expect(started).toHaveLength(1)
			expect(fs.has(`${FILES_DIR_URI}/${fileUuid}`)).toBe(false)
		})

		it("onlyIfBroken still heals a broken standalone file and a broken tree", async () => {
			const offline = await createOffline()

			fs.set(`${FILES_DIR_URI}/${fileUuid}`, "dir")
			fs.set(treeUri, "dir")
			listing({ files: [] })

			await expect(offline.redownloadStandaloneFile({ item: file, parent, onlyIfBroken: true })).resolves.toBe(true)
			await expect(offline.reconcileTree({ directory: makeDirItem(treeUuid, "Tree"), parent, onlyIfBroken: true })).resolves.toEqual(
				[]
			)

			expect(fs.has(`${FILES_DIR_URI}/${fileUuid}/video.mp4`)).toBe(true)
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries).toEqual({})
		})

		it("reconcileTree with onlyIfBroken does not list a tree whose meta is readable", async () => {
			const { dirItem } = seedTree(["a.txt"])
			const offline = await createOffline()

			await expect(offline.reconcileTree({ directory: dirItem, parent, onlyIfBroken: true })).resolves.toEqual([])
			expect(auth.getSdkClients).not.toHaveBeenCalled()
		})
	})

	describe("an entry removed before a pass reaches it", () => {
		it.each([false, true])("reconcileTree does not restore the tree (cleared: %s)", async cleared => {
			const { dirItem, files } = seedTree(["a.txt"])
			const offline = await createOffline()

			await offline.updateIndex()
			listing({ files: listed(files) })

			await (cleared ? offline.clearAll() : offline.removeItem(dirItem))
			await expect(offline.reconcileTree({ directory: dirItem, parent })).resolves.toEqual([])

			expect(transfers.download).not.toHaveBeenCalled()
			expect(fs.has(treeUri)).toBe(false)
			await expect(offline.isItemStored(dirItem)).resolves.toBe(false)
		})

		it("redownloadStandaloneFile does not restore the file", async () => {
			const file = makeFileItem(uuidAt(1), "a.txt", 2n)
			const offline = await createOffline()

			await offline.storeFile({ file, parent })
			await offline.removeItem(file)
			vi.mocked(transfers.download).mockClear()

			await expect(offline.redownloadStandaloneFile({ item: file, parent })).resolves.toBe(false)
			expect(transfers.download).not.toHaveBeenCalled()
			expect(fs.has(`${FILES_DIR_URI}/${uuidAt(1)}`)).toBe(false)
		})
	})

	describe("coalesced index writes", () => {
		it("a bulk store writes the index once at the start and once at the end, with the in-memory index current after each file", async () => {
			vi.useFakeTimers()

			seedTree(["nested.txt"])

			const offline = await createOffline()

			await offline.updateIndex()

			const writes = countIndexWrites()
			const items = Array.from({ length: 20 }, (_, i) => makeFileItem(uuidAt(100 + i), `${i}.jpg`, 2n))

			for (const file of items) {
				await offline.storeFile({ file, parent })

				expect(offline.isItemStoredSync(file)).toBe(true)
				expect(offline.isItemTopLevelStoredSync(file)).toBe(true)
			}

			expect(writes()).toBe(1)

			await vi.advanceTimersByTimeAsync(30_000)

			expect(writes()).toBe(2)
			expect(Object.keys(readIndex().files)).toHaveLength(21)

			const cold = await createOffline()

			await cold.updateIndex()

			expect(serialize(cold.indexCache)).toBe(serialize(offline.indexCache))
		})

		it("a bulk removal keeps the in-memory index current and flushes once", async () => {
			vi.useFakeTimers()

			const items = Array.from({ length: 10 }, (_, i) => makeFileItem(uuidAt(100 + i), `${i}.jpg`, 2n))

			for (const item of items) {
				writeFileData(item.data.uuid, item.data.decryptedMeta?.name ?? "")
				writeFileMeta(item.data.uuid, { item, parent })
			}

			const offline = await createOffline()

			await offline.updateIndex()

			const writes = countIndexWrites()

			for (const item of items) {
				await offline.removeItem(item)

				expect(offline.isItemStoredSync(item)).toBe(false)
			}

			expect(writes()).toBe(1)

			await vi.advanceTimersByTimeAsync(30_000)

			expect(writes()).toBe(2)
			expect(readIndex().files).toEqual({})
		})

		it("a store of a pass is in the in-memory index at once and writes nothing before the pass does", async () => {
			vi.useFakeTimers()

			const offline = await createOffline()
			const first = makeFileItem(uuidAt(1), "1.jpg", 2n)
			const second = makeFileItem(uuidAt(2), "2.jpg", 2n)

			await offline.updateIndex()

			const writes = countIndexWrites()

			for (const file of [first, second]) {
				await offline.storeFile({ file, parent, skipIndexUpdate: true })

				expect(offline.isItemStoredSync(file)).toBe(true)
			}

			await expect(offline.storeFile({ file: second, parent })).resolves.toBe(true)
			await vi.advanceTimersByTimeAsync(30_000)

			expect(transfers.download).toHaveBeenCalledTimes(2)
			expect(writes()).toBe(0)

			await offline.updateIndex()

			expect(writes()).toBe(1)
			expect(Object.keys(readIndex().files).sort()).toEqual([uuidAt(1), uuidAt(2)])
		})

		it("updateIndex writes what a commit left unwritten, although the in-memory index already holds it", async () => {
			const offline = await createOffline()
			const first = makeFileItem(uuidAt(1), "1.jpg", 2n)
			const second = makeFileItem(uuidAt(2), "2.jpg", 2n)

			await offline.storeFile({ file: first, parent })
			await offline.storeFile({ file: second, parent })

			expect(readIndex().files[uuidAt(2)]).toBeUndefined()

			await offline.updateIndex()

			expect(readIndex().files[uuidAt(2)]).toBeDefined()
			expect(offline.indexFlushTimer).toBeNull()
		})

		it("updateIndex writes a tree commit that only rebuilt the in-memory index", async () => {
			const offline = await createOffline()
			const directory = makeDirItem(treeUuid, "Tree")

			await offline.storeFile({ file: makeFileItem(uuidAt(1), "1.jpg", 2n), parent })
			await offline.storeDirectory({ directory, parent })

			expect(offline.isItemStoredSync(directory)).toBe(true)
			expect(readIndex().directories[treeUuid]).toBeUndefined()

			await offline.updateIndex()

			expect(readIndex().directories[treeUuid]).toBeDefined()
		})

		it("removing a standalone copy keeps a file that a stored tree also holds", async () => {
			const { files } = seedTree(["a.txt"])
			const nested = makeFileItem(files[0]?.uuid ?? "", "a.txt", 2n)

			writeFileData(nested.data.uuid, "a.txt")
			writeFileMeta(nested.data.uuid, { item: nested, parent })

			const offline = await createOffline()

			await offline.updateIndex()
			await offline.storeFile({ file: makeFileItem(uuidAt(50), "other.jpg", 2n), parent })
			await offline.removeItem(nested)

			expect(fs.has(`${FILES_DIR_URI}/${nested.data.uuid}`)).toBe(false)
			expect(offline.isItemStoredSync(nested)).toBe(true)
			expect(offline.isItemTopLevelStoredSync(nested)).toBe(false)
		})

		it("a removed item can be stored again before the trailing write", async () => {
			const offline = await createOffline()
			const file = makeFileItem(uuidAt(1), "1.jpg", 2n)

			await offline.storeFile({ file, parent })
			await offline.removeItem(file)
			await expect(offline.storeFile({ file, parent })).resolves.toBe(true)

			expect(transfers.download).toHaveBeenCalledTimes(2)
			expect(fs.has(`${FILES_DIR_URI}/${uuidAt(1)}/1.jpg`)).toBe(true)
		})

		it("a rebuild that scanned the disk earlier does not lose a commit", async () => {
			const offline = await createOffline()
			const file = makeFileItem(uuidAt(2), "2.jpg", 2n)

			await offline.storeFile({ file: makeFileItem(uuidAt(1), "1.jpg", 2n), parent })
			offline.invalidateCaches()

			const scanned = deferred()
			const listFiles = offline.listFiles.bind(offline)

			vi.spyOn(offline, "listFiles").mockImplementationOnce(async () => {
				const result = await listFiles()

				await scanned.promise

				return result
			})

			const rebuild = offline.updateIndex()

			await settle()

			const store = offline.storeFile({ file, parent })

			await settle()
			scanned.resolve()
			await Promise.all([rebuild, store])

			expect(offline.isItemStoredSync(file)).toBe(true)
		})

		it("a failed index write does not undo the stored file, and the next write repairs the index", async () => {
			const offline = await createOffline()
			const file = makeFileItem(uuidAt(1), "1.jpg", 2n)
			const originalMoveSync = File.prototype.moveSync

			vi.spyOn(File.prototype, "moveSync").mockImplementation(function (this: File, ...args: Parameters<File["moveSync"]>) {
				if ((args[0] as { uri: string }).uri === INDEX_FILE_URI) {
					throw new Error("disk full")
				}

				return originalMoveSync.apply(this, args)
			})

			await expect(offline.storeFile({ file, parent })).resolves.toBe(true)
			expect(offline.isItemStoredSync(file)).toBe(true)
			expect(fs.has(INDEX_FILE_URI)).toBe(false)

			vi.mocked(File.prototype.moveSync).mockRestore()

			await offline.updateIndex()

			expect(readIndex().files[uuidAt(1)]).toBeDefined()
		})

		it("clearAll drops the pending flush", async () => {
			const offline = await createOffline()

			await offline.storeFile({ file: makeFileItem(uuidAt(1), "1.jpg", 2n), parent })
			await offline.storeFile({ file: makeFileItem(uuidAt(2), "2.jpg", 2n), parent })

			expect(offline.indexFlushTimer).not.toBeNull()

			await offline.clearAll()

			expect(offline.indexFlushTimer).toBeNull()
			expect(readIndex()).toEqual({ files: {}, directories: {} })
		})
	})

	describe("removals and clears next to queued downloads", () => {
		it("removing another item does not wait for running and queued downloads", async () => {
			const stored = makeFileItem(uuidAt(1), "stored.jpg", 2n)
			const offline = await createOffline()

			await offline.storeFile({ file: stored, parent })

			const { release, started } = gateDownloads()
			const stores = [10, 11, 12, 13].map(i => offline.storeFile({ file: makeFileItem(uuidAt(i), `${i}.jpg`, 2n), parent }))

			await settle()
			expect(started).toHaveLength(3)

			await offline.removeItem(stored)

			expect(started).toHaveLength(3)
			expect(offline.isItemStoredSync(stored)).toBe(false)

			release()

			await expect(Promise.all(stores)).resolves.toEqual([true, true, true, true])
		})

		it("removing a tree whose pass only waits for a download slot does not wait for unrelated downloads", async () => {
			const { dirItem, files } = seedTree(["a.txt"])
			const offline = await createOffline()
			const { release, started } = gateDownloads()
			const stores = [10, 11, 12].map(i => offline.storeFile({ file: makeFileItem(uuidAt(i), `${i}.jpg`, 2n), parent }))

			await settle()
			listing({ files: listed([...files, { uuid: uuidAt(9), name: "new.txt" }]) })

			const reconcile = offline.reconcileTree({ directory: dirItem, parent })
			let removed = false
			const removal = offline.removeItem(dirItem).then(() => {
				removed = true
			})

			await settle()

			const removedWhileDownloading = removed

			release()
			await Promise.all([...stores, removal])

			expect(removedWhileDownloading).toBe(true)
			await expect(reconcile).resolves.toEqual([])
			expect(started).toHaveLength(3)
			expect(fs.has(treeUri)).toBe(false)
			expect(offline.isItemStoredSync(dirItem)).toBe(false)
		})

		it("clearAll ends running and queued stores without starting the queued ones, and later stores work", async () => {
			const offline = await createOffline()
			const { release, started } = gateDownloads()
			const stores = [10, 11, 12, 13, 14].map(i => offline.storeFile({ file: makeFileItem(uuidAt(i), `${i}.jpg`, 2n), parent }))
			const directoryStore = offline.storeDirectory({ directory: makeDirItem(treeUuid, "Tree"), parent })

			await settle()
			await offline.clearAll()

			await expect(Promise.all(stores)).resolves.toEqual([false, false, false, false, false])
			await expect(directoryStore).resolves.toEqual([])
			expect(started).toHaveLength(3)
			expect([...fs.keys()].filter(key => key.startsWith(`${FILES_DIR_URI}/`) || key.startsWith(`${DIRECTORIES_DIR_URI}/`))).toEqual(
				[]
			)

			release()

			await expect(offline.storeFile({ file: makeFileItem(uuidAt(20), "20.jpg", 2n), parent })).resolves.toBe(true)
		})

		it("an error after cancel() counts as the abort, for a file and for a directory", async () => {
			const offline = await createOffline()
			const gate = deferred()

			vi.mocked(transfers.download).mockImplementation(async () => {
				await gate.promise

				throw new Error("Not authenticated")
			})
			vi.mocked(auth.getSdkClients).mockImplementation(async () => {
				await gate.promise

				throw new Error("Not authenticated")
			})

			const onIncomplete = vi.fn()
			const file = offline.storeFile({ file: makeFileItem(uuidAt(1), "1.jpg", 2n), parent })
			const directory = offline.reconcileTree({ directory: makeDirItem(treeUuid, "Tree"), parent, initialStore: true, onIncomplete })

			await settle()
			offline.cancel()
			gate.resolve()

			await expect(file).resolves.toBe(false)
			await expect(directory).resolves.toEqual([])
			expect(onIncomplete).toHaveBeenCalledTimes(1)
			expect(fs.has(`${FILES_DIR_URI}/${uuidAt(1)}`)).toBe(false)
			expect(fs.has(treeUri)).toBe(false)
		})

		it("single-file downloads of a pass that fail after cancel() are not reported", async () => {
			const { dirItem, files } = seedTree(["a.txt"])
			const offline = await createOffline()
			const gate = deferred()
			const onIncomplete = vi.fn()

			listing({ files: listed([...files, { uuid: uuidAt(8), name: "8.txt" }, { uuid: uuidAt(9), name: "9.txt" }]) })
			vi.mocked(transfers.download).mockImplementation(async () => {
				await gate.promise

				throw new Error("Not authenticated")
			})

			const reconcile = offline.reconcileTree({ directory: dirItem, parent, onIncomplete })

			await settle()
			expect(transfers.download).toHaveBeenCalledTimes(2)
			offline.cancel()
			gate.resolve()

			await expect(reconcile).resolves.toEqual([])
			expect(onIncomplete).toHaveBeenCalledTimes(1)
		})

		it("cancel() keeps a committed tree and a standalone file that were queued for a pass", async () => {
			const { dirItem, files } = seedTree(["a.txt"])
			const standalone = makeFileItem(uuidAt(30), "s.txt", 2n)

			writeFileData(standalone.data.uuid, "s.txt")
			writeFileMeta(standalone.data.uuid, { item: standalone, parent })
			listing({ files: listed([...files, { uuid: uuidAt(31), name: "new.txt" }]) })

			const offline = await createOffline()
			const { started } = gateDownloads()
			const stores = [10, 11, 12].map(i => offline.storeFile({ file: makeFileItem(uuidAt(i), `${i}.jpg`, 2n), parent }))

			await settle()

			const reconcile = offline.reconcileTree({ directory: dirItem, parent })
			const redownload = offline.redownloadStandaloneFile({ item: standalone, parent })

			await settle()
			offline.cancel()

			await expect(reconcile).resolves.toEqual([])
			await expect(redownload).resolves.toBe(false)
			await Promise.all(stores)

			expect(started).toHaveLength(3)
			expect(fs.has(`${treeUri}/a.txt`)).toBe(true)
			expect(fs.has(`${FILES_DIR_URI}/${uuidAt(30)}/s.txt`)).toBe(true)
		})
	})

	describe("onIncomplete and automatic", () => {
		it("reports a network failure of the listing, but not another failure", async () => {
			const { dirItem } = seedTree(["a.txt"])
			const offline = await createOffline()

			for (const { error, calls } of [
				{ error: sdkError(ErrorKindMock.Reqwest), calls: 1 },
				{ error: sdkError(ErrorKindMock.TlsVerification), calls: 1 },
				{ error: new Error("decode"), calls: 0 }
			]) {
				const onIncomplete = vi.fn()

				vi.mocked(auth.getSdkClients).mockResolvedValue({
					authedSdkClient: {
						listDirRecursiveWithPaths: vi.fn().mockRejectedValue(error)
					}
				} as any)

				const errors = await offline.reconcileTree({ directory: dirItem, parent, onIncomplete })

				expect(errors.map((e: { kind: string }) => e.kind)).toEqual(["listing"])
				expect(onIncomplete).toHaveBeenCalledTimes(calls)
			}
		})

		it("reports a network failure of a file, of the directory download and of one of its entries", async () => {
			const { dirItem, files } = seedTree(["a.txt"])
			const offline = await createOffline()
			const run = async (thorough: boolean): Promise<number> => {
				const onIncomplete = vi.fn()

				listing({ files: listed([...files, { uuid: uuidAt(9), name: "new.txt" }]) })
				await offline.reconcileTree({ directory: dirItem, parent, thorough, onIncomplete })

				return onIncomplete.mock.calls.length
			}

			vi.mocked(transfers.download).mockRejectedValue(sdkError(ErrorKindMock.Reqwest))

			await expect(run(false)).resolves.toBe(1)
			await expect(run(true)).resolves.toBe(1)

			vi.mocked(transfers.download).mockResolvedValue({
				errors: [{ path: "/x/new.txt", error: sdkError(ErrorKindMock.Reqwest), item: {} }],
				scanErrors: []
			} as any)

			await expect(run(true)).resolves.toBe(1)
		})

		it("marks the downloads of a pass as automatic and those of a manual store not", async () => {
			const { dirItem, files } = seedTree(["a.txt"])
			const offline = await createOffline()
			const { release, started } = gateDownloads()

			release()
			listing({ files: listed([...files, { uuid: uuidAt(9), name: "new.txt" }]) })

			await offline.reconcileTree({ directory: dirItem, parent })
			await offline.storeFile({ file: makeFileItem(uuidAt(20), "adopted.txt", 2n), parent, skipIndexUpdate: true })
			await offline.redownloadStandaloneFile({ item: makeFileItem(uuidAt(20), "adopted.txt", 2n), parent })
			await offline.storeFile({ file: makeFileItem(uuidAt(21), "manual.txt", 2n), parent })
			await offline.storeDirectory({ directory: makeDirItem(uuidAt(22), "Manual"), parent }).catch(() => {})

			expect(started.map(args => args.automatic === true)).toEqual([true, true, true, false, false])
		})
	})

	describe("downloading only what a tree is missing", () => {
		it("downloads a new file on its own, creates new directories, commits and sweeps", async () => {
			const { dirItem, files } = seedTree(["a.txt", "b.txt"])

			fs.set(`${treeUri}/stray.txt`, new Uint8Array(1))
			listing({
				files: [...listed(files), makeListingFile(uuidAt(9), "sub/deep/new.txt", "new.txt", 2n)],
				dirs: [
					makeListingDir(uuidAt(21), "sub/deep", "deep"),
					makeListingDir(uuidAt(20), "sub", "sub"),
					makeListingDir(uuidAt(22), "empty", "empty")
				]
			})

			const offline = await createOffline()

			await expect(offline.reconcileTree({ directory: dirItem, parent, background: true })).resolves.toEqual([])

			expect(transfers.download).toHaveBeenCalledTimes(1)
			expect(vi.mocked(transfers.download).mock.calls[0]?.[0]).toMatchObject({
				item: { data: { uuid: uuidAt(9) } },
				bypassCache: true,
				background: true
			})
			expect(fs.has(`${treeUri}/empty`)).toBe(true)
			expect(fs.has(`${treeUri}/stray.txt`)).toBe(false)
			expect(Object.keys(readDirectoryMetaFromDisk(treeUuid)?.entries ?? {}).sort()).toEqual(
				[uuidAt(1), uuidAt(2), uuidAt(9), uuidAt(20), uuidAt(21), uuidAt(22)].sort()
			)
		})

		it("also restores trusted files that are gone or truncated, but not one recorded with a different size", async () => {
			const { dirItem, files } = seedTree(["gone.txt", "short.txt", "drifted.txt"])
			const meta = readDirectoryMetaFromDisk(treeUuid) as DirectoryOfflineMeta
			const drifted = meta.entries[uuidAt(3)]

			if (!drifted) {
				throw new Error("missing fixture entry")
			}

			writeDirectoryMeta(treeUuid, { ...meta, entries: { ...meta.entries, [uuidAt(3)]: { ...drifted, diskSize: 1 } } })
			fs.delete(`${treeUri}/gone.txt`)
			fs.set(`${treeUri}/short.txt`, new Uint8Array(1))
			fs.set(`${treeUri}/drifted.txt`, new Uint8Array(1))
			listing({ files: listed([...files, { uuid: uuidAt(9), name: "new.txt" }]) })

			const offline = await createOffline()

			await expect(offline.reconcileTree({ directory: dirItem, parent })).resolves.toEqual([])

			expect(
				vi
					.mocked(transfers.download)
					.mock.calls.map(([{ item }]) => item.data.uuid)
					.sort()
			).toEqual([uuidAt(1), uuidAt(2), uuidAt(9)])
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[uuidAt(3)]?.diskSize).toBe(1)
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[uuidAt(2)]?.diskSize).toBeUndefined()
		})

		it("goes on after a failed file, does not commit, and downloads only that file on the next pass", async () => {
			const { dirItem, files } = seedTree(["a.txt"])
			const remote = [...files, { uuid: uuidAt(8), name: "bad.txt" }, { uuid: uuidAt(9), name: "good.txt" }]

			listing({ files: listed(remote) })
			vi.mocked(transfers.download).mockImplementation((async (args: DownloadArgs) => {
				if (args.item.data.uuid === uuidAt(8)) {
					throw new Error("chunk gone")
				}

				return deliver(args)
			}) as any)

			const offline = await createOffline()
			const errors = await offline.reconcileTree({ directory: dirItem, parent })

			expect(errors.find((e: { kind: string }) => e.kind === "download")).toMatchObject({
				itemUuid: uuidAt(8),
				name: "bad.txt",
				message: "chunk gone"
			})
			expect(fs.has(`${treeUri}/good.txt`)).toBe(true)
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[uuidAt(9)]).toBeUndefined()

			vi.mocked(transfers.download).mockClear()
			await offline.reconcileTree({ directory: dirItem, parent })

			expect(vi.mocked(transfers.download).mock.calls.map(([{ item }]) => item.data.uuid)).toEqual([uuidAt(8)])
		})

		it("does not delete and fetch again what an earlier pass finished: a replaced file, a file in a replaced directory", async () => {
			const dirItem = makeDirItem(treeUuid, "Tree")
			const kept = { uuid: uuidAt(1), name: "a.txt" }

			writeDirectoryMeta(treeUuid, {
				item: dirItem,
				parent,
				entries: {
					...makeEntries({
						"/a.txt": makeFileItem(uuidAt(1), "a.txt", 2n),
						"/edited.txt": makeFileItem(uuidAt(2), "edited.txt", 2n),
						"/sub/old.txt": makeFileItem(uuidAt(3), "old.txt", 2n)
					}),
					[uuidAt(20)]: { item: makeDirItem(uuidAt(20), "sub"), path: "/sub" }
				}
			})
			fs.set(`${treeUri}/a.txt`, new Uint8Array(2))
			fs.set(`${treeUri}/edited.txt`, new Uint8Array(2))
			fs.set(`${treeUri}/sub`, "dir")
			fs.set(`${treeUri}/sub/old.txt`, new Uint8Array(2))
			listing({
				files: [
					...listed([kept, { uuid: uuidAt(12), name: "edited.txt" }, { uuid: uuidAt(8), name: "bad.txt" }]),
					makeListingFile(uuidAt(13), "sub/new.txt", "new.txt", 2n)
				],
				dirs: [makeListingDir(uuidAt(21), "sub", "sub")]
			})

			let failing = true

			vi.mocked(transfers.download).mockImplementation((async (args: DownloadArgs) => {
				if (failing && args.item.data.uuid === uuidAt(8)) {
					throw new Error("chunk gone")
				}

				return deliver(args)
			}) as any)

			const offline = await createOffline()

			await offline.reconcileTree({ directory: dirItem, parent })
			expect(transfers.download).toHaveBeenCalledTimes(3)

			vi.mocked(transfers.download).mockClear()
			await offline.reconcileTree({ directory: dirItem, parent })

			expect(vi.mocked(transfers.download).mock.calls.map(([{ item }]) => item.data.uuid)).toEqual([uuidAt(8)])
			expect(fs.has(`${treeUri}/edited.txt`)).toBe(true)
			expect(fs.has(`${treeUri}/sub/new.txt`)).toBe(true)

			failing = false

			await expect(offline.reconcileTree({ directory: dirItem, parent })).resolves.toEqual([])
			expect(fs.has(`${treeUri}/sub/old.txt`)).toBe(false)
			expect(Object.keys(readDirectoryMetaFromDisk(treeUuid)?.entries ?? {}).sort()).toEqual(
				[uuidAt(1), uuidAt(8), uuidAt(12), uuidAt(13), uuidAt(21)].sort()
			)
		})

		it("after a restart, leaves files an interrupted pass finished to the directory download, which keeps them", async () => {
			const { dirItem, files } = seedTree(["a.txt"])
			const added = [7, 8, 9].map(i => ({ uuid: uuidAt(i), name: `new-${i}.txt` }))

			listing({ files: listed([...files, ...added]) })
			vi.mocked(transfers.download).mockImplementation((async (args: DownloadArgs) =>
				args.item.data.uuid === uuidAt(9) ? null : deliver(args)) as any)

			await (await createOffline()).reconcileTree({ directory: dirItem, parent })

			expect(transfers.download).toHaveBeenCalledTimes(3)

			// A new process: the directory download reports the file that keeps failing.
			vi.mocked(transfers.download)
				.mockClear()
				.mockImplementation((async (args: DownloadArgs) =>
					args.item.data.uuid === treeUuid
						? {
								errors: [
									{
										path: `${treeUri.replace("file://", "")}/new-9.txt`,
										error: { kind: () => ErrorKindMock.Reqwest, message: () => "network" },
										item: {}
									}
								],
								scanErrors: []
							}
						: deliver(args)) as any)

			const offline = await createOffline()

			await offline.reconcileTree({ directory: dirItem, parent })

			expect(vi.mocked(transfers.download).mock.calls.map(([{ item }]) => item.data.uuid)).toEqual([treeUuid])

			// The directory download vouched for the other two.
			vi.mocked(transfers.download).mockClear()

			await expect(offline.reconcileTree({ directory: dirItem, parent })).resolves.toEqual([])
			expect(vi.mocked(transfers.download).mock.calls.map(([{ item }]) => item.data.uuid)).toEqual([uuidAt(9)])
		})

		it("does not take over an unclaimed file of the same size at the path of a new one", async () => {
			const { dirItem, files } = seedTree(["a.txt"])

			fs.set(`${treeUri}/new.txt`, new Uint8Array([7, 7]))
			listing({ files: listed([...files, { uuid: uuidAt(9), name: "new.txt" }]) })

			const offline = await createOffline()

			await offline.reconcileTree({ directory: dirItem, parent })
			// Only the directory download compares it with the remote hash.
			expect(vi.mocked(transfers.download).mock.calls.map(([{ item }]) => item.data.uuid)).toEqual([treeUuid])
		})

		it.each([
			{ label: "failed", interrupted: async () => Promise.reject(new Error("offline")) },
			{ label: "aborted", interrupted: async () => null }
		])("repairs two files whose names were swapped when the pass that moved them $label", async ({ interrupted }) => {
			const { dirItem } = seedTree(["a.txt", "b.txt"])
			const contents: Record<string, number[]> = { "a.txt": [2, 2], "b.txt": [1, 1], "new.txt": [3, 3] }

			fs.set(`${treeUri}/a.txt`, new Uint8Array([1, 1]))
			fs.set(`${treeUri}/b.txt`, new Uint8Array([2, 2]))
			listing({
				files: listed([
					{ uuid: uuidAt(1), name: "b.txt" },
					{ uuid: uuidAt(2), name: "a.txt" },
					{ uuid: uuidAt(9), name: "new.txt" }
				])
			})
			vi.mocked(transfers.download).mockImplementation((async ({ item, destination }: DownloadArgs) => {
				if (item.data.uuid !== treeUuid) {
					return deliver({ item, destination })
				}

				for (const [name, bytes] of Object.entries(contents)) {
					fs.set(`${destination.uri}/${name}`, new Uint8Array(bytes))
				}

				return { errors: [], scanErrors: [] }
			}) as any)
			vi.mocked(transfers.download).mockImplementationOnce(interrupted as any)

			await (await createOffline()).reconcileTree({ directory: dirItem, parent })
			await expect((await createOffline()).reconcileTree({ directory: dirItem, parent })).resolves.toEqual([])

			expect(Array.from(fs.get(`${treeUri}/a.txt`) as Uint8Array)).toEqual([2, 2])
			expect(Array.from(fs.get(`${treeUri}/b.txt`) as Uint8Array)).toEqual([1, 1])
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[uuidAt(1)]?.path).toBe("/b.txt")
		})

		it.each([
			{ label: "a renamed file with a new one in its place", before: ["log"], rotated: ["log.1"] },
			{ label: "a chain of renames", before: ["log", "log.1"], rotated: ["log.1", "log.2"] },
			// Storage that tells them apart holds no "LOG.1" once "log.1" took its place.
			{ label: "a chain of renames through another case", before: ["log", "LOG.1"], rotated: ["log.1", "log.2"] }
		])("converges after an interrupted pass that moved $label", async ({ before, rotated }) => {
			const { dirItem } = seedTree(before)
			const names = [...rotated, "log"]
			const contentOf = (name: string): number[] => (name === "log" ? [9, 9] : [names.indexOf(name) + 1, 0])

			before.forEach((name, i) => {
				fs.set(`${treeUri}/${name}`, new Uint8Array([i + 1, 0]))
			})
			listing({
				files: listed([...rotated.map((name, i) => ({ uuid: uuidAt(i + 1), name })), { uuid: uuidAt(9), name: "log" }])
			})

			let finishes = false

			// Keeps what is right and writes the rest, like the SDK. The first run ends after the new file.
			vi.mocked(transfers.download).mockImplementation((async ({ destination }: DownloadArgs) => {
				fs.set(`${destination.uri}/log`, new Uint8Array(contentOf("log")))

				if (!finishes) {
					return null
				}

				for (const name of names) {
					if (fs.get(`${destination.uri}/${name}`)?.toString() !== contentOf(name).toString()) {
						fs.set(`${destination.uri}/${name}`, new Uint8Array(contentOf(name)))
					}
				}

				return { errors: [], scanErrors: [] }
			}) as any)

			await (await createOffline()).reconcileTree({ directory: dirItem, parent })

			// A pass that is interrupted again leaves the moved files where they belong.
			await expect((await createOffline()).reconcileTree({ directory: dirItem, parent })).resolves.toEqual([])

			for (const name of names) {
				expect(Array.from(fs.get(`${treeUri}/${name}`) as Uint8Array)).toEqual(contentOf(name))
			}

			finishes = true

			await expect((await createOffline()).reconcileTree({ directory: dirItem, parent })).resolves.toEqual([])

			for (const name of names) {
				expect(Array.from(fs.get(`${treeUri}/${name}`) as Uint8Array)).toEqual(contentOf(name))
			}

			expect(
				Object.values(readDirectoryMetaFromDisk(treeUuid)?.entries ?? {})
					.map(({ path }) => path)
					.sort()
			).toEqual(names.map(name => `/${name}`).sort())
			expect([...fs.keys()].some(key => key.includes(".sync-tmp-"))).toBe(false)
		})

		it("a plain rename next to a new file still downloads only that file", async () => {
			const { dirItem } = seedTree(["a.txt"])

			listing({
				files: listed([
					{ uuid: uuidAt(1), name: "renamed.txt" },
					{ uuid: uuidAt(9), name: "new.txt" }
				])
			})

			await expect((await createOffline()).reconcileTree({ directory: dirItem, parent })).resolves.toEqual([])
			expect(vi.mocked(transfers.download).mock.calls.map(([{ item }]) => item.data.uuid)).toEqual([uuidAt(9)])
			expect(fs.has(`${treeUri}/renamed.txt`)).toBe(true)
		})

		it("an aborted file ends the pass without a commit", async () => {
			const { dirItem, files } = seedTree(["a.txt"])
			const onIncomplete = vi.fn()

			listing({ files: listed([...files, { uuid: uuidAt(9), name: "new.txt" }]) })
			vi.mocked(transfers.download).mockResolvedValue(null as any)

			const offline = await createOffline()

			await expect(offline.reconcileTree({ directory: dirItem, parent, onIncomplete })).resolves.toEqual([])
			expect(onIncomplete).toHaveBeenCalledTimes(1)
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[uuidAt(9)]).toBeUndefined()
		})

		it("reports a failed file with the SDK's message, not the wrapper's", async () => {
			const { dirItem, files } = seedTree(["a.txt"])

			listing({ files: listed([...files, { uuid: uuidAt(9), name: "new.txt" }]) })
			vi.mocked(transfers.download).mockRejectedValue(sdkError(ErrorKindMock.Reqwest, "text"))

			const errors = await (await createOffline()).reconcileTree({ directory: dirItem, parent })

			expect(errors.find(({ kind }: { kind: string }) => kind === "download")).toMatchObject({
				itemUuid: uuidAt(9),
				message: "inner text"
			})
		})

		it("remembers no uncommitted downloads of a tree that is gone", async () => {
			const { dirItem, files } = seedTree(["a.txt"])
			const offline = await createOffline()

			listing({ files: listed([...files, { uuid: uuidAt(8), name: "8.txt" }, { uuid: uuidAt(9), name: "9.txt" }]) })
			vi.mocked(transfers.download).mockImplementation((async (args: DownloadArgs) =>
				args.item.data.uuid === uuidAt(9) ? Promise.reject(new Error("failed")) : deliver(args)) as any)

			await offline.reconcileTree({ directory: dirItem, parent })
			expect(offline.uncommittedDownloads.size).toBe(1)

			await offline.removeItem(dirItem)
			expect(offline.uncommittedDownloads.size).toBe(0)

			// A first store that fails deletes its partial tree.
			vi.mocked(transfers.download).mockImplementation((async ({ destination }: DownloadArgs) => {
				fs.set(`${destination.uri}/a.txt`, new Uint8Array(2))

				return {
					errors: [{ path: "/x/9.txt", error: { kind: () => ErrorKindMock.Reqwest, message: () => "network" }, item: {} }],
					scanErrors: []
				}
			}) as any)

			await expect(offline.storeDirectory({ directory: dirItem, parent })).rejects.toThrow("network")
			expect(fs.has(treeUri)).toBe(false)
			expect(offline.uncommittedDownloads.size).toBe(0)
		})

		it("does not download a name that is not a single path component", async () => {
			const { dirItem, files } = seedTree(["a.txt"])

			listing({
				files: [
					...listed(files),
					makeListingFile(uuidAt(8), "../../escape.txt", "../../escape.txt", 2n),
					makeListingFile(uuidAt(9), "x/y/inside.txt", "inside.txt", 2n)
				],
				dirs: [makeListingDir(uuidAt(20), "x/y", "x/y")]
			})

			const offline = await createOffline()
			const errors = await offline.reconcileTree({ directory: dirItem, parent })

			expect(transfers.download).not.toHaveBeenCalled()
			expect(errors.every((e: { kind: string }) => e.kind === "verify")).toBe(true)
			expect(errors.map((e: { itemUuid: string }) => e.itemUuid)).toContain(uuidAt(8))
		})

		it.each([
			{ label: "many missing files", count: 17, options: {} },
			{ label: "a thorough pass", count: 1, options: { thorough: true } }
		])("keeps the directory download for $label", async ({ count, options }) => {
			const { dirItem, files } = seedTree(["a.txt"])
			const added = Array.from({ length: count }, (_, i) => ({ uuid: uuidAt(50 + i), name: `new-${i}.txt` }))

			listing({ files: listed([...files, ...added]) })
			vi.mocked(transfers.download).mockImplementation((async ({ destination }: DownloadArgs) => {
				for (const { name } of added) {
					fs.set(`${destination.uri}/${name}`, new Uint8Array(2))
				}

				return { errors: [], scanErrors: [] }
			}) as any)

			const offline = await createOffline()

			await expect(offline.reconcileTree({ directory: dirItem, parent, ...options })).resolves.toEqual([])
			expect(transfers.download).toHaveBeenCalledTimes(1)
			expect(vi.mocked(transfers.download).mock.calls[0]?.[0].item.data.uuid).toBe(treeUuid)
		})
	})

	describe("a rename that only changes the case of a name", () => {
		// Both spellings of a path exist on a case-insensitive volume.
		function answerForBothSpellings(...names: string[]): void {
			const get = fs.get.bind(fs)

			vi.spyOn(fs, "get").mockImplementation(
				uri =>
					get(uri) ??
					(names.some(name => uri === `${treeUri}/${name}`)
						? get(`${treeUri}/${uri.slice(treeUri.length + 1).toLowerCase()}`)
						: undefined)
			)
		}

		it("is moved, not taken for one an earlier pass already made", async () => {
			const { dirItem } = seedTree(["foto.jpg"])

			listing({ files: listed([{ uuid: uuidAt(1), name: "Foto.jpg" }]) })
			answerForBothSpellings("Foto.jpg")

			const offline = await createOffline()

			await expect(offline.reconcileTree({ directory: dirItem, parent })).resolves.toEqual([])

			expect(transfers.download).not.toHaveBeenCalled()
			expect([...fs.keys()]).toContain(`${treeUri}/Foto.jpg`)
			expect([...fs.keys()]).not.toContain(`${treeUri}/foto.jpg`)
		})

		it("is told apart when the new name is the old one of another moved file", async () => {
			const { dirItem } = seedTree(["a.jpg", "b.jpg"])

			listing({
				files: listed([
					{ uuid: uuidAt(1), name: "B.jpg" },
					{ uuid: uuidAt(2), name: "c.jpg" }
				])
			})
			answerForBothSpellings("B.jpg")

			const offline = await createOffline()

			await expect(offline.reconcileTree({ directory: dirItem, parent })).resolves.toEqual([])

			expect(transfers.download).not.toHaveBeenCalled()
			expect([...fs.keys()].filter(uri => uri.startsWith(treeUri) && uri.endsWith(".jpg")).sort()).toEqual([
				`${treeUri}/B.jpg`,
				`${treeUri}/c.jpg`
			])
		})
	})

	describe("files whose content does not match their hash", () => {
		const damagedUuid = uuidAt(8)
		const damagedItem = makeFileItem(damagedUuid, "damaged.bin", 2n)
		const damagedListing = { uuid: damagedUuid, name: "damaged.bin" }

		// The directory download delivers `delivered` and reports the damaged file.
		function directoryDownload(delivered: string[], path = "damaged.bin"): void {
			vi.mocked(transfers.download).mockImplementation((async ({ destination }: DownloadArgs) => {
				for (const name of delivered) {
					fs.set(`${destination.uri}/${name}`, new Uint8Array(2))
				}

				return {
					errors: [
						{
							path: `${destination.uri.replace("file://", "")}/${path}`,
							error: { kind: () => ErrorKindMock.ContentHashMismatch, message: () => "hash mismatch" },
							item: {}
						}
					],
					scanErrors: []
				}
			}) as any)
		}

		async function storeDamagedTree(): Promise<{ offline: OfflineInstance; dirItem: DriveItem; errors: any[] }> {
			const dirItem = makeDirItem(treeUuid, "Tree")
			const offline = await createOffline()

			listing({ files: listed([{ uuid: uuidAt(1), name: "ok.txt" }, damagedListing]) })
			directoryDownload(["ok.txt"])

			return { offline, dirItem, errors: await offline.storeDirectory({ directory: dirItem, parent }) }
		}

		it("a first store keeps the other files and warns once, naming the file", async () => {
			const { offline, dirItem, errors } = await storeDamagedTree()

			expect(errors).toHaveLength(1)
			expect(errors[0]).toMatchObject({
				itemUuid: damagedUuid,
				name: "damaged.bin",
				kind: "download",
				degraded: true,
				message: `label of ${ErrorKindMock.ContentHashMismatch}`
			})
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[damagedUuid]?.damaged).toBe(true)

			vi.mocked(transfers.download).mockClear()

			await expect(offline.reconcileTree({ directory: dirItem, parent })).resolves.toEqual([])
			await expect(offline.reconcileTree({ directory: dirItem, parent, thorough: true })).resolves.toEqual([])
			expect(transfers.download).not.toHaveBeenCalled()
		})

		it("readers treat the damaged file as not stored", async () => {
			const { offline, dirItem } = await storeDamagedTree()

			expect(offline.isItemStoredSync(damagedItem)).toBe(false)
			await expect(offline.itemSize(damagedItem)).resolves.toEqual({ size: 0, files: 0, dirs: 0 })
			await expect(offline.itemSize(dirItem)).resolves.toEqual({ size: 2, files: 1, dirs: 0 })
			await expect(offline.getLocalFile(damagedItem)).resolves.toBeNull()
			expect(
				(await offline.listDirectories({ kind: "uuid", uuid: treeUuid })).files.map(
					({ item }: { item: DriveItem }) => item.data.uuid
				)
			).toEqual([uuidAt(1)])

			// Not "already stored inside a tree" either: the user gets the real error.
			vi.mocked(transfers.download).mockRejectedValue(new Error("content hash mismatch"))
			await expect(offline.storeFile({ file: damagedItem, parent })).rejects.toThrow("content hash mismatch")
		})

		it("a damaged file added to a stored tree does not block later changes, warns once and is not retried", async () => {
			const { dirItem, files } = seedTree(["a.txt"])
			const offline = await createOffline()

			vi.mocked(transfers.download).mockImplementation((async (args: DownloadArgs) => {
				if (args.item.data.uuid === damagedUuid) {
					throw sdkError(ErrorKindMock.ContentHashMismatch)
				}

				return deliver(args)
			}) as any)

			listing({ files: listed([...files, damagedListing]) })

			const first = await offline.reconcileTree({ directory: dirItem, parent })

			expect(first).toHaveLength(1)
			expect(first[0]).toMatchObject({ itemUuid: damagedUuid, degraded: true })

			vi.mocked(transfers.download).mockClear()
			listing({ files: listed([...files, damagedListing, { uuid: uuidAt(9), name: "new.txt" }]) })

			await expect(offline.reconcileTree({ directory: dirItem, parent })).resolves.toEqual([])
			expect(vi.mocked(transfers.download).mock.calls.map(([{ item }]) => item.data.uuid)).toEqual([uuidAt(9)])
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[damagedUuid]?.damaged).toBe(true)
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[uuidAt(9)]).toBeDefined()
		})

		it("a repeated failure during a later directory download does not warn again", async () => {
			const { offline, dirItem } = await storeDamagedTree()

			fs.delete(`${treeUri}/ok.txt`)

			await expect(offline.reconcileTree({ directory: dirItem, parent, thorough: true })).resolves.toEqual([])
			expect(fs.has(`${treeUri}/ok.txt`)).toBe(true)
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[damagedUuid]?.damaged).toBe(true)
		})

		it("keeps a standalone copy of a damaged file", async () => {
			const offline = await createOffline()

			await offline.storeFile({ file: damagedItem, parent })
			listing({ files: listed([{ uuid: uuidAt(1), name: "ok.txt" }, damagedListing]) })
			directoryDownload(["ok.txt"])
			await offline.storeDirectory({ directory: makeDirItem(treeUuid, "Tree"), parent })

			expect(fs.has(`${FILES_DIR_URI}/${damagedUuid}/damaged.bin`)).toBe(true)
			expect(offline.isItemStoredSync(damagedItem)).toBe(true)
			expect(offline.isItemTopLevelStoredSync(damagedItem)).toBe(true)
			expect((await offline.getLocalFile(damagedItem))?.uri).toBe(`${FILES_DIR_URI}/${damagedUuid}/damaged.bin`)
		})

		it("clears the marker when the file is on disk after all", async () => {
			const { offline, dirItem } = await storeDamagedTree()

			fs.set(`${treeUri}/damaged.bin`, new Uint8Array(2))
			await expect(offline.reconcileTree({ directory: dirItem, parent, thorough: true })).resolves.toEqual([])

			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[damagedUuid]?.damaged).toBeUndefined()
			expect(offline.isItemStoredSync(damagedItem)).toBe(true)
		})

		it("a copy from before the check stays stored", async () => {
			const { dirItem, files } = seedTree(["damaged.bin", "a.txt"])
			const offline = await createOffline()

			listing({ files: listed([...files, { uuid: uuidAt(9), name: "new.txt" }]) })
			directoryDownload(["new.txt"])

			const errors = await offline.reconcileTree({ directory: dirItem, parent, thorough: true })

			expect(errors).toHaveLength(1)
			expect(errors[0]?.degraded).toBe(true)
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[uuidAt(1)]?.damaged).toBeUndefined()
			expect(fs.has(`${treeUri}/damaged.bin`)).toBe(true)
		})

		it("a damaged new version does not take over the old version's bytes when the listing is degraded", async () => {
			const { dirItem } = seedTree(["damaged.bin", "a.txt"])
			const offline = await createOffline()

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					listDirRecursiveWithPaths: vi.fn(
						async (_dir: unknown, _progress: unknown, callback: { onErrors: (errors: unknown[]) => void }) => {
							callback.onErrors([sdkError(ErrorKindMock.Reqwest)])

							return { files: listed([damagedListing, { uuid: uuidAt(2), name: "a.txt" }]), dirs: [] }
						}
					)
				}
			} as any)
			directoryDownload([])

			const errors = await offline.reconcileTree({ directory: dirItem, parent })

			expect(errors.every(({ degraded }: { degraded?: boolean }) => degraded === true)).toBe(true)
			expect(errors.map(({ itemUuid }: { itemUuid: string }) => itemUuid)).toContain(damagedUuid)

			const entries = readDirectoryMetaFromDisk(treeUuid)?.entries

			expect(entries?.[damagedUuid]?.damaged).toBe(true)
			expect(entries?.[uuidAt(1)]).toBeUndefined()
			expect(fs.has(`${treeUri}/damaged.bin`)).toBe(false)
			expect(fs.has(`${treeUri}/a.txt`)).toBe(true)
			await expect(offline.getLocalFile(damagedItem)).resolves.toBeNull()
		})

		it("a tree without a readable meta does not claim leftover bytes for a damaged file", async () => {
			fs.set(treeUri, "dir")
			fs.set(`${treeUri}/damaged.bin`, new Uint8Array(5))
			listing({ files: listed([{ uuid: uuidAt(1), name: "ok.txt" }, damagedListing]) })
			directoryDownload(["ok.txt"])

			const offline = await createOffline()
			const errors = await offline.reconcileTree({ directory: makeDirItem(treeUuid, "Tree"), parent, onlyIfBroken: true })

			expect(errors).toHaveLength(1)
			expect(errors[0]).toMatchObject({ itemUuid: damagedUuid, degraded: true })
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[damagedUuid]).toMatchObject({ damaged: true })
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[damagedUuid]?.diskSize).toBeUndefined()
			expect(fs.has(`${treeUri}/damaged.bin`)).toBe(false)
		})

		it("a truncated copy of a damaged file is not blessed at its truncated size", async () => {
			const { dirItem, files } = seedTree(["damaged.bin", "a.txt"])

			fs.set(`${treeUri}/damaged.bin`, new Uint8Array(1))
			listing({ files: listed(files) })
			directoryDownload([])

			const errors = await (await createOffline()).reconcileTree({ directory: dirItem, parent, thorough: true })

			expect(errors).toHaveLength(1)
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[uuidAt(1)]).toMatchObject({ damaged: true })
			expect(fs.has(`${treeUri}/damaged.bin`)).toBe(false)
		})

		it("keeps the old version on disk when the pass cannot commit", async () => {
			const { dirItem } = seedTree(["damaged.bin", "a.txt"])

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					listDirRecursiveWithPaths: vi.fn(
						async (_dir: unknown, _progress: unknown, callback: { onErrors: (errors: unknown[]) => void }) => {
							callback.onErrors([sdkError(ErrorKindMock.Reqwest)])

							return { files: listed([damagedListing, { uuid: uuidAt(9), name: "missing.txt" }]), dirs: [] }
						}
					)
				}
			} as any)
			directoryDownload([])

			const errors = await (await createOffline()).reconcileTree({ directory: dirItem, parent })

			expect(errors.some(({ degraded }: { degraded?: boolean }) => degraded !== true)).toBe(true)
			expect(fs.has(`${treeUri}/damaged.bin`)).toBe(true)
			expect(readDirectoryMetaFromDisk(treeUuid)?.entries[uuidAt(1)]).toBeDefined()
		})

		it("a degraded listing that omits the damaged file keeps its marker", async () => {
			const { offline, dirItem } = await storeDamagedTree()

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					listDirRecursiveWithPaths: vi.fn(
						async (_dir: unknown, _progress: unknown, callback: { onErrors: (errors: unknown[]) => void }) => {
							callback.onErrors([sdkError(ErrorKindMock.Reqwest)])

							return { files: listed([{ uuid: uuidAt(1), name: "renamed.txt" }]), dirs: [] }
						}
					)
				}
			} as any)

			await offline.reconcileTree({ directory: dirItem, parent })

			const entries = readDirectoryMetaFromDisk(treeUuid)?.entries

			expect(entries?.[uuidAt(1)]?.path).toBe("/renamed.txt")
			expect(entries?.[damagedUuid]?.damaged).toBe(true)
		})

		it("stays fatal when the failed path matches no listed file", async () => {
			const offline = await createOffline()

			listing({ files: listed([damagedListing]) })
			directoryDownload([], "elsewhere.bin")

			await expect(offline.storeDirectory({ directory: makeDirItem(treeUuid, "Tree"), parent })).rejects.toThrow("hash mismatch")
			expect(fs.has(treeUri)).toBe(false)
		})
	})
})

describe("shouldSkipOfflineSyncForConnection", () => {
	it("skips when Wi-Fi-only is on and the connection is cellular", () => {
		expect(shouldSkipOfflineSyncForConnection({ wifiOnly: true, connectionType: "cellular" })).toBe(true)
	})

	it("does NOT skip when Wi-Fi-only is on and the connection is Wi-Fi", () => {
		expect(shouldSkipOfflineSyncForConnection({ wifiOnly: true, connectionType: "wifi" })).toBe(false)
	})

	it("does NOT skip when Wi-Fi-only is off, even on cellular (default behavior)", () => {
		expect(shouldSkipOfflineSyncForConnection({ wifiOnly: false, connectionType: "cellular" })).toBe(false)
	})

	it("only blocks cellular — ethernet/vpn/unknown/null still sync when Wi-Fi-only is on", () => {
		expect(shouldSkipOfflineSyncForConnection({ wifiOnly: true, connectionType: "ethernet" })).toBe(false)
		expect(shouldSkipOfflineSyncForConnection({ wifiOnly: true, connectionType: "vpn" })).toBe(false)
		expect(shouldSkipOfflineSyncForConnection({ wifiOnly: true, connectionType: "unknown" })).toBe(false)
		expect(shouldSkipOfflineSyncForConnection({ wifiOnly: true, connectionType: null })).toBe(false)
		expect(shouldSkipOfflineSyncForConnection({ wifiOnly: true, connectionType: undefined })).toBe(false)
	})
})
