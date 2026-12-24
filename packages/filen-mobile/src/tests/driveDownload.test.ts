import { vi, describe, it, expect, beforeEach, onTestFinished } from "vitest"

// ------------------------------------------------------------------
// Hoisted mocks (must be defined before any imports)
// ------------------------------------------------------------------

const {
	mockCopyToMediaStore,
	mockTransfersDownload,
	mockNewTmpDir,
	mockPublicExists,
	mockPublicUnlink,
	mockSaveToLibraryAsync,
	mockHasAllNeededMediaPermissions,
	mockAlertsError
} = vi.hoisted(() => ({
	mockSaveToLibraryAsync: vi.fn().mockResolvedValue(undefined),
	mockHasAllNeededMediaPermissions: vi.fn().mockResolvedValue(true),
	mockAlertsError: vi.fn(),
	mockCopyToMediaStore: vi.fn().mockResolvedValue(undefined),
	// #86 replace-then-copy: exists/unlink of the previous public copy at
	// LegacyDownloadDir. Default: nothing exists (fresh download).
	mockPublicExists: vi.fn().mockResolvedValue(false),
	mockPublicUnlink: vi.fn().mockResolvedValue(undefined),
	// transfers.download resolves an object ({ files, directories[, errors] }) or null (abort) —
	// never a bare boolean. The realistic shape matters: the code under test narrows the result
	// with `"errors" in result`, which throws on primitives.
	mockTransfersDownload: vi.fn().mockResolvedValue({ files: [], directories: [] }),
	mockNewTmpDir: vi.fn()
}))

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))

vi.mock("react-native-blob-util", () => ({
	default: {
		media: {
			copyToMediaStore: mockCopyToMediaStore
		},
		fs: {
			dirs: {
				LegacyDownloadDir: "/storage/emulated/0/Download"
			},
			exists: mockPublicExists,
			unlink: mockPublicUnlink
		}
	}
}))

vi.mock("@/features/transfers/transfers", () => ({
	default: {
		download: mockTransfersDownload
	}
}))

// listLocalDirectoryRecursive uses the real expo-file-system mock internally so we
// implement it faithfully.
vi.mock("@/lib/fsUtils", async importOriginal => {
	const { File, Directory } = await import("@/tests/mocks/expoFileSystem")

	function walkDir(dir: InstanceType<typeof Directory>): (InstanceType<typeof File> | InstanceType<typeof Directory>)[] {
		const entries: (InstanceType<typeof File> | InstanceType<typeof Directory>)[] = []
		const visited = new Set<string>()

		function traverse(d: InstanceType<typeof Directory>): void {
			if (visited.has(d.uri)) {
				return
			}

			visited.add(d.uri)

			try {
				for (const entry of d.list()) {
					entries.push(entry)

					if (entry instanceof Directory) {
						traverse(entry)
					}
				}
			} catch {
				// best-effort
			}
		}

		traverse(dir)

		return entries
	}

	return {
		...(await importOriginal<typeof import("@/lib/fsUtils")>()),
		listLocalDirectoryRecursive: walkDir
	}
})

vi.mock("@/lib/paths", async () => await import("@/tests/mocks/paths"))

vi.mock("@/lib/tmp", async () => {
	const FileSystem = await import("expo-file-system")

	return {
		newTmpDir: mockNewTmpDir,
		newTmpStagedFile: (name: string) => {
			const dir = mockNewTmpDir()

			dir.create({ intermediates: true, idempotent: true })

			return new FileSystem.File(FileSystem.Paths.join(dir.uri, name))
		}
	}
})

vi.mock("expo-media-library/legacy", () => ({
	saveToLibraryAsync: mockSaveToLibraryAsync
}))

vi.mock("@/hooks/useMediaPermissions", () => ({
	hasAllNeededMediaPermissions: mockHasAllNeededMediaPermissions
}))

vi.mock("@/lib/alerts", () => ({
	default: {
		error: mockAlertsError
	}
}))

vi.mock("@/lib/i18n", () => ({
	default: {
		t: (key: string, params?: Record<string, unknown>) => {
			if (!params) {
				return key
			}

			return `${key}:${JSON.stringify(params)}`
		}
	}
}))

vi.mock("@filen/sdk-rs", async () => ({
	...(await import("@/tests/mocks/sdkRs")),
	AnyLinkedDirWithContext: { new: (value: unknown) => value }
}))

vi.mock("@/lib/cache", () => ({
	default: {
		directoryUuidToAnyNormalDir: new Map(),
		directoryUuidToAnyLinkedDirWithMeta: new Map()
	}
}))

// mime-types maps extension to content type — keep the real module (it's node-safe).
// No need to mock it.

// ------------------------------------------------------------------
// Imports (after all vi.mock calls)
// ------------------------------------------------------------------

import * as FileSystem from "expo-file-system"
import { fs } from "@/tests/mocks/expoFileSystem"
import {
	downloadDriveItemToDevice,
	downloadFileItemToTmp,
	ensureSaveToPhotosPermission,
	saveDriveItemToPhotos
} from "@/features/drive/driveDownload"
import cache from "@/lib/cache"
import type { DriveItem } from "@/types"
import type { DrivePath } from "@/hooks/useDrivePath"

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

type DecryptedMeta = {
	name: string
	mime: string
	size: bigint
	version: number
	key: string
	modified: number
	created: number
}

function makeFileItem(overrides: { name?: string; mime?: string; uuid?: string; decryptedMeta?: DecryptedMeta | null }): DriveItem {
	const name = overrides.name ?? "testfile.txt"
	const uuid = overrides.uuid ?? "test-file-uuid"

	return {
		type: "file",
		data: {
			uuid,
			size: 0n,
			undecryptable: false,
			decryptedMeta:
				overrides.decryptedMeta !== undefined
					? overrides.decryptedMeta
					: {
							name,
							mime: overrides.mime ?? "text/plain",
							size: 0n,
							version: 1,
							key: "key",
							modified: 1000,
							created: 1000
						}
		}
	} as unknown as DriveItem
}

function makeDirItem(overrides: { name?: string; uuid?: string; decryptedMeta?: DecryptedMeta | null }): DriveItem {
	const name = overrides.name ?? "testdir"
	const uuid = overrides.uuid ?? "test-dir-uuid"

	return {
		type: "directory",
		data: {
			uuid,
			size: 0n,
			undecryptable: false,
			decryptedMeta:
				overrides.decryptedMeta !== undefined
					? overrides.decryptedMeta
					: {
							name,
							mime: "",
							size: 0n,
							version: 1,
							key: "key",
							modified: 1000,
							created: 1000
						}
		}
	} as unknown as DriveItem
}

// ------------------------------------------------------------------
// Test setup
// ------------------------------------------------------------------

// Expose Platform.OS setter — we'll switch between 'ios' and 'android' per test.
const reactNativeMock = await import("@/tests/mocks/reactNative")

function setOS(os: "ios" | "android"): void {
	;(reactNativeMock.Platform as { OS: string }).OS = os
}

// Create a tmp directory that newTmpDir() returns on each call.
const TMP_BASE = "file:///cache/filen-tmp"

beforeEach(() => {
	fs.clear()
	mockCopyToMediaStore.mockClear()
	mockTransfersDownload.mockReset()
	mockTransfersDownload.mockResolvedValue({ files: [], directories: [] })
	mockNewTmpDir.mockReset()
	mockNewTmpDir.mockImplementation(() => new FileSystem.Directory(`${TMP_BASE}/${crypto.randomUUID()}`))
	setOS("ios")
	// Reset the per-item MediaStore deduplication cache so tests are isolated.
	mockPublicExists.mockReset().mockResolvedValue(false)
	mockPublicUnlink.mockReset().mockResolvedValue(undefined)
})

describe("downloadDriveItemToDevice — a directory in a link view", () => {
	const linkPath: DrivePath = { type: "linked", uuid: "root", linked: { uuid: "link", key: "key", rootName: "root" } }
	const dir = { tag: "Dir" }
	const meta = { password: "none" }

	const contextFor = async (item: DriveItem, drivePath?: DrivePath) => {
		mockTransfersDownload.mockResolvedValue(null)

		await downloadDriveItemToDevice({ item, drivePath })

		return mockTransfersDownload.mock.lastCall?.[0].directoryContext
	}

	beforeEach(() => {
		cache.directoryUuidToAnyNormalDir.clear()
		cache.directoryUuidToAnyLinkedDirWithMeta.clear()
		cache.directoryUuidToAnyLinkedDirWithMeta.set("d-1", { dir, meta } as never)
	})

	it("downloads through the link", async () => {
		expect(await contextFor(makeDirItem({ uuid: "d-1" }), linkPath)).toEqual({ tag: "Linked", inner: [{ dir, link: meta }] })
	})

	it("downloads an own directory seen through its own link as an own one", async () => {
		cache.directoryUuidToAnyNormalDir.set("d-1", {} as never)

		expect(await contextFor(makeDirItem({ uuid: "d-1" }), linkPath)).toBeUndefined()
	})

	it("never uses the link outside a link view, or for a file", async () => {
		expect(await contextFor(makeDirItem({ uuid: "d-1" }), { type: "drive", uuid: null })).toBeUndefined()
		expect(await contextFor(makeDirItem({ uuid: "d-1" }))).toBeUndefined()
		expect(await contextFor(makeFileItem({ uuid: "d-1" }), linkPath)).toBeUndefined()
	})
})

// ------------------------------------------------------------------
// 1. destination path selection: iOS vs Android, file vs directory
// ------------------------------------------------------------------

