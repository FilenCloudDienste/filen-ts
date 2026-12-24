import { vi, describe, it, expect, beforeEach } from "vitest"

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))

vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))

vi.mock("@filen/shared", async () => {
	const sharedMock = await import("@/tests/mocks/filenShared")

	// The real Semaphore and KeyedSemaphores replace the shared no-ops so the gc fan-out bound
	// and the per-key correctness mutexes actually serialize, as they do in production.
	const actual = await vi.importActual<typeof import("@filen/shared")>("@filen/shared")

	return {
		...sharedMock,
		Semaphore: actual.Semaphore,
		KeyedSemaphores: actual.KeyedSemaphores
	}
})

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: vi.fn().mockResolvedValue({
			authedSdkClient: {
				downloadFileToPath: vi.fn().mockResolvedValue(undefined)
			}
		})
	}
}))

vi.mock("@/lib/paths", async () => await import("@/tests/mocks/paths"))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

vi.mock("@/lib/signals", () => ({
	toSignalOpts: (signal?: AbortSignal) => (signal ? { signal } : undefined),
	wrapAbortSignalForSdk: vi.fn(s => s),
	disposeSdkAbortSignal: vi.fn()
}))

vi.mock("@/features/offline/offline", () => ({
	VERSION: 1,
	default: {
		getLocalFile: vi.fn().mockResolvedValue(null)
	}
}))

import { serialize, deserialize } from "@/lib/serializer"
import { fs, File, Directory } from "@/tests/mocks/expoFileSystem"
import { type DriveItem, type DriveItemFileExtracted, type CacheItem } from "@/types"
import auth from "@/lib/auth"
import logger from "@/lib/logger"
import { wrapAbortSignalForSdk } from "@/lib/signals"
import { type Metadata } from "@/lib/fileCache"
import offline from "@/features/offline/offline"
import { driveFileItem, wrapDrive, makeExternalItem, externalId, extname } from "@/tests/fixtures/driveItems"

const BASE_DIR = "file:///shared/group.io.filen.app/fileCache/v1"

function makeFileItem(uuid: string, name: string, size: bigint = 100n, favorited: boolean = false): DriveItem {
	return driveFileItem("file", uuid, name, undefined, { size, favorited })
}

function makeDirItem(uuid: string, name: string): DriveItem {
	return {
		type: "directory",
		data: {
			uuid,
			decryptedMeta: { name, size: 0n, modified: 1000, created: 900 },
			undecryptable: false
		}
	} as unknown as DriveItem
}

function writeFile(uuid: string, name: string, data: Uint8Array = new Uint8Array([1, 2, 3])): void {
	const dir = `${BASE_DIR}/${uuid}`

	fs.set(dir, "dir")
	fs.set(`${dir}/${uuid}${extname(name)}`, data)
}

function writeMetadata(uuid: string, item: CacheItem): void {
	const dir = `${BASE_DIR}/${uuid}`

	fs.set(dir, "dir")
	fs.set(`${dir}/${uuid}.filenmeta`, new Uint8Array(new TextEncoder().encode(serialize({ ...item, cachedAt: Date.now() }))))
}

async function createFileCache(): Promise<InstanceType<typeof import("@/lib/fileCache").FileCache>> {
	const mod = await import("@/lib/fileCache")

	return new (mod.FileCache as new () => InstanceType<typeof mod.FileCache>)()
}

beforeEach(() => {
	fs.clear()
	vi.clearAllMocks()
})