describe("downloadDriveItemToDevice — destination path selection", () => {
	it("iOS + file: destination is FileSystem.File under newTmpDir()/name", async () => {
		setOS("ios")

		const item = makeFileItem({ name: "photo.jpg" })

		mockTransfersDownload.mockImplementation(({ destination }: { destination: unknown }) => {
			expect(destination).toBeInstanceOf(FileSystem.File)
			expect((destination as FileSystem.File).uri).toMatch(new RegExp(`^${TMP_BASE}/[^/]+/photo\\.jpg$`))

			return Promise.resolve(null) // null = cancelled, no further processing
		})

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(true)
		expect(mockTransfersDownload).toHaveBeenCalledOnce()
	})

	it("iOS + directory: destination is FileSystem.Directory under newTmpDir()/name", async () => {
		setOS("ios")

		const item = makeDirItem({ name: "mydir" })

		mockTransfersDownload.mockImplementation(({ destination }: { destination: unknown }) => {
			expect(destination).toBeInstanceOf(FileSystem.Directory)
			expect((destination as FileSystem.Directory).uri).toMatch(new RegExp(`^${TMP_BASE}/[^/]+/mydir$`))

			return Promise.resolve(null)
		})

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(true)
		expect(mockTransfersDownload).toHaveBeenCalledOnce()
	})

	it("Android + file: destination is FileSystem.File under newTmpDir()/name", async () => {
		setOS("android")

		const tmpDir = new FileSystem.Directory(`${TMP_BASE}/fixed-uuid`)

		mockNewTmpDir.mockReturnValue(tmpDir)

		const item = makeFileItem({ name: "doc.pdf" })

		mockTransfersDownload.mockImplementation(({ destination }: { destination: unknown }) => {
			expect(destination).toBeInstanceOf(FileSystem.File)
			expect((destination as FileSystem.File).uri).toBe(`${TMP_BASE}/fixed-uuid/doc.pdf`)

			return Promise.resolve(null)
		})

		await downloadDriveItemToDevice({ item })

		expect(mockTransfersDownload).toHaveBeenCalledOnce()
	})

	it("Android + directory: destination is FileSystem.Directory under newTmpDir()/name", async () => {
		setOS("android")

		const tmpDir = new FileSystem.Directory(`${TMP_BASE}/fixed-uuid`)

		mockNewTmpDir.mockReturnValue(tmpDir)

		const item = makeDirItem({ name: "photos" })

		mockTransfersDownload.mockImplementation(({ destination }: { destination: unknown }) => {
			expect(destination).toBeInstanceOf(FileSystem.Directory)
			expect((destination as FileSystem.Directory).uri).toBe(`${TMP_BASE}/fixed-uuid/photos`)

			return Promise.resolve(null)
		})

		await downloadDriveItemToDevice({ item })

		expect(mockTransfersDownload).toHaveBeenCalledOnce()
	})

	it("type='sharedFile' treated as isFile=true", async () => {
		setOS("ios")

		const item: DriveItem = {
			type: "sharedFile",
			data: {
				uuid: "sf-uuid",
				size: 0n,
				undecryptable: false,
				decryptedMeta: {
					name: "shared.jpg",
					mime: "image/jpeg",
					size: 0n,
					version: 1,
					key: "key",
					modified: 1000,
					created: 1000
				}
			}
		} as unknown as DriveItem

		mockTransfersDownload.mockImplementation(({ destination }: { destination: unknown }) => {
			expect(destination).toBeInstanceOf(FileSystem.File)

			return Promise.resolve(null)
		})

		await downloadDriveItemToDevice({ item })

		expect(mockTransfersDownload).toHaveBeenCalledOnce()
	})

	it("type='sharedRootFile' treated as isFile=true", async () => {
		setOS("ios")

		const item: DriveItem = {
			type: "sharedRootFile",
			data: {
				uuid: "srf-uuid",
				size: 0n,
				undecryptable: false,
				decryptedMeta: {
					name: "root.jpg",
					mime: "image/jpeg",
					size: 0n,
					version: 1,
					key: "key",
					modified: 1000,
					created: 1000
				}
			}
		} as unknown as DriveItem

		mockTransfersDownload.mockImplementation(({ destination }: { destination: unknown }) => {
			expect(destination).toBeInstanceOf(FileSystem.File)

			return Promise.resolve(null)
		})

		await downloadDriveItemToDevice({ item })
	})

	it("type='directory' treated as isFile=false", async () => {
		setOS("ios")

		const item = makeDirItem({ name: "somedir" })

		mockTransfersDownload.mockImplementation(({ destination }: { destination: unknown }) => {
			expect(destination).toBeInstanceOf(FileSystem.Directory)

			return Promise.resolve(null)
		})

		await downloadDriveItemToDevice({ item })
	})

	it("missing decryptedMeta throws immediately with 'Missing decrypted metadata'", async () => {
		setOS("ios")

		const item = makeFileItem({ decryptedMeta: null })
		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(false)
		expect((result as { success: false; error: Error }).error.message).toBe("Missing decrypted metadata")
		expect(mockTransfersDownload).not.toHaveBeenCalled()
	})
})

// ------------------------------------------------------------------
// 2. segment-decode pipeline (parentFolder computation)
// ------------------------------------------------------------------

describe("downloadDriveItemToDevice — segment-decode pipeline (Android directory)", () => {
	beforeEach(() => {
		setOS("android")
	})

	// Sets up the fake filesystem with a file inside a destination directory,
	// calls downloadDriveItemToDevice, and returns the parentFolder strings
	// passed to copyToMediaStore.
	//
	// Strategy: the tmpBase dir already exists (it's the parent). We do NOT
	// pre-create destUri so `destination.exists` is false → the code skips
	// the delete. transfers.download populates the destination with files
	// (simulating a real download completing).
	async function runAndCapture(
		dirName: string,
		subPath: string, // path segment(s) under destination dir, e.g. "subdir/file.txt"
		uuid = "test-dir-uuid"
	): Promise<string[]> {
		const tmpBase = `${TMP_BASE}/${uuid}`
		const destUri = `${tmpBase}/${dirName}`

		// tmpBase must exist so parentDirectory.exists is true — prevents the
		// intermediates create call from adding noise.
		fs.set(tmpBase, "dir")

		// Do NOT pre-set destUri so destination.exists === false (no delete).

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName, uuid })

		const capturedParentFolders: string[] = []

		// transfers.download simulates populating the destination directory with files
		mockTransfersDownload.mockImplementation(async () => {
			// Populate fs with destination dir + subpath
			fs.set(destUri, "dir")

			const parts = subPath.split("/")
			let current = destUri

			for (let i = 0; i < parts.length - 1; i++) {
				current = `${current}/${parts[i]}`
				fs.set(current, "dir")
			}

			fs.set(`${destUri}/${subPath}`, new Uint8Array([1]))

			return { files: [], directories: [] }
		})

		mockCopyToMediaStore.mockImplementation(({ parentFolder }: { parentFolder: string }) => {
			capturedParentFolders.push(parentFolder)

			return Promise.resolve(undefined)
		})

		await downloadDriveItemToDevice({ item })

		return capturedParentFolders
	}

	it("plain ASCII path: Filen/dirName/subdir — no decoding needed, output equals input", async () => {
		const folders = await runAndCapture("dirName", "subdir/file.txt")

		expect(folders).toHaveLength(1)
		expect(folders[0]).toBe("Filen/dirName/subdir")
	})

	it("each entry's MediaStore mime type is looked up from its name", async () => {
		await runAndCapture("dirName", "subdir/file.txt")
		await runAndCapture("otherDir", "subdir/blob.unknownext")

		expect(mockCopyToMediaStore.mock.calls.map(call => (call[0] as { mimeType: string }).mimeType)).toEqual([
			"text/plain",
			"application/octet-stream"
		])
	})

	it("path with space-encoded segment ('%20'): decoded back to 'Sub Folder'", async () => {
		// The entry path has a literal space in fs key, but Paths.join re-encodes it to %20.
		// We simulate what actually happens: the entry uri coming from the mock fs will have
		// the raw encoded form because that's how we set it up.
		const tmpBase = `${TMP_BASE}/space-test`
		const dirName = "topdir"
		const destUri = `${tmpBase}/${dirName}`

		// Encode the space the way Paths.join would: Sub%20Folder
		const encodedSubdir = "Sub%20Folder"
		const subDirUri = `${destUri}/${encodedSubdir}`

		fs.set(tmpBase, "dir")
		// Note: destUri is NOT pre-created; transfers.download populates it.

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName, uuid: "space-test" })
		const capturedParentFolders: string[] = []

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")
			fs.set(subDirUri, "dir")
			fs.set(`${subDirUri}/file.txt`, new Uint8Array([1]))

			return { files: [], directories: [] }
		})

		mockCopyToMediaStore.mockImplementation(({ parentFolder }: { parentFolder: string }) => {
			capturedParentFolders.push(parentFolder)

			return Promise.resolve(undefined)
		})

		await downloadDriveItemToDevice({ item })

		expect(capturedParentFolders).toHaveLength(1)
		// %20 in the parentFolder segment must be decoded to a space
		expect(capturedParentFolders[0]).toBe("Filen/topdir/Sub Folder")
	})

	it("path with percent-encoded percent ('%25'): decoded back to '%'", async () => {
		const tmpBase = `${TMP_BASE}/percent-test`
		const dirName = "topdir"
		const destUri = `${tmpBase}/${dirName}`

		// %25 is how Paths.join encodes a literal "%" in a segment name
		const encodedSubdir = "50%25off"
		const subDirUri = `${destUri}/${encodedSubdir}`

		fs.set(tmpBase, "dir")
		// Note: destUri is NOT pre-created; transfers.download populates it.

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName, uuid: "percent-test" })
		const capturedParentFolders: string[] = []

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")
			fs.set(subDirUri, "dir")
			fs.set(`${subDirUri}/file.txt`, new Uint8Array([1]))

			return { files: [], directories: [] }
		})

		mockCopyToMediaStore.mockImplementation(({ parentFolder }: { parentFolder: string }) => {
			capturedParentFolders.push(parentFolder)

			return Promise.resolve(undefined)
		})

		await downloadDriveItemToDevice({ item })

		expect(capturedParentFolders).toHaveLength(1)
		// %25 must decode to '%'
		expect(capturedParentFolders[0]).toBe("Filen/topdir/50%off")
	})

	it("path with bare '%' in a segment: decodeURIComponent throws → fallback returns raw segment unchanged", async () => {
		const tmpBase = `${TMP_BASE}/bare-percent-test`
		const dirName = "topdir"
		const destUri = `${tmpBase}/${dirName}`

		// A bare "%" is a malformed percent-escape — decodeURIComponent throws URIError
		// The segment is stored raw in the fs (as if the OS gave us this path)
		const rawSubdir = "50% off" // literal percent in the dir name
		const subDirUri = `${destUri}/${rawSubdir}`

		fs.set(tmpBase, "dir")
		// Note: destUri is NOT pre-created; transfers.download populates it.

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName, uuid: "bare-percent-test" })
		const capturedParentFolders: string[] = []

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")
			fs.set(subDirUri, "dir")
			fs.set(`${subDirUri}/file.txt`, new Uint8Array([1]))

			return { files: [], directories: [] }
		})

		mockCopyToMediaStore.mockImplementation(({ parentFolder }: { parentFolder: string }) => {
			capturedParentFolders.push(parentFolder)

			return Promise.resolve(undefined)
		})

		// Should NOT throw — the try/catch fallback keeps the raw segment
		await expect(downloadDriveItemToDevice({ item })).resolves.toBeDefined()
		expect(capturedParentFolders).toHaveLength(1)

		// The segment "50% off" fails decodeURIComponent → falls back to the raw string
		expect(capturedParentFolders[0]).toContain("50% off")
	})

	it("empty segment ('') is passed through unchanged (no decode attempted)", async () => {
		// An empty segment in the middle of a path arises from double-slashes after join.
		// The pipeline's `if (segment.length === 0) return segment` guard handles it.
		// We test via a path where the relative slice starts with '/' → first segment is ''.
		// A file directly in the destination produces a dirname of "" or "." from the slice.
		const folders = await runAndCapture("dirName", "subfile.txt")

		// The empty-segment guard keeps the output from ever producing "//"
		expect(folders).toHaveLength(1)
		expect(folders[0]).not.toContain("//")
	})

	it("deep nesting: Filen/rootDir/a/b/c — all intermediate segments decoded correctly", async () => {
		const tmpBase = `${TMP_BASE}/deep-test`
		const dirName = "rootDir"
		const destUri = `${tmpBase}/${dirName}`

		fs.set(tmpBase, "dir")
		// Note: destUri is NOT pre-created; transfers.download populates it.

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName, uuid: "deep-test" })
		const capturedParentFolders: string[] = []

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")
			fs.set(`${destUri}/a`, "dir")
			fs.set(`${destUri}/a/b`, "dir")
			fs.set(`${destUri}/a/b/c`, "dir")
			fs.set(`${destUri}/a/b/c/leaf.bin`, new Uint8Array([1]))

			return { files: [], directories: [] }
		})

		mockCopyToMediaStore.mockImplementation(({ parentFolder }: { parentFolder: string }) => {
			capturedParentFolders.push(parentFolder)

			return Promise.resolve(undefined)
		})

		await downloadDriveItemToDevice({ item })

		expect(capturedParentFolders).toHaveLength(1)
		expect(capturedParentFolders[0]).toBe("Filen/rootDir/a/b/c")
	})

	it("entry path at destination root: relative slice is empty, parentFolder is derived from dirname of root", async () => {
		// A file directly inside the destination directory (no subdir).
		// The parentFolder segments come from Paths.dirname of the "/" prefix after slicing,
		// which in the mock Paths.dirname of "/file.txt" returns "" (empty from the regex).
		// The final parentFolder is the join of Filen + dirName + dirname("").
		const folders = await runAndCapture("dirName", "file.txt")

		expect(folders).toHaveLength(1)
		// The parentFolder must contain "Filen" and "dirName"
		expect(folders[0]).toContain("Filen")
		expect(folders[0]).toContain("dirName")
	})

	it("parentFolder uses decryptedMeta.name as the directory segment in the path", async () => {
		// Verifies that `item.data.decryptedMeta?.name ?? item.data.uuid` is evaluated
		// in the parentFolder computation. When name is present, the name (not the uuid)
		// appears as the directory segment after "Filen/".
		const uuid = "uuid-that-should-not-appear"
		const dirName = "My Documents"

		const folders = await runAndCapture(dirName, "sub/file.txt", uuid)

		expect(folders).toHaveLength(1)
		// parentFolder is "Filen/My Documents/sub" — name is used, not uuid
		expect(folders[0]).toContain(dirName)
		expect(folders[0]).not.toContain(uuid)
	})
})

// ------------------------------------------------------------------
// 3. Android defer cleanup
// ------------------------------------------------------------------

describe("downloadDriveItemToDevice — Android defer cleanup", () => {
	it("on Android: defer deletes parentDirectory when it exists after download completes", async () => {
		setOS("android")

		const tmpBase = `${TMP_BASE}/defer-test`
		const dirName = "somefile.txt"
		const destUri = `${tmpBase}/${dirName}`

		// parentDirectory of the destination file is tmpBase
		fs.set(tmpBase, "dir")
		fs.set(destUri, new Uint8Array([1]))

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeFileItem({ name: dirName })

		// downloads succeed, returning a truthy result triggers MediaStore copy
		mockTransfersDownload.mockResolvedValue({ files: [], directories: [] })
		mockCopyToMediaStore.mockResolvedValue(undefined)

		await downloadDriveItemToDevice({ item })

		// After run() defers fire, tmpBase should be deleted
		expect(fs.has(tmpBase)).toBe(false)
	})

	it("on Android: defer fires even when transfers.download() throws", async () => {
		setOS("android")

		const tmpBase = `${TMP_BASE}/defer-throw-test`
		const dirName = "somefile.txt"
		const destUri = `${tmpBase}/${dirName}`

		fs.set(tmpBase, "dir")
		fs.set(destUri, new Uint8Array([1]))

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeFileItem({ name: dirName })

		mockTransfersDownload.mockRejectedValue(new Error("download failed"))

		const result = await downloadDriveItemToDevice({ item })

		// run() catches the error
		expect(result.success).toBe(false)
		// defer must have run: tmpBase deleted
		expect(fs.has(tmpBase)).toBe(false)
	})

	it("on iOS: defer does NOT delete parentDirectory", async () => {
		setOS("ios")

		const destBase = "file:///document/Downloads"
		const dirName = "somefile.txt"
		const destUri = `${destBase}/${dirName}`

		// pre-populate so parentDirectory.exists === true on iOS
		fs.set(destBase, "dir")
		fs.set(destUri, new Uint8Array([1]))

		const item = makeFileItem({ name: dirName })

		mockTransfersDownload.mockResolvedValue(null) // cancelled

		await downloadDriveItemToDevice({ item })

		// Only the staging directory is deleted.
		expect(fs.has(destBase)).toBe(true)
	})
})

// ------------------------------------------------------------------
// iOS: the previous copy is replaced only by a finished download
// ------------------------------------------------------------------

describe("downloadDriveItemToDevice — iOS replace", () => {
	const downloads = "file:///document/Downloads"

	function expectNoStaging(): void {
		expect([...fs.keys()].filter(key => key.startsWith(`${TMP_BASE}/`))).toEqual([])
	}

	function setPreviousDirectory(): void {
		fs.set(downloads, "dir")
		fs.set(`${downloads}/other.txt`, new Uint8Array([9]))
		fs.set(`${downloads}/mydir`, "dir")
		fs.set(`${downloads}/mydir/old.txt`, new Uint8Array([1]))
	}

	// Leaves a partial tree behind, as a failed or stopped download can.
	function stagePartialDirectory(destination: FileSystem.Directory): void {
		fs.set(destination.uri, "dir")
		fs.set(`${destination.uri}/new.txt`, new Uint8Array([2]))
	}

	it.each([
		["cancelled", () => null],
		[
			"failed",
			() => {
				throw new Error("connection lost")
			}
		]
	])("a %s download leaves the previous copy alone", async (_name, settle) => {
		setPreviousDirectory()

		mockTransfersDownload.mockImplementation(async ({ destination }: { destination: FileSystem.Directory }) => {
			stagePartialDirectory(destination)

			return settle()
		})

		await downloadDriveItemToDevice({ item: makeDirItem({ name: "mydir" }) })

		expect([...fs.keys()].filter(key => key.startsWith(downloads))).toEqual([
			downloads,
			`${downloads}/other.txt`,
			`${downloads}/mydir`,
			`${downloads}/mydir/old.txt`
		])
		expectNoStaging()
	})

	it.each([
		["failed files", { errors: [{ path: "/big.bin", error: new Error("entry failed") }], scanErrors: [] }],
		["scan errors", { errors: [], scanErrors: [new Error("undecryptable")] }]
	])("a directory with %s goes into the previous one: what arrived lands, the rest of the old copy stays", async (_name, outcome) => {
		setPreviousDirectory()
		fs.set(`${downloads}/mydir/changed.txt`, new Uint8Array([1]))
		fs.set(`${downloads}/mydir/sub`, "dir")
		fs.set(`${downloads}/mydir/sub/old.txt`, new Uint8Array([1]))
		fs.set(`${downloads}/mydir/sub/changed.txt`, new Uint8Array([1]))
		fs.set(`${downloads}/mydir/becomes-directory`, new Uint8Array([1]))

		mockTransfersDownload.mockImplementation(async ({ destination }: { destination: FileSystem.Directory }) => {
			stagePartialDirectory(destination)
			fs.set(`${destination.uri}/changed.txt`, new Uint8Array([2]))
			fs.set(`${destination.uri}/sub`, "dir")
			fs.set(`${destination.uri}/sub/changed.txt`, new Uint8Array([2]))
			fs.set(`${destination.uri}/added`, "dir")
			fs.set(`${destination.uri}/added/inner.txt`, new Uint8Array([2]))
			fs.set(`${destination.uri}/becomes-directory`, "dir")
			fs.set(`${destination.uri}/becomes-directory/inner.txt`, new Uint8Array([2]))

			return outcome
		})

		const result = await downloadDriveItemToDevice({ item: makeDirItem({ name: "mydir" }) })

		expect((result as { success: false; error: Error }).error.message).toBe('download_missing_files:{"count":1}')
		expect(Object.fromEntries([...fs].filter(([uri]) => uri.startsWith(`${downloads}/`)))).toEqual({
			[`${downloads}/other.txt`]: new Uint8Array([9]),
			[`${downloads}/mydir`]: "dir",
			[`${downloads}/mydir/old.txt`]: new Uint8Array([1]),
			[`${downloads}/mydir/new.txt`]: new Uint8Array([2]),
			[`${downloads}/mydir/changed.txt`]: new Uint8Array([2]),
			[`${downloads}/mydir/sub`]: "dir",
			[`${downloads}/mydir/sub/old.txt`]: new Uint8Array([1]),
			[`${downloads}/mydir/sub/changed.txt`]: new Uint8Array([2]),
			[`${downloads}/mydir/added`]: "dir",
			[`${downloads}/mydir/added/inner.txt`]: new Uint8Array([2]),
			[`${downloads}/mydir/becomes-directory`]: "dir",
			[`${downloads}/mydir/becomes-directory/inner.txt`]: new Uint8Array([2])
		})
		expectNoStaging()
	})

	it("a second download that is still incomplete adds to an earlier incomplete one", async () => {
		for (const names of [["a.txt"], ["a.txt", "b.txt", "c.txt"]]) {
			mockTransfersDownload.mockImplementationOnce(async ({ destination }: { destination: FileSystem.Directory }) => {
				fs.set(destination.uri, "dir")
				names.forEach(name => fs.set(`${destination.uri}/${name}`, new Uint8Array([names.length])))

				return { errors: [{ path: "/big.bin", error: new Error("entry failed") }], scanErrors: [] }
			})

			await downloadDriveItemToDevice({ item: makeDirItem({ name: "mydir" }) })
		}

		expect([...fs].filter(([uri]) => uri.startsWith(`${downloads}/mydir/`))).toEqual(
			["a.txt", "b.txt", "c.txt"].map(name => [`${downloads}/mydir/${name}`, new Uint8Array([3])])
		)
		expectNoStaging()
	})

	it("a finished directory takes the place of the previous one", async () => {
		setPreviousDirectory()

		mockTransfersDownload.mockImplementation(async ({ destination }: { destination: FileSystem.Directory }) => {
			stagePartialDirectory(destination)

			return { errors: [], scanErrors: [] }
		})

		const result = await downloadDriveItemToDevice({ item: makeDirItem({ name: "mydir", uuid: "rotated-uuid" }) })

		expect(result.success).toBe(true)
		expect([...fs.keys()].filter(key => key.startsWith(downloads))).toEqual([
			downloads,
			`${downloads}/other.txt`,
			`${downloads}/mydir`,
			`${downloads}/mydir/new.txt`
		])
		expectNoStaging()
	})

	it("a finished file takes the place of a previous file or directory of that name", async () => {
		setPreviousDirectory()
		fs.set(`${downloads}/report.pdf`, new Uint8Array([1]))

		mockTransfersDownload.mockImplementation(async ({ destination }: { destination: FileSystem.File }) => {
			destination.writeSync(new Uint8Array([2]))

			return { files: [destination], directories: [] }
		})

		expect((await downloadDriveItemToDevice({ item: makeFileItem({ name: "report.pdf" }) })).success).toBe(true)
		expect((await downloadDriveItemToDevice({ item: makeFileItem({ name: "mydir" }) })).success).toBe(true)

		expect(fs.get(`${downloads}/report.pdf`)).toEqual(new Uint8Array([2]))
		expect(fs.get(`${downloads}/mydir`)).toEqual(new Uint8Array([2]))
		expect(fs.has(`${downloads}/mydir/old.txt`)).toBe(false)
		expect(fs.has(`${downloads}/other.txt`)).toBe(true)
		expectNoStaging()
	})

	it("the previous copy comes back when the finished download cannot be moved", async () => {
		fs.set(downloads, "dir")
		fs.set(`${downloads}/report.pdf`, new Uint8Array([1]))

		const moveSync = FileSystem.File.prototype.moveSync
		const moveSpy = vi.spyOn(FileSystem.File.prototype, "moveSync").mockImplementation(function (this: FileSystem.File, destination) {
			if (this.uri.endsWith("/report.pdf") && this.uri.startsWith(TMP_BASE)) {
				throw new Error("move failed")
			}

			moveSync.call(this, destination)
		})

		onTestFinished(() => {
			moveSpy.mockRestore()
		})

		mockTransfersDownload.mockImplementation(async ({ destination }: { destination: FileSystem.File }) => {
			destination.writeSync(new Uint8Array([2]))

			return { files: [destination], directories: [] }
		})

		const result = await downloadDriveItemToDevice({ item: makeFileItem({ name: "report.pdf" }) })

		expect((result as { success: false; error: Error }).error.message).toBe("move failed")
		expect(fs.get(`${downloads}/report.pdf`)).toEqual(new Uint8Array([1]))
		expectNoStaging()
	})
})