describe("FileCache", () => {
	describe("constructor", () => {
		it("creates the parent directory on construction", async () => {
			const cache = await createFileCache()

			expect(cache).toBeDefined()
			expect(fs.has(BASE_DIR)).toBe(true)
			expect(fs.get(BASE_DIR)).toBe("dir")
		})

		it("does not throw if directory already exists", async () => {
			fs.set(BASE_DIR, "dir")

			const cache = await createFileCache()

			expect(cache).toBeDefined()
			expect(fs.get(BASE_DIR)).toBe("dir")
		})
	})

	describe("getFiles", () => {
		it("returns file, metadata, and parentDirectory for a valid item", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("abc-123", "test.txt"))

			const result = cache.getFiles(item)

			expect(result.file.uri).toBe(`${BASE_DIR}/abc-123/abc-123.txt`)
			expect(result.metadata.uri).toBe(`${BASE_DIR}/abc-123/abc-123.filenmeta`)
			expect(result.parentDirectory.uri).toBe(`${BASE_DIR}/abc-123`)
		})

		// Players that resolve a local file's format by extension must see the type the preview classified.
		it("suffixes a file typed by its name or mime with that type's extension", async () => {
			const cache = await createFileCache()

			expect(cache.getFiles(wrapDrive(driveFileItem("file", "lic", "LICENSE"))).file.uri).toBe(`${BASE_DIR}/lic/lic.txt`)
			expect(cache.getFiles(wrapDrive(driveFileItem("file", "clip", "clip", "video/mp4"))).file.uri).toBe(`${BASE_DIR}/clip/clip.mp4`)
		})

		it("keeps the exact suffix a file's own extension gives it, so existing entries stay valid", async () => {
			const cache = await createFileCache()

			expect(cache.getFiles(wrapDrive(driveFileItem("file", "up", "MOVIE.MP4", "video/mp4"))).file.uri).toBe(`${BASE_DIR}/up/up.MP4`)
			expect(cache.getFiles(wrapDrive(driveFileItem("file", "odd", "data.xyz"))).file.uri).toBe(`${BASE_DIR}/odd/odd.xyz`)
			expect(cache.getFiles(wrapDrive(driveFileItem("file", "bare", "blob"))).file.uri).toBe(`${BASE_DIR}/bare/bare`)
		})

		it("moves the suffix of an extension that means two things only when its mime changes the type", async () => {
			const cache = await createFileCache()

			expect(cache.getFiles(wrapDrive(driveFileItem("file", "voice", "voice.mp4", "audio/mp4"))).file.uri).toBe(
				`${BASE_DIR}/voice/voice.m4a`
			)
			expect(cache.getFiles(wrapDrive(driveFileItem("file", "film", "film.mp4", "video/mp4"))).file.uri).toBe(
				`${BASE_DIR}/film/film.mp4`
			)
			expect(cache.getFiles(wrapDrive(driveFileItem("file", "song", "song.ogg", "audio/ogg"))).file.uri).toBe(
				`${BASE_DIR}/song/song.ogg`
			)
		})

		it("throws when item has no decryptedMeta", async () => {
			const cache = await createFileCache()
			const item: CacheItem = {
				type: "drive",
				data: { type: "file", data: { uuid: "no-meta", undecryptable: true } } as unknown as DriveItem
			}

			expect(() => cache.getFiles(item)).toThrow("Item does not have decrypted metadata")
		})

		it("creates UUID subdirectory if it doesn't exist", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("new-uuid", "doc.pdf"))

			expect(fs.has(`${BASE_DIR}/new-uuid`)).toBe(false)

			cache.getFiles(item)

			expect(fs.has(`${BASE_DIR}/new-uuid`)).toBe(true)
			expect(fs.get(`${BASE_DIR}/new-uuid`)).toBe("dir")
		})

		it("skips directory creation with ensureParentDirectory: false (read-only derivation)", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("peek-uuid", "doc.pdf"))

			cache.getFiles(item, { ensureParentDirectory: false })

			expect(fs.has(`${BASE_DIR}/peek-uuid`)).toBe(false)
		})

		it("returns file, metadata, and parentDirectory for an external item", async () => {
			const cache = await createFileCache()
			const url = "https://example.com/asset.png"
			const item = makeExternalItem(url, "asset.png")
			const id = externalId(url)

			const result = cache.getFiles(item)

			expect(result.file.uri).toBe(`${BASE_DIR}/${id}/${id}.png`)
			expect(result.metadata.uri).toBe(`${BASE_DIR}/${id}/${id}.filenmeta`)
			expect(result.parentDirectory.uri).toBe(`${BASE_DIR}/${id}`)
		})
	})

	describe("has", () => {
		it("an external entry answers only for its exact url and name (a different link or token never matches)", async () => {
			const cache = await createFileCache()
			const url = "https://example.com/s/song.mp3?token=a"
			const cached = makeExternalItem(url, "song.mp3")

			await cache.get({ item: cached })

			expect(await cache.has(cached)).toBe(true)
			expect(await cache.has(makeExternalItem("https://example.com/s/song.mp3?token=b", "song.mp3"))).toBe(false)
			expect(await cache.has(makeExternalItem(url, "other.mp3"))).toBe(false)
		})

		it("returns true when file and metadata exist and match", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("has-uuid", "photo.jpg"))

			writeFile("has-uuid", "photo.jpg")
			writeMetadata("has-uuid", item)

			const result = await cache.has(item)

			expect(result).toBe(true)
		})

		it("returns false for non-file items", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeDirItem("dir-uuid", "my-folder"))

			const result = await cache.has(item)

			expect(result).toBe(false)
		})

		it("a miss leaves NO per-uuid directory behind (pure probe, no FS churn)", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("probe-uuid", "photo.jpg"))

			const result = await cache.has(item)

			expect(result).toBe(false)
			// Pre-fix every has() on an uncached item materialized an empty directory that
			// only gc reclaimed later.
			expect(fs.has(`${BASE_DIR}/probe-uuid`)).toBe(false)
		})

		it("returns false when file doesn't exist", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("missing-uuid", "gone.txt"))

			writeMetadata("missing-uuid", item)

			const result = await cache.has(item)

			expect(result).toBe(false)
		})

		it("returns false when metadata doesn't exist", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("no-meta-uuid", "data.bin"))

			writeFile("no-meta-uuid", "data.bin")

			const result = await cache.has(item)

			expect(result).toBe(false)
		})

		it("returns false when metadata is empty", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("empty-meta", "file.txt"))

			writeFile("empty-meta", "file.txt")

			const dir = `${BASE_DIR}/empty-meta`

			fs.set(dir, "dir")
			fs.set(`${dir}/empty-meta.filenmeta`, new Uint8Array(new TextEncoder().encode(serialize({}))))

			const result = await cache.has(item)

			expect(result).toBe(false)
		})

		it("returns false when metadata sidecar is zero bytes (skips deserialization entirely)", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("zerobyte-meta", "photo.jpg"))

			// Write the actual file
			writeFile("zerobyte-meta", "photo.jpg")

			// Write a zero-byte sidecar (simulates an interrupted atomic write)
			const dir = `${BASE_DIR}/zerobyte-meta`

			fs.set(dir, "dir")
			fs.set(`${dir}/zerobyte-meta.filenmeta`, new Uint8Array([]))

			// Spy on deserialize to confirm it is NOT called for a zero-byte sidecar
			const deserializeSpy = vi.spyOn(await import("@/lib/serializer"), "deserialize")

			const result = await cache.has(item)

			expect(result).toBe(false)
			// The metadata.size === 0 guard must short-circuit before any deserialization
			expect(deserializeSpy).not.toHaveBeenCalled()

			deserializeSpy.mockRestore()
		})

		it("two independent false branches: zero-byte sidecar hits size===0 guard; serialize({}) hits Object.keys guard", async () => {
			const cache = await createFileCache()

			// Branch 1: zero-byte sidecar — metadata.size === 0 (line 137 in fileCache.ts)
			const zeroItem = wrapDrive(makeFileItem("zero-branch", "img.png"))

			writeFile("zero-branch", "img.png")

			const zeroDir = `${BASE_DIR}/zero-branch`

			fs.set(zeroDir, "dir")
			fs.set(`${zeroDir}/zero-branch.filenmeta`, new Uint8Array([]))

			const zeroResult = await cache.has(zeroItem)

			expect(zeroResult).toBe(false)

			// Branch 2: non-zero sidecar containing serialize({}) — hits Object.keys().length===0 check (line 143)
			const emptyItem = wrapDrive(makeFileItem("empty-branch", "img.png"))
			const emptyBytes = new Uint8Array(new TextEncoder().encode(serialize({})))

			writeFile("empty-branch", "img.png")

			const emptyDir = `${BASE_DIR}/empty-branch`

			fs.set(emptyDir, "dir")
			fs.set(`${emptyDir}/empty-branch.filenmeta`, emptyBytes)

			// Confirm the bytes are genuinely non-zero so this test is meaningful
			expect(emptyBytes.length).toBeGreaterThan(0)

			const emptyResult = await cache.has(emptyItem)

			expect(emptyResult).toBe(false)
		})

		it("returns false when the cached size doesn't match (content-identity sanity check)", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("mismatch-uuid", "doc.txt", 200n))
			const staleItem = wrapDrive(makeFileItem("mismatch-uuid", "doc.txt", 100n))

			writeFile("mismatch-uuid", "doc.txt")
			writeMetadata("mismatch-uuid", staleItem)

			const result = await cache.has(item)

			expect(result).toBe(false)
		})

		it("returns false when the sidecar claims a different uuid", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("uuid-a", "doc.txt"))
			// A sidecar in uuid-a's directory whose embedded item carries uuid-b
			// (cross-write / corruption) must never validate uuid-a's bytes.
			const foreignItem = wrapDrive(makeFileItem("uuid-b", "doc.txt"))

			writeFile("uuid-a", "doc.txt")
			writeMetadata("uuid-a", foreignItem)

			const result = await cache.has(item)

			expect(result).toBe(false)
		})

		it("returns true for a renamed + refavorited same-uuid item (metadata-only changes must not invalidate cached bytes)", async () => {
			const cache = await createFileCache()
			// uuid rotates on every content change — same uuid means identical bytes,
			// so a rename/favorite (uuid unchanged) must still HIT.
			const cachedItem = wrapDrive(makeFileItem("rename-uuid", "old-name.txt", 100n, false))
			const renamedItem = wrapDrive(makeFileItem("rename-uuid", "new-name.txt", 100n, true))

			writeFile("rename-uuid", "old-name.txt")
			writeMetadata("rename-uuid", cachedItem)

			const result = await cache.has(renamedItem)

			expect(result).toBe(true)
		})

		it("hits for a live-shaped item whose serializer round-trip differs structurally (uuid identity, not deep equality)", async () => {
			const cache = await createFileCache()

			// Live SDK items carry UniffiEnum-style variant CLASS instances and
			// present-but-undefined keys — shapes a serializer round-trip can never
			// reproduce (plain objects, missing keys). Deep equality always failed for
			// these; uuid identity must hit.
			class FakeVariant {
				public readonly tag = "Normal"
				public readonly inner: unknown[]

				public constructor(inner: unknown) {
					this.inner = [inner]
				}
			}

			const liveItem = {
				type: "drive",
				data: {
					type: "file",
					data: {
						uuid: "live-uuid",
						decryptedMeta: {
							name: "live.txt",
							size: 100n,
							modified: 1000,
							created: 900,
							mime: "application/octet-stream"
						},
						undecryptable: false,
						size: 100n,
						parent: new FakeVariant("parent-uuid"),
						canMakeThumbnail: undefined
					}
				}
			} as unknown as CacheItem

			writeFile("live-uuid", "live.txt")

			// The on-disk sidecar is what a serializer round-trip produces: plain objects,
			// no class instances, no present-but-undefined keys.
			const dir = `${BASE_DIR}/live-uuid`

			fs.set(dir, "dir")
			fs.set(
				`${dir}/live-uuid.filenmeta`,
				new Uint8Array(
					new TextEncoder().encode(
						serialize({
							type: "drive",
							data: {
								type: "file",
								data: {
									uuid: "live-uuid",
									decryptedMeta: {
										name: "live.txt",
										size: 100n,
										modified: 1000,
										created: 900,
										mime: "application/octet-stream"
									},
									undecryptable: false,
									size: 100n,
									parent: {
										tag: "Normal",
										inner: ["parent-uuid"]
									}
								}
							},
							cachedAt: Date.now()
						})
					)
				)
			)

			const result = await cache.has(liveItem)

			expect(result).toBe(true)
		})

		it("returns false and self-heals (deletes the sidecar) when the sidecar is torn JSON", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("torn-uuid", "torn.txt"))
			const dir = `${BASE_DIR}/torn-uuid`
			const metaPath = `${dir}/torn-uuid.filenmeta`

			writeFile("torn-uuid", "torn.txt")
			fs.set(dir, "dir")
			// A crash mid-write (pre-atomic sidecars) leaves truncated JSON.
			fs.set(metaPath, new Uint8Array(new TextEncoder().encode('{"type":"drive","data"')))

			// Must NOT throw — torn sidecar is a miss, and the entry self-heals.
			await expect(cache.has(item)).resolves.toBe(false)
			expect(fs.has(metaPath)).toBe(false)
		})

		it("returns true via offline fast path when offline file exists", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("offline-uuid", "offline.txt"))

			// Simulate an offline file on disk and return it from getLocalFile
			const offlinePath = "file:///document/offline/v1/files/offline-uuid/offline.txt"

			fs.set(offlinePath, new Uint8Array([1, 2, 3]))

			const offlineFile = new File(offlinePath)

			vi.mocked(offline.getLocalFile).mockResolvedValue(offlineFile as never)

			// No fileCache entry written — the offline path must short-circuit to true
			const result = await cache.has(item)

			expect(result).toBe(true)
			// Offline short-circuit must have been taken — getLocalFile was called with the DriveItem (item.data)
			expect(vi.mocked(offline.getLocalFile)).toHaveBeenCalledWith(item.data)
		})

		it("returns true for sharedFile type when file and metadata exist and match", async () => {
			const cache = await createFileCache()
			const driveItem = driveFileItem("sharedFile", "shared-uuid", "shared.jpg")
			const item = wrapDrive(driveItem)

			writeFile("shared-uuid", "shared.jpg")
			writeMetadata("shared-uuid", item)

			const result = await cache.has(item)

			expect(result).toBe(true)
		})

		it("returns true for sharedRootFile type when file and metadata exist and match", async () => {
			const cache = await createFileCache()
			const driveItem = driveFileItem("sharedRootFile", "sharedroot-uuid", "root.png")
			const item = wrapDrive(driveItem)

			writeFile("sharedroot-uuid", "root.png")
			writeMetadata("sharedroot-uuid", item)

			const result = await cache.has(item)

			expect(result).toBe(true)
		})
	})

	describe("get", () => {
		it("returns cached file when metadata matches (cache hit)", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("cached-uuid", "cached.txt"))

			writeFile("cached-uuid", "cached.txt", new Uint8Array([99]))
			writeMetadata("cached-uuid", item)

			const file = await cache.get({ item })

			expect(file).toBeInstanceOf(File)
			expect(file.uri).toBe(`${BASE_DIR}/cached-uuid/cached-uuid.txt`)
		})

		it("returns the cached file for a renamed same-uuid item without re-downloading", async () => {
			const cache = await createFileCache()
			const cachedItem = wrapDrive(makeFileItem("renamed-hit-uuid", "before.txt"))
			const renamedItem = wrapDrive(makeFileItem("renamed-hit-uuid", "after.txt"))

			writeFile("renamed-hit-uuid", "before.txt", new Uint8Array([42]))
			writeMetadata("renamed-hit-uuid", cachedItem)

			const file = await cache.get({ item: renamedItem })

			expect(file.uri).toBe(`${BASE_DIR}/renamed-hit-uuid/renamed-hit-uuid.txt`)
			// Same uuid means identical bytes — no SDK download may happen.
			expect(auth.getSdkClients).not.toHaveBeenCalled()
		})

		it("downloads previews as interactive (ahead of bulk transfers, outside the files-at-once cap)", async () => {
			const { ManagedFuture } = await import("@filen/sdk-rs")
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("interactive-uuid", "interactive.bin"))

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					downloadFileToPath: vi.fn().mockImplementation(async (_anyFile: unknown, path: string) => {
						fs.set("file://" + path, new Uint8Array([1]))
					})
				}
			} as never)

			await cache.get({ item })

			expect(vi.mocked(ManagedFuture.new)).toHaveBeenCalledWith(expect.objectContaining({ interactive: true }))
		})

		it("writes the metadata sidecar atomically (temp file + single overwriting move)", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("atomic-uuid", "atomic.bin"))

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					downloadFileToPath: vi.fn().mockImplementation(async (_anyFile: unknown, path: string) => {
						fs.set("file://" + path, new Uint8Array([1]))
					})
				}
			} as never)

			const moveSpy = vi.spyOn(File.prototype, "moveSync")
			let moveCalls: unknown[][] = []

			try {
				await cache.get({ item })
			} finally {
				// mockRestore clears the recorded calls — snapshot them first.
				moveCalls = [...moveSpy.mock.calls]

				moveSpy.mockRestore()
			}

			// The sidecar landed via an overwriting move of a temp sibling, never a direct write.
			const metaUri = `${BASE_DIR}/atomic-uuid/atomic-uuid.filenmeta`
			const sidecarMove = moveCalls.find(call => (call[0] as File).uri === metaUri)

			expect(sidecarMove).toBeDefined()
			expect(sidecarMove?.[1]).toEqual({ overwrite: true })

			// Final sidecar is valid and no temp file leaked into filen-tmp.
			const meta = deserialize(new TextDecoder().decode(await new File(metaUri).bytes())) as Metadata

			expect(meta.type).toBe("drive")
			expect(meta.cachedAt).toBeTypeOf("number")

			for (const key of fs.keys()) {
				expect(key.includes("/filen-tmp/.tmp-")).toBe(false)
			}
		})

		it("downloads file via SDK when not cached (cache miss)", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("dl-uuid", "download.bin"))

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					downloadFileToPath: vi.fn().mockImplementation(async (_anyFile: unknown, path: string) => {
						const uri = "file://" + path

						fs.set(uri, new Uint8Array([10, 20, 30]))
					})
				}
			} as never)

			const file = await cache.get({ item })

			expect(file).toBeInstanceOf(File)
			expect(file.uri).toBe(`${BASE_DIR}/dl-uuid/dl-uuid.bin`)

			const metaFile = new File(`${BASE_DIR}/dl-uuid/dl-uuid.filenmeta`)

			expect(metaFile.exists).toBe(true)

			const meta = deserialize(new TextDecoder().decode(await metaFile.bytes())) as Metadata

			expect(meta.cachedAt).toBeGreaterThan(0)
		})

		it("throws for non-file items", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeDirItem("dir-uuid", "folder"))

			await expect(cache.get({ item })).rejects.toThrow("Item must be a file or shared file")
		})

		it("recovers from a corrupt fast-path metadata sidecar instead of throwing", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("corrupt-fast-uuid", "song.txt"))
			const dir = `${BASE_DIR}/corrupt-fast-uuid`

			// File + non-empty metadata sidecar both exist (passes the fast-path guard),
			// but the sidecar contains invalid JSON so deserialize() throws.
			fs.set(dir, "dir")
			fs.set(`${dir}/corrupt-fast-uuid.txt`, new Uint8Array([1, 2, 3]))
			fs.set(`${dir}/corrupt-fast-uuid.filenmeta`, new Uint8Array(new TextEncoder().encode("{this is not valid json}")))

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					downloadFileToPath: vi.fn().mockImplementation(async (_anyFile: unknown, path: string) => {
						const uri = "file://" + path

						fs.set(uri, new Uint8Array([4, 5, 6]))
					})
				}
			} as never)

			const file = await cache.get({ item })

			expect(file).toBeInstanceOf(File)
			expect(file.uri).toBe(`${BASE_DIR}/corrupt-fast-uuid/corrupt-fast-uuid.txt`)

			// The corrupt sidecar was replaced with valid metadata during recovery.
			const metaFile = new File(`${BASE_DIR}/corrupt-fast-uuid/corrupt-fast-uuid.filenmeta`)

			expect(metaFile.exists).toBe(true)

			const meta = deserialize(new TextDecoder().decode(await metaFile.bytes())) as Metadata

			expect(meta.type).toBe("drive")
			expect(meta.cachedAt).toBeTypeOf("number")
		})

		it("cleans up on download failure", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("fail-uuid", "fail.bin"))

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					downloadFileToPath: vi.fn().mockRejectedValue(new Error("Network error"))
				}
			} as never)

			await expect(cache.get({ item })).rejects.toThrow("Network error")
			expect(fs.has(`${BASE_DIR}/fail-uuid`)).toBe(false)
		})

		it("re-downloads when the cached size doesn't match", async () => {
			const cache = await createFileCache()
			const staleItem = wrapDrive(makeFileItem("redownload-uuid", "doc.txt", 50n))
			const newItem = wrapDrive(makeFileItem("redownload-uuid", "doc.txt", 100n))

			writeFile("redownload-uuid", "doc.txt", new Uint8Array([1]))
			writeMetadata("redownload-uuid", staleItem)

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					downloadFileToPath: vi.fn().mockImplementation(async (_anyFile: unknown, path: string) => {
						const uri = "file://" + path

						fs.set(uri, new Uint8Array([50, 60]))
					})
				}
			} as never)

			const file = await cache.get({ item: newItem })

			expect(file.uri).toBe(`${BASE_DIR}/redownload-uuid/redownload-uuid.txt`)
		})

		it("deletes existing file before re-downloading", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("replace-uuid", "replace.txt"))

			writeFile("replace-uuid", "replace.txt", new Uint8Array([1, 2, 3]))

			// Metadata doesn't match (different size to force re-download)
			const otherItem = wrapDrive(makeFileItem("replace-uuid", "replace.txt", 999n))

			writeMetadata("replace-uuid", otherItem)

			let fileExistedDuringDownload = true

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					downloadFileToPath: vi.fn().mockImplementation(async (_anyFile: unknown, path: string) => {
						const uri = "file://" + path
						const oldFileUri = `${BASE_DIR}/replace-uuid/replace-uuid.txt`

						fileExistedDuringDownload = fs.has(oldFileUri)
						fs.set(uri, new Uint8Array([7, 8, 9]))
					})
				}
			} as never)

			await cache.get({ item })

			expect(fileExistedDuringDownload).toBe(false)
		})

		it("writes metadata after successful download", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("meta-write-uuid", "result.dat"))

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					downloadFileToPath: vi.fn().mockImplementation(async (_anyFile: unknown, path: string) => {
						const uri = "file://" + path

						fs.set(uri, new Uint8Array([42]))
					})
				}
			} as never)

			await cache.get({ item })

			const metaFile = new File(`${BASE_DIR}/meta-write-uuid/meta-write-uuid.filenmeta`)

			expect(metaFile.exists).toBe(true)

			const meta = deserialize(new TextDecoder().decode(await metaFile.bytes())) as Metadata

			expect(meta.type).toBe("drive")
			expect(meta.cachedAt).toBeTypeOf("number")
		})

		it("downloads external item via FileSystem.File.downloadFileAsync", async () => {
			const cache = await createFileCache()
			const url = "https://example.com/picture.jpg"
			const item = makeExternalItem(url, "picture.jpg")
			const id = externalId(url)

			const file = await cache.get({ item })

			expect(file).toBeInstanceOf(File)
			expect(file.uri).toBe(`${BASE_DIR}/${id}/${id}.jpg`)
			expect(file.exists).toBe(true)

			const metaFile = new File(`${BASE_DIR}/${id}/${id}.filenmeta`)

			expect(metaFile.exists).toBe(true)

			const meta = deserialize(new TextDecoder().decode(await metaFile.bytes())) as Metadata

			expect(meta.type).toBe("external")
			expect(meta.cachedAt).toBeTypeOf("number")
		})

		it("returns offline file directly without downloading when offline file exists", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("offline-get-uuid", "offline.bin"))

			const offlinePath = "file:///document/offline/v1/files/offline-get-uuid/offline.bin"

			fs.set(offlinePath, new Uint8Array([55, 66, 77]))

			const offlineFile = new File(offlinePath)

			vi.mocked(offline.getLocalFile).mockResolvedValue(offlineFile as never)

			const file = await cache.get({ item })

			// Must return the offline file, not a fileCache path
			expect(file.uri).toBe(offlinePath)
			// SDK download must NOT have been called
			expect(auth.getSdkClients).not.toHaveBeenCalled()
		})

		it("hands the SDK the shared fill's signal, not the caller's", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("signal-uuid", "signal.bin"))
			const controller = new AbortController()

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					downloadFileToPath: vi.fn().mockImplementation(async (_anyFile: unknown, path: string) => {
						fs.set("file://" + path, new Uint8Array([1]))
					})
				}
			} as never)

			await cache.get({ item, signal: controller.signal })

			expect(vi.mocked(wrapAbortSignalForSdk)).toHaveBeenCalledTimes(1)
			expect(vi.mocked(wrapAbortSignalForSdk).mock.calls[0]?.[0]).toBeInstanceOf(AbortSignal)
			expect(vi.mocked(wrapAbortSignalForSdk).mock.calls[0]?.[0]).not.toBe(controller.signal)
		})

		describe("shared fills", () => {
			function hangingDownload() {
				let finish: () => void = () => {}
				const sdkSignals: AbortSignal[] = []
				const downloadFileToPath = vi.fn(
					(_anyFile: unknown, path: string, _p: unknown, _f: unknown, opts: { signal: AbortSignal }) =>
						new Promise<void>((resolve, reject) => {
							sdkSignals.push(opts.signal)

							opts.signal.addEventListener("abort", () => {
								const error = new Error("Aborted")

								error.name = "AbortError"
								reject(error)
							})

							finish = () => {
								fs.set("file://" + path, new Uint8Array([1]))
								resolve()
							}
						})
				)

				vi.mocked(auth.getSdkClients).mockResolvedValue({
					authedSdkClient: { downloadFileToPath }
				} as never)

				return { downloadFileToPath, sdkSignals, finish: () => finish() }
			}

			async function settle(): Promise<void> {
				for (let i = 0; i < 10; i++) {
					await new Promise(resolve => setTimeout(resolve, 0))
				}
			}

			it("keeps one download alive while another caller still waits", async () => {
				const cache = await createFileCache()
				const item = wrapDrive(makeFileItem("shared-uuid", "shared.mp3"))
				const download = hangingDownload()
				const a = new AbortController()
				const b = new AbortController()
				const first = cache.get({ item, signal: a.signal })
				const second = cache.get({ item, signal: b.signal })

				await settle()

				a.abort()

				await expect(first).rejects.toMatchObject({ name: "AbortError" })
				expect(download.sdkSignals[0]?.aborted).toBe(false)

				download.finish()

				const file = await second

				expect(file.exists).toBe(true)
				expect(download.downloadFileToPath).toHaveBeenCalledTimes(1)
			})

			it("aborts the download once every caller aborted and logs it at debug", async () => {
				const cache = await createFileCache()
				const item = wrapDrive(makeFileItem("abort-uuid", "abort.mp3"))
				const download = hangingDownload()
				const a = new AbortController()
				const b = new AbortController()
				const first = cache.get({ item, signal: a.signal })
				const second = cache.get({ item, signal: b.signal })

				await settle()

				a.abort()
				b.abort()

				await expect(first).rejects.toMatchObject({ name: "AbortError" })
				await expect(second).rejects.toMatchObject({ name: "AbortError" })

				await settle()

				expect(download.sdkSignals[0]?.aborted).toBe(true)
				expect(logger.debug).toHaveBeenCalledWith("fileCache", "file download aborted", { uuid: "abort-uuid" })
				expect(logger.error).not.toHaveBeenCalledWith("fileCache", "file download/cache failed", expect.anything())
			})

			it("a caller without a signal keeps the download alive", async () => {
				const cache = await createFileCache()
				const item = wrapDrive(makeFileItem("nosig-uuid", "nosig.mp3"))
				const download = hangingDownload()
				const a = new AbortController()
				const first = cache.get({ item, signal: a.signal })
				const second = cache.get({ item })

				await settle()

				a.abort()

				await expect(first).rejects.toMatchObject({ name: "AbortError" })

				download.finish()

				expect((await second).exists).toBe(true)
				expect(download.sdkSignals[0]?.aborted).toBe(false)
			})

			it("reports the byte source", async () => {
				const cache = await createFileCache()
				const item = wrapDrive(makeFileItem("src-uuid", "src.mp3"))
				const download = hangingDownload()
				const pending = cache.getWithSource({ item })

				await settle()

				download.finish()

				expect((await pending).source).toBe("download")
				expect((await cache.getWithSource({ item })).source).toBe("fileCache")
			})
		})

		it("downloads sharedFile type via SDK and caches metadata correctly", async () => {
			const cache = await createFileCache()
			const driveItem = driveFileItem("sharedFile", "sf-uuid", "shared.bin")
			const item = wrapDrive(driveItem)

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					downloadFileToPath: vi.fn().mockImplementation(async (_anyFile: unknown, path: string) => {
						fs.set("file://" + path, new Uint8Array([11, 22]))
					})
				}
			} as never)

			const file = await cache.get({ item })

			expect(file.uri).toBe(`${BASE_DIR}/sf-uuid/sf-uuid.bin`)

			const metaFile = new File(`${BASE_DIR}/sf-uuid/sf-uuid.filenmeta`)
			const meta = deserialize(new TextDecoder().decode(await metaFile.bytes())) as Metadata

			expect(meta.type).toBe("drive")
			expect((meta as Extract<Metadata, { type: "drive" }>).data.type).toBe("sharedFile")
		})

		it("downloads sharedRootFile type via SDK and caches metadata correctly", async () => {
			const cache = await createFileCache()
			const driveItem = driveFileItem("sharedRootFile", "srf-uuid", "rootshared.bin")
			const item = wrapDrive(driveItem)

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					downloadFileToPath: vi.fn().mockImplementation(async (_anyFile: unknown, path: string) => {
						fs.set("file://" + path, new Uint8Array([33, 44]))
					})
				}
			} as never)

			const file = await cache.get({ item })

			expect(file.uri).toBe(`${BASE_DIR}/srf-uuid/srf-uuid.bin`)

			const metaFile = new File(`${BASE_DIR}/srf-uuid/srf-uuid.filenmeta`)
			const meta = deserialize(new TextDecoder().decode(await metaFile.bytes())) as Metadata

			expect(meta.type).toBe("drive")
			expect((meta as Extract<Metadata, { type: "drive" }>).data.type).toBe("sharedRootFile")
		})
	})

	describe("adopt", () => {
		const TMP = "file:///tmp/saved.txt"

		function savedFile(bytes: Uint8Array): File {
			fs.set(TMP, bytes)

			return new File(TMP)
		}

		function uploadedItem(uuid: string, name: string, size: bigint): DriveItemFileExtracted {
			return makeFileItem(uuid, name, size) as DriveItemFileExtracted
		}

		function noDownload() {
			const downloadFileToPath = vi.fn().mockRejectedValue(new Error("must not download"))

			vi.mocked(auth.getSdkClients).mockResolvedValue({ authedSdkClient: { downloadFileToPath } } as never)

			return downloadFileToPath
		}

		it("serves the adopted bytes without a download", async () => {
			const cache = await createFileCache()
			const item = uploadedItem("adopt-uuid", "notes.txt", 3n)
			const downloadFileToPath = noDownload()

			await cache.adopt({ item, file: savedFile(new Uint8Array([1, 2, 3])) as never })

			expect(await cache.has(wrapDrive(item))).toBe(true)

			const { file, source } = await cache.getWithSource({ item: wrapDrive(item) })

			expect(source).toBe("fileCache")
			expect(file.uri).toBe(`${BASE_DIR}/adopt-uuid/adopt-uuid.txt`)
			expect(fs.get(file.uri)).toEqual(new Uint8Array([1, 2, 3]))
			expect(downloadFileToPath).not.toHaveBeenCalled()
		})

		// File.move() points the moved object at its destination: a caller deleting its own file must not hit the entry.
		it("leaves the caller's file object on the path it was moved from", async () => {
			const cache = await createFileCache()
			const file = savedFile(new Uint8Array([1, 2, 3]))

			await cache.adopt({ item: uploadedItem("ref-uuid", "notes.txt", 3n), file: file as never })

			expect(file.uri).toBe(TMP)
			expect(file.exists).toBe(false)
		})

		it("adopts an empty file", async () => {
			const cache = await createFileCache()
			const item = uploadedItem("empty-uuid", "notes.txt", 0n)

			noDownload()

			await cache.adopt({ item, file: savedFile(new Uint8Array([])) as never })

			expect((await cache.getWithSource({ item: wrapDrive(item) })).source).toBe("fileCache")
		})

		it("replaces what the entry held", async () => {
			const cache = await createFileCache()
			const item = uploadedItem("again-uuid", "notes.txt", 2n)

			writeFile("again-uuid", "notes.txt", new Uint8Array([9, 9, 9]))

			await cache.adopt({ item, file: savedFile(new Uint8Array([1, 2])) as never })

			expect(fs.get(`${BASE_DIR}/again-uuid/again-uuid.txt`)).toEqual(new Uint8Array([1, 2]))
		})

		it("refuses a file of another size and touches nothing", async () => {
			const cache = await createFileCache()
			const item = uploadedItem("size-uuid", "notes.txt", 4n)

			await expect(cache.adopt({ item, file: savedFile(new Uint8Array([1, 2, 3])) as never })).rejects.toThrow()

			expect(fs.has(`${BASE_DIR}/size-uuid`)).toBe(false)
			expect(fs.has(TMP)).toBe(true)
		})

		it("leaves no entry behind when the move fails", async () => {
			const cache = await createFileCache()
			const item = uploadedItem("fail-uuid", "notes.txt", 3n)
			const move = vi.spyOn(File.prototype, "move").mockRejectedValueOnce(new Error("no space"))

			try {
				await expect(cache.adopt({ item, file: savedFile(new Uint8Array([1, 2, 3])) as never })).rejects.toThrow("no space")
			} finally {
				move.mockRestore()
			}

			expect(fs.has(`${BASE_DIR}/fail-uuid`)).toBe(false)
		})

		it("waits for a clear and lands whole after it", async () => {
			const cache = await createFileCache()
			const item = uploadedItem("clear-uuid", "notes.txt", 3n)
			const clearing = cache.clear()
			const adopting = cache.adopt({ item, file: savedFile(new Uint8Array([1, 2, 3])) as never })

			await Promise.all([clearing, adopting])

			expect(await cache.has(wrapDrive(item))).toBe(true)
		})

		it("a gc keeps the adopted entry", async () => {
			const cache = await createFileCache()
			const item = uploadedItem("gc-uuid", "notes.txt", 3n)

			await cache.adopt({ item, file: savedFile(new Uint8Array([1, 2, 3])) as never })
			await cache.gc()

			expect(await cache.has(wrapDrive(item))).toBe(true)
		})
	})

	describe("remove", () => {
		it("removes file, metadata, and parent directory", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("rm-uuid", "remove-me.txt"))

			writeFile("rm-uuid", "remove-me.txt")
			writeMetadata("rm-uuid", item)

			await cache.remove(item)

			expect(fs.has(`${BASE_DIR}/rm-uuid/rm-uuid.txt`)).toBe(false)
			expect(fs.has(`${BASE_DIR}/rm-uuid/rm-uuid.filenmeta`)).toBe(false)
			expect(fs.has(`${BASE_DIR}/rm-uuid`)).toBe(false)
		})

		it("throws for non-file items", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeDirItem("dir-uuid", "folder"))

			await expect(cache.remove(item)).rejects.toThrow("Item must be a file or shared file")
		})

		it("does not throw when files don't exist", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("ghost-uuid", "phantom.txt"))

			await expect(cache.remove(item)).resolves.toBeUndefined()
		})

		it("removes sharedFile entries without throwing", async () => {
			const cache = await createFileCache()
			const driveItem = driveFileItem("sharedFile", "rmshared-uuid", "rmshared.txt")
			const item = wrapDrive(driveItem)

			writeFile("rmshared-uuid", "rmshared.txt")
			writeMetadata("rmshared-uuid", item)

			await cache.remove(item)

			expect(fs.has(`${BASE_DIR}/rmshared-uuid`)).toBe(false)
		})

		it("removes sharedRootFile entries without throwing", async () => {
			const cache = await createFileCache()
			const driveItem = driveFileItem("sharedRootFile", "rmsharedroot-uuid", "rmsharedroot.txt")
			const item = wrapDrive(driveItem)

			writeFile("rmsharedroot-uuid", "rmsharedroot.txt")
			writeMetadata("rmsharedroot-uuid", item)

			await cache.remove(item)

			expect(fs.has(`${BASE_DIR}/rmsharedroot-uuid`)).toBe(false)
		})
	})

	describe("gc", () => {
		it("deletes expired entries", async () => {
			const cache = await createFileCache()
			const uuid = "expired-uuid"
			const dir = `${BASE_DIR}/${uuid}`
			const expiredTime = Date.now() - 86400 * 1000 - 1

			fs.set(dir, "dir")
			fs.set(`${dir}/${uuid}`, new Uint8Array([1]))
			fs.set(`${dir}/${uuid}.filenmeta`, new Uint8Array(new TextEncoder().encode(serialize({ cachedAt: expiredTime }))))

			await cache.gc()

			expect(fs.has(dir)).toBe(false)
			expect(fs.has(`${dir}/${uuid}`)).toBe(false)
			expect(fs.has(`${dir}/${uuid}.filenmeta`)).toBe(false)
		})

		it("keeps fresh entries", async () => {
			const cache = await createFileCache()
			const uuid = "fresh-uuid"
			const item = wrapDrive(makeFileItem(uuid, "fresh.txt"))
			const dir = `${BASE_DIR}/${uuid}`

			fs.set(dir, "dir")
			fs.set(`${dir}/${uuid}`, new Uint8Array([1]))
			fs.set(`${dir}/${uuid}.filenmeta`, new Uint8Array(new TextEncoder().encode(serialize({ ...item, cachedAt: Date.now() }))))

			await cache.gc()

			expect(fs.has(dir)).toBe(true)
			expect(fs.has(`${dir}/${uuid}`)).toBe(true)
		})

		it("deletes entries with missing metadata", async () => {
			const cache = await createFileCache()
			const uuid = "orphan-uuid"
			const dir = `${BASE_DIR}/${uuid}`

			fs.set(dir, "dir")
			fs.set(`${dir}/${uuid}`, new Uint8Array([1]))

			await cache.gc()

			expect(fs.has(dir)).toBe(false)
			expect(fs.has(`${dir}/${uuid}`)).toBe(false)
		})

		it("tolerates a corrupted metadata sidecar and still sweeps the rest", async () => {
			const cache = await createFileCache()
			const goodUuid = "good-uuid"
			const goodItem = wrapDrive(makeFileItem(goodUuid, "good.txt"))
			const goodDir = `${BASE_DIR}/${goodUuid}`
			const expiredTime = Date.now() - 86400 * 1000 - 1

			fs.set(goodDir, "dir")
			fs.set(`${goodDir}/${goodUuid}.txt`, new Uint8Array([1]))
			fs.set(
				`${goodDir}/${goodUuid}.filenmeta`,
				new Uint8Array(new TextEncoder().encode(serialize({ ...goodItem, cachedAt: expiredTime })))
			)

			const corruptUuid = "corrupt-uuid"
			const corruptDir = `${BASE_DIR}/${corruptUuid}`

			fs.set(corruptDir, "dir")
			fs.set(`${corruptDir}/${corruptUuid}`, new Uint8Array([1]))
			fs.set(`${corruptDir}/${corruptUuid}.filenmeta`, new Uint8Array(new TextEncoder().encode("{this is not valid msgpackr}")))

			await expect(cache.gc()).resolves.toBeUndefined()

			expect(fs.has(goodDir)).toBe(false)
			expect(fs.has(corruptDir)).toBe(false)
		})

		it("wipes everything when called with age=0", async () => {
			const cache = await createFileCache()
			const uuid = "fresh-uuid"
			const item = wrapDrive(makeFileItem(uuid, "fresh.txt"))
			const dir = `${BASE_DIR}/${uuid}`

			fs.set(dir, "dir")
			fs.set(`${dir}/${uuid}.txt`, new Uint8Array([1]))
			fs.set(`${dir}/${uuid}.filenmeta`, new Uint8Array(new TextEncoder().encode(serialize({ ...item, cachedAt: Date.now() }))))

			await cache.gc(0)

			expect(fs.has(dir)).toBe(false)
		})

		it("returns immediately without reading entries when parent directory does not exist", async () => {
			const cache = await createFileCache()

			// Remove the parent directory that the constructor created
			fs.delete(BASE_DIR)

			// Should return without throwing even though there is nothing to list
			await expect(cache.gc()).resolves.toBeUndefined()
		})

		it("deletes an entry whose cachedAt is exactly at the expiry boundary (>=)", async () => {
			const cache = await createFileCache()
			const uuid = "boundary-uuid"
			const item = wrapDrive(makeFileItem(uuid, "boundary.txt"))
			const dir = `${BASE_DIR}/${uuid}`
			const age = 86400 * 1000
			const now = Date.now()
			// cachedAt + age === now  →  the >= check must treat this as expired
			const exactBoundaryTime = now - age

			fs.set(dir, "dir")
			fs.set(`${dir}/${uuid}.txt`, new Uint8Array([1]))
			fs.set(
				`${dir}/${uuid}.filenmeta`,
				new Uint8Array(new TextEncoder().encode(serialize({ ...item, cachedAt: exactBoundaryTime })))
			)

			await cache.gc(age)

			expect(fs.has(dir)).toBe(false)
		})

		it("skips deletion when the metadata becomes fresh between Phase 1 and the mutex re-check", async () => {
			const cache = await createFileCache()
			const uuid = "race-uuid"
			const item = wrapDrive(makeFileItem(uuid, "race.txt"))
			const dir = `${BASE_DIR}/${uuid}`
			const filePath = `${dir}/${uuid}.txt`
			const metaPath = `${dir}/${uuid}.filenmeta`
			const expiredTime = Date.now() - 86400 * 1000 - 1
			const staleBytes = new Uint8Array(new TextEncoder().encode(serialize({ ...item, cachedAt: expiredTime })))
			const freshBytes = new Uint8Array(new TextEncoder().encode(serialize({ ...item, cachedAt: Date.now() })))

			fs.set(dir, "dir")
			fs.set(filePath, new Uint8Array([1, 2, 3]))
			fs.set(metaPath, staleBytes)

			// Simulate a concurrent get() that finishes writing a fresh sidecar
			// between Phase 1's unprotected read and Phase 2's mutex-guarded re-read.
			// The first .text() on the target sidecar returns the stale bytes
			// (captured before the swap), then the fs entry is swapped to fresh
			// for any subsequent read.
			let metaReads = 0
			const spy = vi.spyOn(File.prototype, "text").mockImplementation(async function (this: File): Promise<string> {
				const bytes = fs.get(this.uri)

				if (!(bytes instanceof Uint8Array)) {
					throw new Error(`File not found: ${this.uri}`)
				}

				const result = new TextDecoder().decode(bytes)

				if (this.uri === metaPath) {
					metaReads++

					if (metaReads === 1) {
						fs.set(metaPath, freshBytes)
					}
				}

				return result
			})

			try {
				await cache.gc()
			} finally {
				spy.mockRestore()
			}

			// The mutex re-check must have fired (at least two reads) and the
			// directory must survive — the entry was fresh by the time the
			// deletion phase committed.
			expect(metaReads).toBeGreaterThanOrEqual(2)
			expect(fs.has(dir)).toBe(true)
			expect(fs.has(metaPath)).toBe(true)
			expect(fs.has(filePath)).toBe(true)
		})

		it("bounds Phase-1 fan-out concurrency instead of inspecting every entry at once", async () => {
			const cache = await createFileCache()
			const entryCount = 30

			// Many fresh entries so gc() inspects all of them (none expire / evict → Phase 2 is empty).
			for (let i = 0; i < entryCount; i++) {
				const uuid = `bound-${i}`
				const item = wrapDrive(makeFileItem(uuid, `f${i}.txt`))
				const dir = `${BASE_DIR}/${uuid}`

				fs.set(dir, "dir")
				fs.set(`${dir}/${uuid}`, new Uint8Array([1]))
				fs.set(`${dir}/${uuid}.filenmeta`, new Uint8Array(new TextEncoder().encode(serialize({ ...item, cachedAt: Date.now() }))))
			}

			let inFlight = 0
			let peak = 0
			const spy = vi.spyOn(File.prototype, "text").mockImplementation(async function (this: File): Promise<string> {
				inFlight++
				peak = Math.max(peak, inFlight)

				try {
					// Hold each sidecar read open a tick so overlapping inspections are observable.
					await new Promise<void>(resolve => setTimeout(resolve, 0))

					const bytes = fs.get(this.uri)

					if (!(bytes instanceof Uint8Array)) {
						throw new Error(`File not found: ${this.uri}`)
					}

					return new TextDecoder().decode(bytes)
				} finally {
					inFlight--
				}
			})

			try {
				await cache.gc()
			} finally {
				spy.mockRestore()
			}

			// The pre-fix Promise.all over every entry would peak at ~30 simultaneous sidecar reads; the
			// gc semaphore caps it at GC_CONCURRENCY (8). peak>1 confirms the work is still concurrent.
			expect(peak).toBeGreaterThan(1)
			expect(peak).toBeLessThanOrEqual(8)
		})

		it("deletes a sidecar with a non-numeric cachedAt instead of keeping it as an immortal survivor", async () => {
			const cache = await createFileCache()
			const uuid = "tc17-uuid"
			const dir = `${BASE_DIR}/${uuid}`

			fs.set(dir, "dir")
			fs.set(`${dir}/${uuid}`, new Uint8Array([1]))
			// Parseable object with keys, but cachedAt is NOT a number. Pre-fix `now >= ("x" + ttlMs)` is
			// NaN-comparison false → the entry survives forever. Post-fix it is a corrupt deletion candidate.
			fs.set(
				`${dir}/${uuid}.filenmeta`,
				new Uint8Array(new TextEncoder().encode(serialize({ type: "drive", cachedAt: "not-a-number" })))
			)

			await cache.gc()

			expect(fs.has(dir)).toBe(false)
		})

		it("has() self-heal re-checks under the mutex and keeps a sidecar that is valid under the lock", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("tc16-uuid", "f.txt"))
			const metaPath = `${BASE_DIR}/tc16-uuid/tc16-uuid.filenmeta`

			writeFile("tc16-uuid", "f.txt")
			writeMetadata("tc16-uuid", item)

			// First read (has's initial parse) returns torn JSON → triggers the self-heal path. The
			// under-lock re-check then reads the real (valid) sidecar — simulating a concurrent get() that
			// wrote it. has() must NOT delete it and must report the match.
			const originalText = File.prototype.text
			let metaReads = 0
			const spy = vi.spyOn(File.prototype, "text").mockImplementation(async function (this: File): Promise<string> {
				if (this.uri === metaPath) {
					metaReads++

					if (metaReads === 1) {
						return "{ torn json"
					}
				}

				return originalText.call(this)
			})

			let result: boolean
			try {
				result = await cache.has(item)
			} finally {
				spy.mockRestore()
			}

			expect(result).toBe(true)
			expect(fs.has(metaPath)).toBe(true)
		})

		it("skips a default pass after one that deleted nothing, until a write", async () => {
			const cache = await createFileCache()
			const item = wrapDrive(makeFileItem("fresh-uuid", "fresh.txt"))

			writeFile("fresh-uuid", "fresh.txt")
			writeMetadata("fresh-uuid", item)

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					downloadFileToPath: vi.fn().mockImplementation(async (_anyFile: unknown, path: string) => {
						fs.set("file://" + path, new Uint8Array([1]))
					})
				}
			} as never)

			const listSpy = vi.spyOn(Directory.prototype, "list")
			const listCalls = (): number => listSpy.mock.contexts.filter(dir => (dir as Directory).uri === BASE_DIR).length

			try {
				await cache.gc()
				await cache.gc()

				expect(listCalls()).toBe(1)

				// Explicit-age passes are never skipped.
				await cache.gc(86400 * 1000)

				expect(listCalls()).toBe(2)

				await cache.get({ item: wrapDrive(makeFileItem("new-uuid", "new.txt")) })
				await cache.gc()

				expect(listCalls()).toBe(3)
			} finally {
				listSpy.mockRestore()
			}
		})

		it("runs again once a survivor reaches its TTL", async () => {
			const cache = await createFileCache()
			const now = Date.now()
			const uuid = "aging-uuid"
			const item = wrapDrive(makeFileItem(uuid, "aging.txt"))
			const dir = `${BASE_DIR}/${uuid}`

			writeFile(uuid, "aging.txt")
			fs.set(
				`${dir}/${uuid}.filenmeta`,
				new Uint8Array(new TextEncoder().encode(serialize({ ...item, cachedAt: now - 23 * 60 * 60 * 1000 })))
			)

			await cache.gc()

			expect(fs.has(dir)).toBe(true)

			const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now + 60 * 60 * 1000)

			try {
				await cache.gc()
			} finally {
				nowSpy.mockRestore()
			}

			expect(fs.has(dir)).toBe(false)
		})

		describe("entries in use", () => {
			const HOUR_MS = 60 * 60 * 1000

			function writeAged(uuid: string, ageMs: number): { item: CacheItem; sidecarUri: string; cachedAt: number } {
				const item = wrapDrive(makeFileItem(uuid, "aged.txt"))
				const sidecarUri = `${BASE_DIR}/${uuid}/${uuid}.filenmeta`
				const cachedAt = Date.now() - ageMs

				writeFile(uuid, "aged.txt")
				fs.set(sidecarUri, new Uint8Array(new TextEncoder().encode(serialize({ ...item, cachedAt }))))

				return { item, sidecarUri, cachedAt }
			}

			function readSidecar(uri: string): Metadata {
				return deserialize(new TextDecoder().decode(fs.get(uri) as Uint8Array)) as Metadata
			}

			it("keeps an expired entry that was read, deletes one that was not", async () => {
				const cache = await createFileCache()
				const read = writeAged("read-uuid", 25 * HOUR_MS)

				writeAged("unread-uuid", 25 * HOUR_MS)

				await cache.get({ item: read.item })
				await cache.gc()

				expect(fs.has(`${BASE_DIR}/read-uuid/read-uuid.txt`)).toBe(true)
				expect(fs.has(`${BASE_DIR}/unread-uuid`)).toBe(false)
			})

			it("keeps an expired entry that was touched, with its metadata unchanged", async () => {
				const cache = await createFileCache()
				const { item, sidecarUri, cachedAt } = writeAged("touched-uuid", 25 * HOUR_MS)
				const before = readSidecar(sidecarUri)

				await cache.touch(item)
				await cache.gc()

				expect(fs.has(`${BASE_DIR}/touched-uuid/touched-uuid.txt`)).toBe(true)

				const after = readSidecar(sidecarUri)

				expect(after.cachedAt).toBeGreaterThan(cachedAt)
				expect({ ...after, cachedAt: 0 }).toEqual({ ...before, cachedAt: 0 })
			})

			it("writes nothing for an entry younger than half the TTL", async () => {
				const cache = await createFileCache()
				const { item, sidecarUri, cachedAt } = writeAged("young-uuid", 11 * HOUR_MS)

				await cache.get({ item })
				await cache.touch(item)

				expect(readSidecar(sidecarUri).cachedAt).toBe(cachedAt)
			})

			it("touch of an item without an entry leaves nothing behind", async () => {
				const cache = await createFileCache()

				await cache.touch(wrapDrive(makeFileItem("absent-uuid", "absent.txt")))
				await cache.touch(wrapDrive(makeDirItem("dir-uuid", "dir")))

				expect(fs.has(`${BASE_DIR}/absent-uuid`)).toBe(false)
				expect(fs.has(`${BASE_DIR}/dir-uuid`)).toBe(false)
			})

			it("a failed refresh still serves the hit and keeps the entry", async () => {
				const cache = await createFileCache()
				const { item, sidecarUri, cachedAt } = writeAged("full-disk-uuid", 25 * HOUR_MS)
				const writeSpy = vi.spyOn(File.prototype, "writeSync").mockImplementation(() => {
					throw new Error("ENOSPC")
				})

				try {
					expect((await cache.getWithSource({ item })).source).toBe("fileCache")
					await cache.touch(item)

					expect(writeSpy).toHaveBeenCalledTimes(2)
				} finally {
					writeSpy.mockRestore()
				}

				expect(readSidecar(sidecarUri).cachedAt).toBe(cachedAt)
			})
		})

		it("has()'s torn-sidecar self-heal counts as a write for the next pass", async () => {
			const cache = await createFileCache()
			const uuid = "torn-uuid"
			const item = wrapDrive(makeFileItem(uuid, "torn.txt"))
			const dir = `${BASE_DIR}/${uuid}`

			writeFile(uuid, "torn.txt")
			writeMetadata(uuid, item)

			await cache.gc()

			fs.set(`${dir}/${uuid}.filenmeta`, new Uint8Array(new TextEncoder().encode("{torn")))

			expect(await cache.has(item)).toBe(false)
			expect(fs.has(`${dir}/${uuid}.filenmeta`)).toBe(false)

			// The entry is now sidecar-less, which the next default pass must still collect.
			await cache.gc()

			expect(fs.has(dir)).toBe(false)
		})

		it("a concurrent clear() waits for an in-flight gc to finish (gc holds the ClearBarrier)", async () => {
			const cache = await createFileCache()
			const uuid = "tc14-uuid"
			const dir = `${BASE_DIR}/${uuid}`

			fs.set(dir, "dir")
			fs.set(`${dir}/${uuid}`, new Uint8Array([1]))
			fs.set(
				`${dir}/${uuid}.filenmeta`,
				new Uint8Array(new TextEncoder().encode(serialize({ ...wrapDrive(makeFileItem(uuid, "f.txt")), cachedAt: Date.now() })))
			)

			// Gate gc's Phase-1 sidecar read so gc is parked mid-pass while holding the barrier.
			let releaseRead!: () => void
			const readGate = new Promise<void>(resolve => {
				releaseRead = resolve
			})
			const originalText = File.prototype.text
			const spy = vi.spyOn(File.prototype, "text").mockImplementation(async function (this: File): Promise<string> {
				await readGate

				return originalText.call(this)
			})

			let clearDone = false
			const gcPromise = cache.gc()

			await new Promise<void>(resolve => setTimeout(resolve, 0))

			const clearPromise = cache.clear().then(() => {
				clearDone = true
			})

			await new Promise<void>(resolve => setTimeout(resolve, 0))

			// clear() must NOT have completed — gc is in-flight inside the barrier.
			expect(clearDone).toBe(false)

			releaseRead()

			await gcPromise
			await clearPromise
			spy.mockRestore()

			expect(clearDone).toBe(true)
		})
	})

	describe("clear", () => {
		it("removes every entry under the parent directory and recreates it empty", async () => {
			const cache = await createFileCache()
			const uuid = "to-clear"
			const dir = `${BASE_DIR}/${uuid}`

			fs.set(dir, "dir")
			fs.set(`${dir}/${uuid}.txt`, new Uint8Array([1, 2, 3]))
			fs.set(`${dir}/${uuid}.filenmeta`, new Uint8Array([4, 5, 6]))

			await cache.clear()

			expect(fs.has(BASE_DIR)).toBe(true)
			expect(fs.get(BASE_DIR)).toBe("dir")
			expect(fs.has(dir)).toBe(false)
			expect(fs.has(`${dir}/${uuid}.txt`)).toBe(false)
			expect(fs.has(`${dir}/${uuid}.filenmeta`)).toBe(false)
		})

		it("is idempotent — calling twice does not throw", async () => {
			const cache = await createFileCache()

			await cache.clear()
			await expect(cache.clear()).resolves.toBeUndefined()
			expect(fs.has(BASE_DIR)).toBe(true)
		})

		it("waits for an in-flight get() before wiping the directory", async () => {
			const cache = await createFileCache()
			const uuid = "racing-uuid"
			const item = wrapDrive(makeFileItem(uuid, "racing.txt"))

			let releaseDownload!: () => void
			const downloadGate = new Promise<void>(resolve => {
				releaseDownload = resolve
			})

			// downloadStarted resolves as soon as downloadFileToPath begins executing,
			// which guarantees that get() has already entered the ClearBarrier by that point.
			let resolveDownloadStarted!: () => void
			const downloadStarted = new Promise<void>(resolve => {
				resolveDownloadStarted = resolve
			})

			vi.mocked(auth.getSdkClients).mockResolvedValue({
				authedSdkClient: {
					downloadFileToPath: vi.fn().mockImplementation(async (_anyFile: unknown, path: string) => {
						// Signal that we are now inside the barrier, then wait for the test to proceed
						resolveDownloadStarted()
						await downloadGate
						fs.set("file://" + path, new Uint8Array([7, 8, 9]))
					})
				}
			} as never)

			const getPromise = cache.get({ item })

			// Wait until the download has actually started — at this point get() is
			// inside the ClearBarrier, so clear() must block.
			await downloadStarted

			let clearResolved = false
			const clearPromise = cache.clear().then(() => {
				clearResolved = true
			})

			// Give clear() a chance to run — it must not have finished because the
			// barrier is still held by the in-flight get().
			await Promise.resolve()
			await Promise.resolve()

			expect(clearResolved).toBe(false)

			releaseDownload()

			await getPromise
			await clearPromise

			expect(clearResolved).toBe(true)
			// After clear, the entry written by get is gone.
			expect(fs.has(`${BASE_DIR}/${uuid}`)).toBe(false)
		})
	})

	describe("size", () => {
		it("returns 0 when the parent directory is empty", async () => {
			const cache = await createFileCache()

			expect(cache.size()).toBe(0)
		})

		it("sums file sizes one level deep (uuid subdirs)", async () => {
			const cache = await createFileCache()

			fs.set(`${BASE_DIR}/a`, "dir")
			fs.set(`${BASE_DIR}/a/a.txt`, new Uint8Array([1, 2, 3, 4]))
			fs.set(`${BASE_DIR}/a/a.filenmeta`, new Uint8Array([1, 2]))
			fs.set(`${BASE_DIR}/b`, "dir")
			fs.set(`${BASE_DIR}/b/b.png`, new Uint8Array(new Array(10).fill(0)))

			expect(cache.size()).toBe(4 + 2 + 10)
		})

		it("includes every file under the parent directory recursively", async () => {
			const cache = await createFileCache()

			fs.set(`${BASE_DIR}/stray-file`, new Uint8Array([9]))
			fs.set(`${BASE_DIR}/a`, "dir")
			fs.set(`${BASE_DIR}/a/data`, new Uint8Array([1, 2]))
			fs.set(`${BASE_DIR}/a/nested`, "dir")
			fs.set(`${BASE_DIR}/a/nested/deep`, new Uint8Array([3, 4, 5, 6]))

			expect(cache.size()).toBe(1 + 2 + 4)
		})
	})
})