// ------------------------------------------------------------------
// Different items of one name downloading at the same time
// ------------------------------------------------------------------

describe("downloadDriveItemToDevice — same names in one bulk download", () => {
	// The bytes tell the items apart: the first character of the uuid.
	function bytesOf(item: DriveItem): Uint8Array {
		return new Uint8Array([item.data.uuid.charCodeAt(0)])
	}

	const publicFiles = new Map<string, number>()

	beforeEach(() => {
		publicFiles.clear()

		mockTransfersDownload.mockImplementation(
			async ({ item, destination }: { item: DriveItem; destination: FileSystem.File | FileSystem.Directory }) => {
				if (destination instanceof FileSystem.File) {
					destination.writeSync(bytesOf(item))

					return { files: [destination], directories: [] }
				}

				fs.set(destination.uri, "dir")
				fs.set(`${destination.uri}/inner.txt`, bytesOf(item))

				return { errors: [], scanErrors: [] }
			}
		)
		mockPublicExists.mockImplementation(async (path: string) => publicFiles.has(path))
		mockPublicUnlink.mockImplementation(async (path: string) => {
			publicFiles.delete(path)
		})
		mockCopyToMediaStore
			.mockReset()
			.mockImplementation(async ({ name, parentFolder }: { name: string; parentFolder: string }, _type: string, source: string) => {
				publicFiles.set(`/storage/emulated/0/Download/${parentFolder}/${name}`, (fs.get(`file://${source}`) as Uint8Array)[0] ?? 0)
			})
	})

	function saved(os: "ios" | "android"): Record<string, string> {
		const root = os === "ios" ? "file:///document/Downloads/" : "/storage/emulated/0/Download/Filen/"
		const entries: [string, number][] =
			os === "ios"
				? [...fs].flatMap(([uri, bytes]) => (bytes instanceof Uint8Array ? [[uri, bytes[0] ?? 0] as [string, number]] : []))
				: [...publicFiles]

		return Object.fromEntries(entries.map(([path, byte]) => [path.slice(root.length), String.fromCharCode(byte)]))
	}

	it.each(["ios", "android"] as const)("%s: every item is kept, whatever the case or kind", async os => {
		setOS(os)

		const results = await Promise.all(
			[
				makeFileItem({ name: "IMG_1.JPG", uuid: "a" }),
				makeFileItem({ name: "img_1.jpg", uuid: "b" }),
				makeFileItem({ name: "IMG_1.JPG", uuid: "c" }),
				makeFileItem({ name: "v1.0", uuid: "d" }),
				makeDirItem({ name: "v1.0", uuid: "e" }),
				makeDirItem({ name: "v1.0", uuid: "f" })
			].map(async item => await downloadDriveItemToDevice({ item }))
		)

		expect(results.every(result => result.success)).toBe(true)
		expect(saved(os)).toEqual({
			"IMG_1.JPG": "a",
			"img_1 (1).jpg": "b",
			"IMG_1 (2).JPG": "c",
			"v1.0": "d",
			"v1.0 (1)/inner.txt": "e",
			"v1.0 (2)/inner.txt": "f"
		})
	})

	it.each(["ios", "android"] as const)("%s: a later download replaces the copy, also under a new uuid", async os => {
		setOS(os)

		await downloadDriveItemToDevice({ item: makeFileItem({ name: "report.pdf", uuid: "a" }) })
		await downloadDriveItemToDevice({ item: makeFileItem({ name: "report.pdf", uuid: "b" }) })

		expect(saved(os)).toEqual({ "report.pdf": "b" })
	})

	it.each(["ios", "android"] as const)("%s: a name stays taken until its last download ends", async os => {
		setOS(os)

		const { promise: held, resolve: release } = Promise.withResolvers<void>()
		const download = mockTransfersDownload.getMockImplementation()

		mockTransfersDownload.mockImplementationOnce(async (params: unknown) => {
			await held

			return await download?.(params)
		})

		const first = downloadDriveItemToDevice({ item: makeFileItem({ name: "report.pdf", uuid: "a" }) })

		await downloadDriveItemToDevice({ item: makeFileItem({ name: "report.pdf", uuid: "a" }) })
		await downloadDriveItemToDevice({ item: makeFileItem({ name: "report.pdf", uuid: "b" }) })

		release()

		await first

		expect(saved(os)).toEqual({ "report.pdf": "a", "report (1).pdf": "b" })
	})
})

// ------------------------------------------------------------------
// 4. Android single-file: percent-encoded URI decoded for MediaStore
// ------------------------------------------------------------------

describe("downloadDriveItemToDevice — Android single-file URI decoding", () => {
	beforeEach(() => {
		setOS("android")
	})

	it("passes decoded path to copyToMediaStore for a name containing a space", async () => {
		const tmpDir = new FileSystem.Directory(`${TMP_BASE}/space-file-test`)

		mockNewTmpDir.mockReturnValue(tmpDir)

		// Paths.join will percent-encode the space → "My%20Document.pdf" in the URI,
		// but the SDK wrote bytes to the decoded path "My Document.pdf".
		// The fix: normalizeFilePathForSdk decodes it before passing to MediaStore.
		const item = makeFileItem({ name: "My Document.pdf", mime: "application/pdf" })

		const capturedSrc: string[] = []

		mockTransfersDownload.mockResolvedValue({ files: [], directories: [] })

		mockCopyToMediaStore.mockImplementation((_meta: unknown, _type: string, src: string) => {
			capturedSrc.push(src)

			return Promise.resolve(undefined)
		})

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(true)
		expect(capturedSrc).toHaveLength(1)

		// The decoded path must NOT contain %20 — space should be literal
		const src = capturedSrc[0]

		expect(src).toBeDefined()
		expect(src).not.toContain("%20")
		expect(src).toContain("My Document.pdf")
	})

	it("passes decoded path to copyToMediaStore for a name containing a bare '%'", async () => {
		const tmpDir = new FileSystem.Directory(`${TMP_BASE}/bare-percent-file-test`)

		mockNewTmpDir.mockReturnValue(tmpDir)

		// A filename containing a literal "%" gets encoded by Paths.join to "%25".
		// normalizeFilePathForSdk must decode "%25" back to "%" so the path matches
		// what the SDK wrote.
		const item = makeFileItem({ name: "50% off.txt", mime: "text/plain" })

		const capturedSrc: string[] = []

		mockTransfersDownload.mockResolvedValue({ files: [], directories: [] })

		mockCopyToMediaStore.mockImplementation((_meta: unknown, _type: string, src: string) => {
			capturedSrc.push(src)

			return Promise.resolve(undefined)
		})

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(true)
		expect(capturedSrc).toHaveLength(1)

		const src = capturedSrc[0]

		expect(src).toBeDefined()
		// %25 must be decoded back to "%", not left as the encoded form
		expect(src).not.toContain("%25")
		expect(src).toContain("50%")
		expect(src).toContain("off.txt")
	})

	// blob-util percent-decodes a file:// source, so a name holding a valid escape must reach it as a
	// plain path: "Report%202024.pdf" as a URL would name "Report 2024.pdf", which does not exist.
	it.each(["Report%202024.pdf", "100%25.txt"])("passes a plain path without a scheme for %s", async name => {
		const tmpDir = new FileSystem.Directory(`${TMP_BASE}/escape-file-test`)

		mockNewTmpDir.mockReturnValue(tmpDir)

		// The real Paths.join percent-encodes the name it appends; the mock appends it raw.
		const join = FileSystem.Paths.join.bind(FileSystem.Paths)
		const joinSpy = vi
			.spyOn(FileSystem.Paths, "join")
			.mockImplementation((first, ...rest) => join(first, ...rest.map(part => (typeof part === "string" ? encodeURIComponent(part) : part))))

		onTestFinished(() => joinSpy.mockRestore())

		const item = makeFileItem({ name, mime: "application/octet-stream" })

		const capturedSrc: string[] = []

		mockTransfersDownload.mockResolvedValue({ files: [], directories: [] })

		mockCopyToMediaStore.mockImplementation((_meta: unknown, _type: string, src: string) => {
			capturedSrc.push(src)

			return Promise.resolve(undefined)
		})

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(true)
		expect(capturedSrc).toEqual([`/cache/filen-tmp/escape-file-test/${name}`])
	})

	it.each(["Report%202024.pdf", "100%25.txt"])("passes a plain path without a scheme for directory entry %s", async name => {
		const tmpBase = `${TMP_BASE}/escape-dir-test`
		const destUri = `${tmpBase}/dir`

		fs.set(tmpBase, "dir")

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: "dir", uuid: "escape-dir-uuid" })

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")
			// The real URI of an entry holds its name percent-encoded, as Paths.join writes it.
			fs.set(`${destUri}/${encodeURIComponent(name)}`, new Uint8Array([1]))

			return { files: [], directories: [] }
		})

		const captured: { parentFolder: string; src: string }[] = []

		mockCopyToMediaStore.mockImplementation((meta: { parentFolder: string }, _type: string, src: string) => {
			captured.push({ parentFolder: meta.parentFolder, src })

			return Promise.resolve(undefined)
		})

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(true)
		expect(captured).toEqual([{ parentFolder: "Filen/dir", src: `/cache/filen-tmp/escape-dir-test/dir/${name}` }])
	})
})

// ------------------------------------------------------------------
// 5. Android directory: allSettled aggregates failures, no fail-fast
// ------------------------------------------------------------------

describe("downloadDriveItemToDevice — Android directory partial-failure aggregation", () => {
	beforeEach(() => {
		setOS("android")
	})

	it("succeeds when all files copy successfully", async () => {
		const tmpBase = `${TMP_BASE}/all-success-test`
		const dirName = "mydir"
		const destUri = `${tmpBase}/${dirName}`

		fs.set(tmpBase, "dir")

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName })

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")
			fs.set(`${destUri}/a.txt`, new Uint8Array([1]))
			fs.set(`${destUri}/b.txt`, new Uint8Array([2]))

			return { files: [], directories: [] }
		})

		mockCopyToMediaStore.mockResolvedValue(undefined)

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(true)
		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(2)
	})

	it("copies all files even when one fails — does not abort sibling copies (allSettled behaviour)", async () => {
		const tmpBase = `${TMP_BASE}/partial-failure-test`
		const dirName = "mydir"
		const destUri = `${tmpBase}/${dirName}`

		fs.set(tmpBase, "dir")

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName })

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")
			fs.set(`${destUri}/ok.txt`, new Uint8Array([1]))
			fs.set(`${destUri}/fail.txt`, new Uint8Array([2]))
			fs.set(`${destUri}/also-ok.txt`, new Uint8Array([3]))

			return { files: [], directories: [] }
		})

		// fail.txt copy rejects; the other two succeed
		mockCopyToMediaStore.mockImplementation(({ name }: { name: string }) => {
			if (name === "fail.txt") {
				return Promise.reject(new Error("OEM copy error"))
			}

			return Promise.resolve(undefined)
		})

		const result = await downloadDriveItemToDevice({ item })

		// run() wraps the thrown aggregated error
		expect(result.success).toBe(false)

		// ALL three copies were attempted (allSettled, not all)
		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(3)
	})

	it("throws an aggregated error naming the failed count when any copy fails", async () => {
		const tmpBase = `${TMP_BASE}/aggregated-error-test`
		const dirName = "mydir"
		const destUri = `${tmpBase}/${dirName}`

		fs.set(tmpBase, "dir")

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName })

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")
			fs.set(`${destUri}/good.txt`, new Uint8Array([1]))
			fs.set(`${destUri}/bad1.txt`, new Uint8Array([2]))
			fs.set(`${destUri}/bad2.txt`, new Uint8Array([3]))

			return { files: [], directories: [] }
		})

		mockCopyToMediaStore.mockImplementation(({ name }: { name: string }) => {
			if (name === "bad1.txt" || name === "bad2.txt") {
				return Promise.reject(new Error("copy failed"))
			}

			return Promise.resolve(undefined)
		})

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(false)

		// The error message must include the i18n key + failed=2, total=3
		const err = (result as { success: false; error: Error }).error

		expect(err.message).toContain("download_partial_failure")
		expect(err.message).toContain('"failed":2')
		expect(err.message).toContain('"total":3')
	})

	it("defers staging dir deletion AFTER all allSettled promises settle — no mid-copy deletion", async () => {
		// This test verifies that the defer (delete staging dir) does not fire
		// while copies are still in flight. With Promise.allSettled, run()'s defer
		// is registered after the allSettled call, so the staging dir exists for
		// the duration of all copies.
		const tmpBase = `${TMP_BASE}/defer-order-test`
		const dirName = "mydir"
		const destUri = `${tmpBase}/${dirName}`

		fs.set(tmpBase, "dir")

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName })

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")
			fs.set(`${destUri}/file.txt`, new Uint8Array([1]))

			return { files: [], directories: [] }
		})

		// Verify that tmpBase exists at the time copyToMediaStore is called
		let tmpBaseExistedDuringCopy = false

		mockCopyToMediaStore.mockImplementation(async () => {
			tmpBaseExistedDuringCopy = fs.has(tmpBase)
		})

		await downloadDriveItemToDevice({ item })

		expect(tmpBaseExistedDuringCopy).toBe(true)
		// After run() completes the defer fires and removes tmpBase
		expect(fs.has(tmpBase)).toBe(false)
	})
})

// ------------------------------------------------------------------
// 6. Android directory: retry skips already-copied files (idempotency)
// ------------------------------------------------------------------

describe("downloadDriveItemToDevice — Android directory retry idempotency", () => {
	beforeEach(() => {
		setOS("android")
	})

	it("retry after partial failure: already-landed files are REPLACED (unlink-then-copy), never duplicated", async () => {
		// Scenario: directory with three files. First invocation copies ok.txt and
		// also-ok.txt successfully, but fail.txt rejects. The user retries — on the
		// second call ALL files are copied again, but the two whose public copies
		// already exist are unlinked first, so no "(1)" duplicates can appear.
		const uuid = "idempotency-test-uuid"
		const dirName = "mydir"

		// --- First invocation ---

		const tmpBase1 = `${TMP_BASE}/idempotency-test-1`
		const destUri1 = `${tmpBase1}/${dirName}`

		fs.set(tmpBase1, "dir")
		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase1))

		const item = makeDirItem({ name: dirName, uuid })

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri1, "dir")
			fs.set(`${destUri1}/ok.txt`, new Uint8Array([1]))
			fs.set(`${destUri1}/fail.txt`, new Uint8Array([2]))
			fs.set(`${destUri1}/also-ok.txt`, new Uint8Array([3]))

			return { files: [], directories: [] }
		})

		// fail.txt copy rejects on first attempt; the other two succeed.
		mockCopyToMediaStore.mockImplementation(({ name }: { name: string }) => {
			if (name === "fail.txt") {
				return Promise.reject(new Error("transient OEM error"))
			}

			return Promise.resolve(undefined)
		})

		const firstResult = await downloadDriveItemToDevice({ item })

		// First call fails due to the partial failure.
		expect(firstResult.success).toBe(false)
		// All three were attempted (allSettled).
		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(3)

		// --- Second invocation (retry) ---

		mockCopyToMediaStore.mockClear()

		// Now all copies succeed (transient error resolved).
		mockCopyToMediaStore.mockResolvedValue(undefined)

		const tmpBase2 = `${TMP_BASE}/idempotency-test-2`
		const destUri2 = `${tmpBase2}/${dirName}`

		fs.set(tmpBase2, "dir")
		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase2))

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri2, "dir")
			fs.set(`${destUri2}/ok.txt`, new Uint8Array([1]))
			fs.set(`${destUri2}/fail.txt`, new Uint8Array([2]))
			fs.set(`${destUri2}/also-ok.txt`, new Uint8Array([3]))

			return { files: [], directories: [] }
		})

		// The public copies of the two succeeded files exist now — the user did NOT delete them.
		mockPublicExists.mockImplementation((path: string) => Promise.resolve(path.endsWith("/ok.txt") || path.endsWith("/also-ok.txt")))
		mockPublicUnlink.mockClear()

		const secondResult = await downloadDriveItemToDevice({ item })

		expect(secondResult.success).toBe(true)

		// Replace-then-copy: every file is copied again on the retry…
		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(3)

		// …but the two existing public copies were removed FIRST, so nothing duplicates.
		const unlinkedPaths = mockPublicUnlink.mock.calls.map((call: unknown[]) => call[0] as string)

		expect(unlinkedPaths.some(path => path.endsWith("/Download/Filen/mydir/ok.txt"))).toBe(true)
		expect(unlinkedPaths.some(path => path.endsWith("/Download/Filen/mydir/also-ok.txt"))).toBe(true)
		expect(unlinkedPaths.some(path => path.endsWith("/fail.txt"))).toBe(false)
	})

	it("re-download of a fully successful download REPLACES every file (fresh content, no duplicates)", async () => {
		// Re-downloading the same item must land fresh content (Filen rotates uuids on
		// content change, so this is a normal flow): every existing public copy is
		// unlinked and copied again — never skipped (the old session-cache skip is what
		// made a deleted file unrecoverable, #86) and never duplicated.
		const uuid = "full-success-retry-uuid"
		const dirName = "mydir"

		const tmpBase1 = `${TMP_BASE}/full-success-1`
		const destUri1 = `${tmpBase1}/${dirName}`

		fs.set(tmpBase1, "dir")
		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase1))

		const item = makeDirItem({ name: dirName, uuid })

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri1, "dir")
			fs.set(`${destUri1}/a.txt`, new Uint8Array([1]))
			fs.set(`${destUri1}/b.txt`, new Uint8Array([2]))

			return { files: [], directories: [] }
		})

		mockCopyToMediaStore.mockResolvedValue(undefined)

		const firstResult = await downloadDriveItemToDevice({ item })

		expect(firstResult.success).toBe(true)
		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(2)

		// --- Second invocation ---

		mockCopyToMediaStore.mockClear()

		const tmpBase2 = `${TMP_BASE}/full-success-2`
		const destUri2 = `${tmpBase2}/${dirName}`

		fs.set(tmpBase2, "dir")
		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase2))

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri2, "dir")
			fs.set(`${destUri2}/a.txt`, new Uint8Array([1]))
			fs.set(`${destUri2}/b.txt`, new Uint8Array([2]))

			return { files: [], directories: [] }
		})

		// Both public copies still exist from the first download.
		mockPublicExists.mockResolvedValue(true)
		mockPublicUnlink.mockClear()

		const secondResult = await downloadDriveItemToDevice({ item })

		expect(secondResult.success).toBe(true)
		// Replace-then-copy: both files unlinked, both copied again.
		expect(mockPublicUnlink).toHaveBeenCalledTimes(2)
		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(2)
	})

	it("#86: a file the user DELETED from Downloads is recreated by the next download", async () => {
		const tmpDir1 = new FileSystem.Directory(`${TMP_BASE}/deleted-repro-1`)

		fs.set(tmpDir1.uri, "dir")
		mockNewTmpDir.mockReturnValue(tmpDir1)

		const item = makeFileItem({ name: "report.pdf", uuid: "deleted-repro-uuid" })

		mockTransfersDownload.mockImplementation(async ({ destination }: { destination: unknown }) => {
			fs.set((destination as FileSystem.File).uri, new Uint8Array([1]))

			return { files: [], directories: [] }
		})
		mockCopyToMediaStore.mockResolvedValue(undefined)

		const firstResult = await downloadDriveItemToDevice({ item })

		expect(firstResult.success).toBe(true)
		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(1)

		// The user deletes the file from /Download/Filen/ — nothing exists any more.
		mockCopyToMediaStore.mockClear()
		mockPublicUnlink.mockClear()
		mockPublicExists.mockResolvedValue(false)

		const tmpDir2 = new FileSystem.Directory(`${TMP_BASE}/deleted-repro-2`)

		fs.set(tmpDir2.uri, "dir")
		mockNewTmpDir.mockReturnValue(tmpDir2)

		const secondResult = await downloadDriveItemToDevice({ item })

		// Pre-fix, the session cache skipped the copy here: the transfer reported success
		// with no file recreated. Now the copy always runs (nothing existed to unlink).
		expect(secondResult.success).toBe(true)
		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(1)
		expect(mockPublicUnlink).not.toHaveBeenCalled()
	})

	it("a failed unlink of the previous public copy never blocks the new copy (best-effort)", async () => {
		const tmpDir = new FileSystem.Directory(`${TMP_BASE}/unlink-fail`)

		fs.set(tmpDir.uri, "dir")
		mockNewTmpDir.mockReturnValue(tmpDir)

		const item = makeFileItem({ name: "locked.pdf", uuid: "unlink-fail-uuid" })

		mockTransfersDownload.mockImplementation(async ({ destination }: { destination: unknown }) => {
			fs.set((destination as FileSystem.File).uri, new Uint8Array([1]))

			return { files: [], directories: [] }
		})
		// A same-named file owned by another app: visible? no — but simulate the worst
		// case where exists succeeds and unlink is refused (EPERM).
		mockPublicExists.mockResolvedValue(true)
		mockPublicUnlink.mockRejectedValue(new Error("EPERM"))
		mockCopyToMediaStore.mockResolvedValue(undefined)

		const result = await downloadDriveItemToDevice({ item })

		// The copy still ran — MediaStore auto-renames on collision, which beats failing.
		expect(result.success).toBe(true)
		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(1)
	})

	it("a failed copy never deletes a previous copy that could not be removed before it", async () => {
		// MediaStore renamed the new row, so the original path still holds the old, intact file.
		mockPublicExists.mockResolvedValue(true)
		mockPublicUnlink.mockRejectedValueOnce(new Error("EPERM"))
		mockCopyToMediaStore.mockRejectedValueOnce(new Error("Failed to get output stream."))

		const result = await downloadDriveItemToDevice({ item: makeFileItem({ name: "locked.pdf" }) })

		expect((result as { success: false; error: Error }).error.message).toBe("Failed to get output stream.")
		expect(mockPublicUnlink).toHaveBeenCalledTimes(1)
	})

	it("each staged file is deleted once its own copy succeeded, the others stay", async () => {
		const destUri = `${TMP_BASE}/staged-room-test/mydir`
		const stagedDuringCopy: Record<string, string[]> = {}
		const stagedNames = (): string[] =>
			[...fs.keys()].filter(key => key.startsWith(`${destUri}/`)).map(key => key.slice(destUri.length + 1))

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(`${TMP_BASE}/staged-room-test`))
		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")

			for (const name of ["a.txt", "b.txt", "c.txt"]) {
				fs.set(`${destUri}/${name}`, new Uint8Array([1]))
			}

			return { errors: [], scanErrors: [] }
		})

		// The native module runs the copies one after the other.
		let queue: Promise<void> = Promise.resolve()

		mockCopyToMediaStore.mockImplementation(({ name }: { name: string }) => {
			const copy = queue.then(async () => {
				stagedDuringCopy[name] = stagedNames()

				if (name === "b.txt") {
					throw new Error("copy failed")
				}
			})

			queue = copy.catch(() => {}).then(() => new Promise(resolve => setTimeout(resolve, 0)))

			return copy
		})
		onTestFinished(() => {
			mockCopyToMediaStore.mockReset().mockResolvedValue(undefined)
		})

		await downloadDriveItemToDevice({ item: makeDirItem({ name: "mydir" }) })

		expect(stagedDuringCopy).toEqual({
			"a.txt": ["a.txt", "b.txt", "c.txt"],
			"b.txt": ["b.txt", "c.txt"],
			"c.txt": ["b.txt", "c.txt"]
		})
	})

	it("different drive items never suppress each other's copies", async () => {
		// Two different directory items with the same internal file name ("file.txt") —
		// item-B's copy must run regardless of item-A having copied a same-named entry.
		const uuidA = "item-a-uuid"
		const uuidB = "item-b-uuid"

		const tmpBaseA = `${TMP_BASE}/item-a`
		const destUriA = `${tmpBaseA}/dirA`

		fs.set(tmpBaseA, "dir")
		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBaseA))

		mockCopyToMediaStore.mockResolvedValue(undefined)

		const itemA = makeDirItem({ name: "dirA", uuid: uuidA })

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUriA, "dir")
			fs.set(`${destUriA}/file.txt`, new Uint8Array([1]))

			return { files: [], directories: [] }
		})

		await downloadDriveItemToDevice({ item: itemA })

		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(1)

		// --- Now download item-B with an overlapping file name ---

		mockCopyToMediaStore.mockClear()

		const tmpBaseB = `${TMP_BASE}/item-b`
		const destUriB = `${tmpBaseB}/dirB`

		fs.set(tmpBaseB, "dir")
		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBaseB))

		const itemB = makeDirItem({ name: "dirB", uuid: uuidB })

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUriB, "dir")
			fs.set(`${destUriB}/file.txt`, new Uint8Array([2]))

			return { files: [], directories: [] }
		})

		await downloadDriveItemToDevice({ item: itemB })

		// item-B's file.txt must NOT be suppressed by item-A's cache entry.
		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(1)
	})
})

// ------------------------------------------------------------------
// 7. SDK per-entry download failures surface as a localized error
// ------------------------------------------------------------------

describe("downloadDriveItemToDevice — per-entry download failures (download_missing_files)", () => {
	it("Android directory: surfaces download_missing_files AND still copies what downloaded", async () => {
		setOS("android")

		const tmpBase = `${TMP_BASE}/missing-files-test`
		const dirName = "mydir"
		const destUri = `${tmpBase}/${dirName}`

		fs.set(tmpBase, "dir")

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName })

		// Two files never downloaded (per-entry errors), one did.
		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")
			fs.set(`${destUri}/downloaded.txt`, new Uint8Array([1]))

			return {
				files: [],
				directories: [],
				errors: [
					{ path: "/missing-1.txt", error: new Error("entry failed") },
					{ path: "/missing-2.txt", error: new Error("entry failed") }
				]
			}
		})

		mockCopyToMediaStore.mockResolvedValue(undefined)

		const result = await downloadDriveItemToDevice({ item })

		// The partial download is NOT presented as a success…
		expect(result.success).toBe(false)

		const err = (result as { success: false; error: Error }).error

		expect(err.message).toContain("download_missing_files")
		expect(err.message).toContain('"count":2')

		// …but the file that DID download was still copied to Downloads first.
		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(1)
	})

	it("Android directory: a full device is named, after what downloaded was copied without the SDK's temp files", async () => {
		setOS("android")

		const tmpBase = `${TMP_BASE}/disk-full-test`
		const destUri = `${tmpBase}/mydir`

		fs.set(tmpBase, "dir")
		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")
			fs.set(`${destUri}/downloaded.txt`, new Uint8Array([1]))
			fs.set(`${destUri}/notes.filendl`, new Uint8Array([1]))
			// A stopped call returns before the SDK has removed the files it was writing.
			fs.set(`${destUri}/3f2504e0-4f89-41d3-9a0c-0305e82c3301.filendl`, new Uint8Array([1]))

			return { errors: [{ path: "/big.bin", error: new Error("entry failed") }], scanErrors: [], diskFull: true }
		})

		mockCopyToMediaStore.mockResolvedValue(undefined)

		const result = await downloadDriveItemToDevice({ item: makeDirItem({ name: "mydir" }) })

		expect(result.success).toBe(false)
		expect((result as { success: false; error: Error }).error.message).toBe("download_device_storage_full")
		expect(mockCopyToMediaStore.mock.calls.map(([file]) => (file as { name: string }).name).sort()).toEqual([
			"downloaded.txt",
			"notes.filendl"
		])
	})

	it("Android directory: on a full device each copy gets the room of the staged file before it, and a failed copy leaves nothing", async () => {
		setOS("android")

		const tmpBase = `${TMP_BASE}/disk-full-room-test`
		const destUri = `${tmpBase}/mydir`
		const publicDir = "/storage/emulated/0/Download/Filen/mydir"
		const staged: [string, number][] = [
			["a.txt", 2],
			["b.txt", 2],
			["big.bin", 5],
			["c.txt", 2],
			["3f2504e0-4f89-41d3-9a0c-0305e82c3301.filendl", 2]
		]
		const capacity = staged.reduce((total, [, size]) => total + size, 0)
		const publicFiles = new Map<string, number>([[`${publicDir}/big.bin`, 0]])

		const freeBytes = (): number => {
			let used = 0

			for (const value of fs.values()) {
				used += value instanceof Uint8Array ? value.length : 0
			}

			for (const size of publicFiles.values()) {
				used += size
			}

			return capacity - used
		}

		fs.set(tmpBase, "dir")
		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")

			for (const [name, size] of staged) {
				fs.set(`${destUri}/${name}`, new Uint8Array(size))
			}

			return { errors: [{ path: "/last.bin", error: new Error("entry failed") }], scanErrors: [], diskFull: true }
		})

		mockPublicExists.mockImplementation(async (path: string) => publicFiles.has(path))
		mockPublicUnlink.mockImplementation(async (path: string) => {
			publicFiles.delete(path)
		})
		// A copy that runs out of space rejects but leaves the bytes it wrote under the real name.
		mockCopyToMediaStore.mockImplementation(async ({ name, parentFolder }: { name: string; parentFolder: string }) => {
			const size = staged.find(([stagedName]) => stagedName === name)?.[1] ?? 0
			const written = Math.min(size, freeBytes())

			publicFiles.set(FileSystem.Paths.join("/storage/emulated/0/Download", parentFolder, name), written)

			await Promise.resolve()

			if (written < size) {
				throw new Error("Failed to get output stream.")
			}
		})
		onTestFinished(() => {
			mockCopyToMediaStore.mockReset().mockResolvedValue(undefined)
		})

		const result = await downloadDriveItemToDevice({ item: makeDirItem({ name: "mydir" }) })

		expect((result as { success: false; error: Error }).error.message).toBe("download_device_storage_full")
		expect(Object.fromEntries(publicFiles)).toEqual({
			[`${publicDir}/a.txt`]: 2,
			[`${publicDir}/b.txt`]: 2,
			[`${publicDir}/c.txt`]: 2
		})
	})

	it("iOS directory: a full device is named and the partial directory stays, without the SDK's temp files", async () => {
		const destUri = "file:///document/Downloads/mydir"

		mockTransfersDownload.mockImplementation(async ({ destination }: { destination: FileSystem.Directory }) => {
			fs.set(destination.uri, "dir")
			fs.set(`${destination.uri}/downloaded.txt`, new Uint8Array([1]))
			fs.set(`${destination.uri}/notes.filendl`, new Uint8Array([1]))
			fs.set(`${destination.uri}/3f2504e0-4f89-41d3-9a0c-0305e82c3301.filendl`, new Uint8Array([1]))
			fs.set(`${destination.uri}/sub`, "dir")
			fs.set(`${destination.uri}/sub/3f2504e0-4f89-41d3-9a0c-0305e82c3302.filendl`, new Uint8Array([1]))

			return { errors: [{ path: "/big.bin", error: new Error("entry failed") }], scanErrors: [], diskFull: true }
		})

		const result = await downloadDriveItemToDevice({ item: makeDirItem({ name: "mydir" }) })

		expect((result as { success: false; error: Error }).error.message).toBe("download_device_storage_full")
		expect([...fs.keys()].filter(key => key.startsWith(`${destUri}/`))).toEqual([
			`${destUri}/downloaded.txt`,
			`${destUri}/notes.filendl`,
			`${destUri}/sub`
		])
	})

	it("Android: download errors take precedence over a MediaStore copy failure (one alert, root cause first)", async () => {
		setOS("android")

		const tmpBase = `${TMP_BASE}/missing-plus-copy-fail-test`
		const dirName = "mydir"
		const destUri = `${tmpBase}/${dirName}`

		fs.set(tmpBase, "dir")

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName })

		mockTransfersDownload.mockImplementation(async () => {
			fs.set(destUri, "dir")
			fs.set(`${destUri}/downloaded.txt`, new Uint8Array([1]))

			return {
				files: [],
				directories: [],
				errors: [{ path: "/missing.txt", error: new Error("entry failed") }]
			}
		})

		// The copy of the one downloaded file also fails.
		mockCopyToMediaStore.mockRejectedValue(new Error("OEM copy error"))

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(false)

		const err = (result as { success: false; error: Error }).error

		// Single error per run: the never-downloaded files are the root cause and win
		// over the (secondary) copy failure; a retry surfaces whatever class remains.
		expect(err.message).toContain("download_missing_files")
		expect(err.message).not.toContain("download_partial_failure")

		// The copy was still attempted before the throw.
		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(1)
	})

	it("iOS directory: surfaces download_missing_files (no MediaStore phase)", async () => {
		setOS("ios")

		const destBase = "file:///document/Downloads"

		fs.set(destBase, "dir")

		const item = makeDirItem({ name: "mydir" })

		mockTransfersDownload.mockImplementation(async ({ destination }: { destination: FileSystem.Directory }) => {
			fs.set(destination.uri, "dir")

			return {
				files: [],
				directories: [],
				errors: [{ path: "/missing.txt", error: new Error("entry failed") }]
			}
		})

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(false)
		expect((result as { success: false; error: Error }).error.message).toContain("download_missing_files")
		expect(mockCopyToMediaStore).not.toHaveBeenCalled()
	})

	it.each(["ios", "android"] as const)("%s directory: entries the scan dropped are surfaced as missing files", async os => {
		setOS(os)

		mockTransfersDownload.mockImplementation(async ({ destination }: { destination: FileSystem.Directory }) => {
			fs.set(destination.uri, "dir")
			fs.set(`${destination.uri}/downloaded.txt`, new Uint8Array([1]))

			return { errors: [], scanErrors: [new Error("undecryptable"), new Error("duplicate name")] }
		})
		mockCopyToMediaStore.mockReset().mockResolvedValue(undefined)

		const result = await downloadDriveItemToDevice({ item: makeDirItem({ name: "mydir" }) })

		expect((result as { success: false; error: Error }).error.message).toBe('download_missing_files:{"count":2}')
		expect(mockCopyToMediaStore).toHaveBeenCalledTimes(os === "android" ? 1 : 0)
		expect(fs.has("file:///document/Downloads/mydir/downloaded.txt")).toBe(os === "ios")
	})

	it("empty errors array stays a clean success", async () => {
		setOS("ios")

		const destBase = "file:///document/Downloads"

		fs.set(destBase, "dir")

		const item = makeDirItem({ name: "mydir" })

		mockTransfersDownload.mockResolvedValue({ files: [], directories: [], errors: [] })

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(true)
	})
})

// ------------------------------------------------------------------
// 8. WIP — completion promise resolves on EVERY exit path
// ------------------------------------------------------------------

// Settles to "resolved" when the promise is already (or promptly) resolved, "pending" when it
// is still hanging after the grace window — lets tests assert resolution without risking a
// vitest timeout on a promise that never settles.
function promiseState(promise: Promise<unknown>, timeoutMs = 25): Promise<"resolved" | "pending"> {
	return Promise.race([
		promise.then(() => "resolved" as const),
		new Promise<"pending">(resolve => setTimeout(() => resolve("pending"), timeoutMs))
	])
}

describe("downloadDriveItemToDevice — completion promise (notification persists until MediaStore settles)", () => {
	beforeEach(() => {
		setOS("android")
	})

	type CapturedAwaitExternal = (() => Promise<void>) | undefined

	it("is pending while the download resolves and resolves after the MediaStore copies settle (success)", async () => {
		const tmpBase = `${TMP_BASE}/completion-success-test`
		const dirName = "mydir"
		const destUri = `${tmpBase}/${dirName}`

		fs.set(tmpBase, "dir")

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName })

		let awaitExternal: CapturedAwaitExternal
		let stateAtDownloadResolution: "resolved" | "pending" | null = null

		mockTransfersDownload.mockImplementation(
			async ({
				awaitExternalCompletionBeforeMarkingAsFinished
			}: {
				awaitExternalCompletionBeforeMarkingAsFinished: () => Promise<void>
			}) => {
				awaitExternal = awaitExternalCompletionBeforeMarkingAsFinished

				fs.set(destUri, "dir")
				fs.set(`${destUri}/a.txt`, new Uint8Array([1]))

				// At download-resolution time the MediaStore copies have not run yet — the gate
				// must still be CLOSED (this is the whole point of the WIP: the transfer entry /
				// notification outlives the download until the copies settle).
				stateAtDownloadResolution = await promiseState(awaitExternalCompletionBeforeMarkingAsFinished())

				return { files: [], directories: [] }
			}
		)

		mockCopyToMediaStore.mockResolvedValue(undefined)

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(true)
		expect(stateAtDownloadResolution).toBe("pending")
		expect(awaitExternal).toBeDefined()

		// After the copies settled, the gate must be open.
		await expect(promiseState((awaitExternal as () => Promise<void>)())).resolves.toBe("resolved")
	})

	it("resolves when the MediaStore copy phase partially fails (error exit)", async () => {
		const tmpBase = `${TMP_BASE}/completion-copy-fail-test`
		const dirName = "mydir"
		const destUri = `${tmpBase}/${dirName}`

		fs.set(tmpBase, "dir")

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName })

		let awaitExternal: CapturedAwaitExternal

		mockTransfersDownload.mockImplementation(
			async ({
				awaitExternalCompletionBeforeMarkingAsFinished
			}: {
				awaitExternalCompletionBeforeMarkingAsFinished: () => Promise<void>
			}) => {
				awaitExternal = awaitExternalCompletionBeforeMarkingAsFinished

				fs.set(destUri, "dir")
				fs.set(`${destUri}/fail.txt`, new Uint8Array([1]))

				return { files: [], directories: [] }
			}
		)

		mockCopyToMediaStore.mockRejectedValue(new Error("OEM copy error"))

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(false)
		expect(awaitExternal).toBeDefined()
		await expect(promiseState((awaitExternal as () => Promise<void>)())).resolves.toBe("resolved")
	})

	it("resolves when the download is aborted (null result skips the MediaStore block)", async () => {
		const tmpBase = `${TMP_BASE}/completion-abort-test`

		fs.set(tmpBase, "dir")

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeFileItem({ name: "file.txt" })

		let awaitExternal: CapturedAwaitExternal

		mockTransfersDownload.mockImplementation(
			async ({
				awaitExternalCompletionBeforeMarkingAsFinished
			}: {
				awaitExternalCompletionBeforeMarkingAsFinished: () => Promise<void>
			}) => {
				awaitExternal = awaitExternalCompletionBeforeMarkingAsFinished

				return null
			}
		)

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(true)
		expect(awaitExternal).toBeDefined()

		// The outer safety-net defer must have resolved the gate even though the
		// MediaStore block (whose defer normally resolves it) never ran.
		await expect(promiseState((awaitExternal as () => Promise<void>)())).resolves.toBe("resolved")
	})

	it("resolves when transfers.download throws (download-error exit)", async () => {
		const tmpBase = `${TMP_BASE}/completion-throw-test`

		fs.set(tmpBase, "dir")

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeFileItem({ name: "file.txt" })

		let awaitExternal: CapturedAwaitExternal

		mockTransfersDownload.mockImplementation(
			async ({
				awaitExternalCompletionBeforeMarkingAsFinished
			}: {
				awaitExternalCompletionBeforeMarkingAsFinished: () => Promise<void>
			}) => {
				awaitExternal = awaitExternalCompletionBeforeMarkingAsFinished

				throw new Error("download failed")
			}
		)

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(false)
		expect(awaitExternal).toBeDefined()
		await expect(promiseState((awaitExternal as () => Promise<void>)())).resolves.toBe("resolved")
	})

	it("resolves when the result carries per-entry download errors (missing-files exit)", async () => {
		const tmpBase = `${TMP_BASE}/completion-missing-test`
		const dirName = "mydir"
		const destUri = `${tmpBase}/${dirName}`

		fs.set(tmpBase, "dir")

		mockNewTmpDir.mockReturnValue(new FileSystem.Directory(tmpBase))

		const item = makeDirItem({ name: dirName })

		let awaitExternal: CapturedAwaitExternal

		mockTransfersDownload.mockImplementation(
			async ({
				awaitExternalCompletionBeforeMarkingAsFinished
			}: {
				awaitExternalCompletionBeforeMarkingAsFinished: () => Promise<void>
			}) => {
				awaitExternal = awaitExternalCompletionBeforeMarkingAsFinished

				fs.set(destUri, "dir")
				fs.set(`${destUri}/a.txt`, new Uint8Array([1]))

				return {
					files: [],
					directories: [],
					errors: [{ path: "/missing.txt", error: new Error("entry failed") }]
				}
			}
		)

		mockCopyToMediaStore.mockResolvedValue(undefined)

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(false)
		expect(awaitExternal).toBeDefined()
		await expect(promiseState((awaitExternal as () => Promise<void>)())).resolves.toBe("resolved")
	})

	it("iOS: the callback yields an immediately-resolved promise (Platform.select default)", async () => {
		setOS("ios")

		const destBase = "file:///document/Downloads"

		fs.set(destBase, "dir")

		const item = makeFileItem({ name: "file.txt" })

		let stateDuringDownload: "resolved" | "pending" | null = null

		mockTransfersDownload.mockImplementation(
			async ({
				awaitExternalCompletionBeforeMarkingAsFinished
			}: {
				awaitExternalCompletionBeforeMarkingAsFinished: () => Promise<void>
			}) => {
				// On iOS there is no MediaStore phase — the gate must never block.
				stateDuringDownload = await promiseState(awaitExternalCompletionBeforeMarkingAsFinished())

				return { files: [], directories: [] }
			}
		)

		const result = await downloadDriveItemToDevice({ item })

		expect(result.success).toBe(true)
		expect(stateDuringDownload).toBe("resolved")
	})
})

// ------------------------------------------------------------------
// Save to photos
// ------------------------------------------------------------------

describe("ensureSaveToPhotosPermission", () => {
	const t = ((key: string) => key) as unknown as Parameters<typeof ensureSaveToPhotosPermission>[0]

	beforeEach(() => {
		mockHasAllNeededMediaPermissions.mockReset()
		mockAlertsError.mockClear()
	})

	it("requests library access and proceeds when granted", async () => {
		mockHasAllNeededMediaPermissions.mockResolvedValueOnce(true)

		expect(await ensureSaveToPhotosPermission(t)).toBe(true)
		expect(mockHasAllNeededMediaPermissions).toHaveBeenCalledWith({ shouldRequest: true, library: "any", needCamera: false })
		expect(mockAlertsError).not.toHaveBeenCalled()
	})

	it("alerts the manual-enable hint and stops when denied", async () => {
		mockHasAllNeededMediaPermissions.mockResolvedValueOnce(false)

		expect(await ensureSaveToPhotosPermission(t)).toBe(false)
		expect(mockAlertsError).toHaveBeenCalledWith("no_permissions_enable_manually")
	})

	it("alerts the error and stops when the check throws", async () => {
		const error = new Error("boom")

		mockHasAllNeededMediaPermissions.mockRejectedValueOnce(error)

		expect(await ensureSaveToPhotosPermission(t)).toBe(false)
		expect(mockAlertsError).toHaveBeenCalledWith(error)
	})
})

describe("saveDriveItemToPhotos", () => {
	beforeEach(() => {
		mockSaveToLibraryAsync.mockReset().mockResolvedValue(undefined)
	})

	it("stages under a fresh tmp dir, saves to the library and removes the staging dir", async () => {
		const item = makeFileItem({ name: "photo.jpg", mime: "image/jpeg" })

		let destinationUri: string | null = null

		mockTransfersDownload.mockImplementation(async ({ destination }: { destination: FileSystem.File }) => {
			destinationUri = destination.uri

			expect(destination.parentDirectory.exists).toBe(true)

			return { files: [], directories: [] }
		})

		await saveDriveItemToPhotos(item)

		expect(destinationUri).toMatch(new RegExp(`^${TMP_BASE}/[^/]+/photo\\.jpg$`))
		expect(mockSaveToLibraryAsync).toHaveBeenCalledWith(destinationUri)
		expect([...fs.keys()].some(key => key.startsWith(`${TMP_BASE}/`))).toBe(false)
	})

	it("returns quietly without saving when the download is aborted", async () => {
		mockTransfersDownload.mockResolvedValueOnce(null)

		await saveDriveItemToPhotos(makeFileItem({ name: "photo.jpg" }))

		expect(mockSaveToLibraryAsync).not.toHaveBeenCalled()
		expect([...fs.keys()].some(key => key.startsWith(`${TMP_BASE}/`))).toBe(false)
	})

	it("throws when the library save fails, still removing the staging dir", async () => {
		mockSaveToLibraryAsync.mockRejectedValueOnce(new Error("save failed"))

		await expect(saveDriveItemToPhotos(makeFileItem({ name: "photo.jpg" }))).rejects.toThrow("save failed")
		expect([...fs.keys()].some(key => key.startsWith(`${TMP_BASE}/`))).toBe(false)
	})

	it("throws on missing decrypted metadata without downloading", async () => {
		await expect(saveDriveItemToPhotos(makeFileItem({ decryptedMeta: null }))).rejects.toThrow("Missing decrypted metadata")
		expect(mockTransfersDownload).not.toHaveBeenCalled()
	})
})

describe("downloadFileItemToTmp", () => {
	it("downloads into a created fresh tmp dir and returns the staged file", async () => {
		mockTransfersDownload.mockImplementation(async ({ destination }: { destination: FileSystem.File }) => {
			expect(destination.parentDirectory.exists).toBe(true)

			destination.writeSync("data")

			return { files: [destination], directories: [] }
		})

		const file = await downloadFileItemToTmp(makeFileItem({ name: "doc.pdf" }))

		expect(file?.uri).toMatch(new RegExp(`^${TMP_BASE}/[^/]+/doc\\.pdf$`))
		expect(file?.exists).toBe(true)
	})

	it("downloads in bulk by default (Export) and interactive only when asked (Open with)", async () => {
		mockTransfersDownload.mockImplementation(async ({ destination }: { destination: FileSystem.File }) => {
			destination.writeSync("data")

			return { files: [destination], directories: [] }
		})

		await downloadFileItemToTmp(makeFileItem({ name: "doc.pdf" }))

		expect(mockTransfersDownload.mock.lastCall?.[0]).toMatchObject({ interactive: undefined })

		await downloadFileItemToTmp(makeFileItem({ name: "doc.pdf" }), { interactive: true })

		expect(mockTransfersDownload.mock.lastCall?.[0]).toMatchObject({ interactive: true })
	})

	it("returns null when the download is aborted", async () => {
		mockTransfersDownload.mockResolvedValueOnce(null)

		expect(await downloadFileItemToTmp(makeFileItem({ name: "doc.pdf" }))).toBeNull()
	})

	it("throws when the download did not produce a single file", async () => {
		mockTransfersDownload.mockResolvedValueOnce({ files: [], directories: [] })

		await expect(downloadFileItemToTmp(makeFileItem({ name: "doc.pdf" }))).rejects.toThrow("Downloaded item is not a file")
	})

	it("throws when the download resolved a directory result", async () => {
		mockTransfersDownload.mockResolvedValueOnce({ errors: [], scanErrors: [] })

		await expect(downloadFileItemToTmp(makeFileItem({ name: "doc.pdf" }))).rejects.toThrow("Downloaded item is not a file")
	})

	it("throws on missing decrypted metadata without downloading", async () => {
		await expect(downloadFileItemToTmp(makeFileItem({ decryptedMeta: null }))).rejects.toThrow("Missing decrypted metadata")
		expect(mockTransfersDownload).not.toHaveBeenCalled()
	})
})
