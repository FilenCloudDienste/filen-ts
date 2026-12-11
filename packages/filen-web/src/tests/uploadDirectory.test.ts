import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { Dir, File as SdkFile } from "@filen/sdk-rs"
import type { UploadName } from "@filen/shared"
import type { DriveItem } from "@/features/drive/lib/item"
import type { ErrorDTO } from "@/lib/sdk/errors"
import type { Transfer, TerminalStatus } from "@/features/transfers/store/useTransfersStore"

// Same mock boundary as upload.test.ts/createDirectory.test.ts/drive.test.ts: the real sdk
// client/query client modules touch a Vite `?worker` / an OPFS-backed persister, unresolvable under
// node vitest. Mocking `@/lib/sdk/client` and `@/queries/client` (not `@/queries/drive`,
// `@/features/drive/lib/upload`, or `@/features/drive/lib/createDirectory`) lets startDirectoryUpload's
// real defaultDirectoryUploadDeps wiring — driveListingQueryUpdate, runCreateDirectory, runUpload,
// defaultUploadDeps — run for real against those two mocked leaves.
const { createDirectory, uploadFile, getUserInfo, openTransferRun, releaseJob, cancelTransfer, uploadNames } = vi.hoisted(() => ({
	createDirectory: vi.fn<(parentUuid: string | null, name: string) => Promise<Dir>>(),
	uploadFile: vi.fn<(parentUuid: string | null, transferId: string, file: File, runId?: string) => Promise<SdkFile>>(),
	getUserInfo: vi.fn(),
	openTransferRun: vi.fn(),
	releaseJob: vi.fn(),
	cancelTransfer: vi.fn(),
	uploadNames: vi.fn<(names: string[]) => Promise<UploadName[]>>()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: { createDirectory, uploadFile, getUserInfo, openTransferRun, releaseJob, cancelTransfer, uploadNames, setProgressSink: vi.fn() }
}))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

// toastLoading returns a fixed id — startDirectoryUpload's own scanning-toast id — so assertions
// below can check it's the exact id later reused to dismiss/replace it, same as the real sonner
// contract (toast.loading returns the id you pass back into toast.dismiss/toast.error's own options).
const { toastSuccess, toastError, toastLoading, toastDismiss } = vi.hoisted(() => ({
	toastSuccess: vi.fn(),
	toastError: vi.fn(),
	toastLoading: vi.fn(() => "scan-toast-id"),
	toastDismiss: vi.fn()
}))

vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError, loading: toastLoading, dismiss: toastDismiss } }))

const { toastTransferStarted } = vi.hoisted(() => ({ toastTransferStarted: vi.fn() }))

vi.mock("@/features/transfers/lib/transferStartToast", () => ({ toastTransferStarted }))

import { useReminderStore } from "@/features/shell/store/useReminderStore"
import { queryClient as testQueryClient } from "@/queries/client"
import { driveListingQueryKey } from "@/features/drive/queries/drive"
import { ACCOUNT_QUERY_KEY, fetchAccount } from "@/queries/account"
import {
	collectDirectoryUploads,
	runDirectoryUpload,
	startDirectoryUpload,
	type RunDirectoryUploadDeps
} from "@/features/drive/lib/uploadDirectory"
import { useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import { uploadBatchControl } from "@/features/drive/lib/upload"
import { cancelTransfers } from "@/features/transfers/lib/control"
import { testUuid } from "@/tests/support/uuid"
import { testUserInfo } from "@/tests/support/userInfo"
import { fakeUploadNames } from "@/tests/support/uploadNames"

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

function mockDir(overrides: Partial<Dir> = {}): Dir {
	return {
		uuid: "11111111-1111-1111-1111-111111111111",
		parent: "22222222-2222-2222-2222-222222222222",
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name: "Documents" } },
		...overrides
	}
}

function mockSdkFile(overrides: Partial<SdkFile> = {}): SdkFile {
	return {
		uuid: testUuid("uploaded"),
		stableUUID: undefined,
		parent: testUuid("parent"),
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: {
			type: "decoded",
			data: { name: "file.txt", mime: "text/plain", modified: 1_700_000_000_000n, size: 1_024n, key: "key", version: 2 }
		},
		...overrides
	}
}

function sdkDto(kind: string): ErrorDTO {
	return { species: "sdk", kind, message: `${kind} message`, label: `${kind} label` }
}

function mockBrowserFile(name: string, size = 64): File {
	return new File([new Uint8Array(size)], name)
}

// A `webkitdirectory`-picked File — `webkitRelativePath` is readonly on the real DOM type, so it can
// only be stamped on after construction. `name` is derived from the relPath's own final segment,
// mirroring what a real picker hands back (a File's `.name` is always its own leaf name).
function mockRelFile(relPath: string, size = 64): File {
	const segments = relPath.split("/")
	const name = segments.at(-1) ?? relPath
	const file = mockBrowserFile(name, size)

	Object.defineProperty(file, "webkitRelativePath", { value: relPath })

	return file
}

// Structurally required by FileSystemEntry/FileSystemDirectoryEntry/FileSystemFileEntry but never
// read by uploadDirectory.ts's own walk (only name/isFile/isDirectory/createReader/file matter) —
// a permissive Record avoids constructing FileSystem's genuinely circular `root` shape for fields the
// code under test can't observe either way; each factory below casts once, at its own boundary.
function baseEntry(name: string, isDirectory: boolean): Record<string, unknown> {
	return {
		name,
		isDirectory,
		isFile: !isDirectory,
		fullPath: `/${name}`,
		filesystem: { name: "mock-fs", root: null },
		getParent: () => undefined
	}
}

function mockFileEntry(name: string, file: File): FileSystemFileEntry {
	return {
		...baseEntry(name, false),
		file: (successCallback: (file: File) => void) => {
			successCallback(file)
		}
	} as FileSystemFileEntry
}

// Delivers `entries` on the first readEntries call and an empty batch on every call after —
// satisfies the paginated "call until empty" contract for a directory small enough to read in one
// batch (the common case every non-pagination-focused test below uses).
function mockDirectoryReader(entries: FileSystemEntry[]): FileSystemDirectoryReader {
	let delivered = false

	return {
		readEntries: successCallback => {
			if (delivered) {
				successCallback([])
				return
			}

			delivered = true
			successCallback(entries)
		}
	}
}

// One batch per call, empty once `batches` is exhausted — used by the pagination-specific test to
// prove readAllEntries keeps calling readEntries rather than trusting a single batch.
function mockPaginatedReader(batches: FileSystemEntry[][]): FileSystemDirectoryReader {
	let index = 0

	return {
		readEntries: successCallback => {
			const batch = batches[index] ?? []
			index += 1
			successCallback(batch)
		}
	}
}

// A reader whose read fails outright — the DnD-walk analogue of a permission error enumerating a
// real directory; exercises startDirectoryUpload's own catch path around collectDirectoryUploads.
function mockFailingReader(): FileSystemDirectoryReader {
	return {
		readEntries: (_successCallback, errorCallback) => {
			errorCallback?.(new DOMException("denied", "NotReadableError"))
		}
	}
}

// A file entry whose snapshot fails — e.g. the file was removed between the drop and the walk.
function mockFailingFileEntry(name: string): FileSystemFileEntry {
	return {
		...baseEntry(name, false),
		file: (_successCallback: (file: File) => void, errorCallback?: (error: DOMException) => void) => {
			errorCallback?.(new DOMException("gone", "NotFoundError"))
		}
	} as FileSystemFileEntry
}

function mockDirEntry(name: string, reader: FileSystemDirectoryReader): FileSystemDirectoryEntry {
	return {
		...baseEntry(name, true),
		createReader: () => reader
	} as FileSystemDirectoryEntry
}

beforeEach(async () => {
	// A server read this page, as the boot's account query makes: the cached figures below count as recent.
	getUserInfo.mockResolvedValueOnce(testUserInfo({}))
	await fetchAccount()
	getUserInfo.mockClear()
	vi.clearAllMocks()
	uploadNames.mockImplementation(fakeUploadNames)
	testQueryClient.clear()
	useTransfersStore.setState({ transfers: [] })
	// A cached account with room to spare: the quota pre-flight passes without a read
	// (uploadQuota.test.ts covers the other branches).
	testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { storageUsed: 0n, maxStorage: 1n << 40n })
})

// ---------------------------------------------------------------------------
// collectDirectoryUploads
// ---------------------------------------------------------------------------

describe("collectDirectoryUploads — webkitdirectory FileList input", () => {
	it("derives each file's relPath and the unique ancestor dir set from webkitRelativePath", async () => {
		const files = [mockRelFile("myfolder/a.txt"), mockRelFile("myfolder/sub/b.txt"), mockRelFile("myfolder/sub/c.txt")]

		const result = await collectDirectoryUploads({ kind: "files", files })

		expect(new Set(result.dirs)).toEqual(new Set(["myfolder", "myfolder/sub"]))
		expect(result.files).toHaveLength(3)
		expect(result.files.map(f => f.relPath).sort()).toEqual(["myfolder/a.txt", "myfolder/sub/b.txt", "myfolder/sub/c.txt"])
	})

	it("includes every ancestor level, not just the immediate parent", async () => {
		const files = [mockRelFile("a/b/c/d.txt")]

		const result = await collectDirectoryUploads({ kind: "files", files })

		expect(new Set(result.dirs)).toEqual(new Set(["a", "a/b", "a/b/c"]))
	})

	it("produces no dirs for a flat set of top-level files", async () => {
		const files = [mockRelFile("a.txt"), mockRelFile("b.txt")]

		const result = await collectDirectoryUploads({ kind: "files", files })

		expect(result.dirs).toEqual([])
		expect(result.files.map(f => f.relPath)).toEqual(["a.txt", "b.txt"])
	})

	it("preserves the original File reference for each entry", async () => {
		const file = mockRelFile("myfolder/a.txt")

		const result = await collectDirectoryUploads({ kind: "files", files: [file] })

		expect(result.files[0]?.file).toBe(file)
	})
})

describe("collectDirectoryUploads — drag-and-drop FileSystemEntry input", () => {
	it("walks a nested directory tree, collecting files with their relPath and every directory including empty ones", async () => {
		const fileA = mockBrowserFile("a.txt")
		const fileB = mockBrowserFile("b.txt")
		const sub = mockDirEntry("sub", mockDirectoryReader([mockFileEntry("b.txt", fileB)]))
		const emptySub = mockDirEntry("emptysub", mockDirectoryReader([]))
		const root = mockDirEntry("myfolder", mockDirectoryReader([mockFileEntry("a.txt", fileA), sub, emptySub]))

		const result = await collectDirectoryUploads({ kind: "entries", entries: [root] })

		expect(new Set(result.dirs)).toEqual(new Set(["myfolder", "myfolder/sub", "myfolder/emptysub"]))
		expect(result.files.map(f => ({ relPath: f.relPath, file: f.file })).sort((x, y) => x.relPath.localeCompare(y.relPath))).toEqual([
			{ relPath: "myfolder/a.txt", file: fileA },
			{ relPath: "myfolder/sub/b.txt", file: fileB }
		])
	})

	it("handles a mix of top-level files and directories in one drop", async () => {
		const looseFile = mockBrowserFile("loose.txt")
		const nestedFile = mockBrowserFile("nested.txt")
		const dir = mockDirEntry("myfolder", mockDirectoryReader([mockFileEntry("nested.txt", nestedFile)]))

		const result = await collectDirectoryUploads({ kind: "entries", entries: [mockFileEntry("loose.txt", looseFile), dir] })

		expect(result.dirs).toEqual(["myfolder"])
		expect(result.files.map(f => f.relPath).sort()).toEqual(["loose.txt", "myfolder/nested.txt"])
	})

	it("paginates createReader().readEntries() until it returns an empty batch", async () => {
		const fileA = mockBrowserFile("a.txt")
		const fileB = mockBrowserFile("b.txt")
		const reader = mockPaginatedReader([[mockFileEntry("a.txt", fileA)], [mockFileEntry("b.txt", fileB)]])
		const root = mockDirEntry("myfolder", reader)

		const result = await collectDirectoryUploads({ kind: "entries", entries: [root] })

		expect(result.files.map(f => f.relPath).sort()).toEqual(["myfolder/a.txt", "myfolder/b.txt"])
	})

	it("records a totally empty top-level directory as a dir with no files", async () => {
		const root = mockDirEntry("emptyfolder", mockDirectoryReader([]))

		const result = await collectDirectoryUploads({ kind: "entries", entries: [root] })

		expect(result.dirs).toEqual(["emptyfolder"])
		expect(result.files).toEqual([])
	})
})

describe("collectDirectoryUploads — unreadable entries", () => {
	it("skips an unreadable file and an unreadable sub-directory, collecting everything else", async () => {
		const good = mockBrowserFile("good.txt")
		const nested = mockBrowserFile("nested.txt")
		const readable = mockDirEntry("ok", mockDirectoryReader([mockFileEntry("nested.txt", nested)]))
		const unreadable = mockDirEntry("locked", mockFailingReader())
		const root = mockDirEntry(
			"myfolder",
			mockDirectoryReader([mockFileEntry("good.txt", good), mockFailingFileEntry("gone.txt"), readable, unreadable])
		)

		const result = await collectDirectoryUploads({ kind: "entries", entries: [root] })

		// The unreadable directory is not recreated as an empty copy.
		expect(new Set(result.dirs)).toEqual(new Set(["myfolder", "myfolder/ok"]))
		expect(result.files.map(f => f.relPath).sort()).toEqual(["myfolder/good.txt", "myfolder/ok/nested.txt"])
		expect(result.skipped).toBe(2)
	})

	it("reports no skips for a webkitdirectory pick", async () => {
		const result = await collectDirectoryUploads({ kind: "files", files: [mockRelFile("a/b.txt")] })

		expect(result.skipped).toBe(0)
	})
})

// ---------------------------------------------------------------------------
// runDirectoryUpload — injected deps (mirrors createDirectory.test.ts/upload.test.ts's own
// injected-deps harness style): the REAL runCreateDirectory/runUpload run against mocked leaf calls.
// ---------------------------------------------------------------------------

describe("runDirectoryUpload (injected deps, real runCreateDirectory/runUpload)", () => {
	function makeHarness() {
		const create = vi.fn<(parentUuid: string | null, name: string) => Promise<Dir>>()
		const patchDirListing = vi.fn<(parentUuid: string | null, updater: (prev: DriveItem[]) => DriveItem[]) => void>()
		const upload = vi.fn<(parentUuid: string | null, transferId: string, file: File, runId?: string) => Promise<SdkFile>>()
		const add = vi.fn<(t: Omit<Transfer, "paused">) => void>()
		const settle = vi.fn<(id: string, status: TerminalStatus, error?: ErrorDTO) => void>()
		const remove = vi.fn<(id: string) => void>()
		const patchFileCreated = vi.fn<(parentUuid: string | null, item: DriveItem) => void>()
		const transform = vi.fn<(bytes: Uint8Array) => Promise<Blob>>().mockResolvedValue(new Blob([new Uint8Array([9])]))
		const readPreference = vi.fn<() => Promise<boolean>>().mockResolvedValue(false)

		const deps: RunDirectoryUploadDeps = {
			createDirectory: { createDirectory: create, patchListing: patchDirListing },
			upload: {
				upload,
				store: { add, startRunFile: vi.fn(), settleRunFile: vi.fn(), settle, setItem: vi.fn(), remove },
				patchCreated: patchFileCreated
			},
			heic: { convert: { transform }, readPreference }
		}

		return { deps, create, patchDirListing, upload, add, settle, patchFileCreated, transform, readPreference }
	}

	// createDirectory resolves a distinct uuid per leaf name — lets assertions confirm each file/dir
	// was routed to the uuid ITS OWN parent actually received, not just call counts.
	function resolveByName(h: ReturnType<typeof makeHarness>): void {
		h.create.mockImplementation((_parentUuid, name) =>
			Promise.resolve(mockDir({ uuid: testUuid(name), meta: { type: "decoded", data: { name } } }))
		)
	}

	it("is a no-op — no calls, no toast — when both dirs and files are empty", async () => {
		const h = makeHarness()

		await runDirectoryUpload(h.deps, { rootParentUuid: null, dirs: [], files: [] })

		expect(h.create).not.toHaveBeenCalled()
		expect(h.upload).not.toHaveBeenCalled()
		expect(toastSuccess).not.toHaveBeenCalled()
		expect(toastError).not.toHaveBeenCalled()
	})

	it("creates dirs parent-before-child and routes each file to its created parent's uuid", async () => {
		const h = makeHarness()
		resolveByName(h)
		h.upload.mockResolvedValue(mockSdkFile())

		await runDirectoryUpload(h.deps, {
			rootParentUuid: "root-uuid",
			dirs: ["a", "a/b"],
			files: [
				{ file: mockBrowserFile("x.txt"), relPath: "a/x.txt" },
				{ file: mockBrowserFile("y.txt"), relPath: "a/b/y.txt" }
			]
		})

		expect(h.create).toHaveBeenNthCalledWith(1, "root-uuid", "a")
		expect(h.create).toHaveBeenNthCalledWith(2, testUuid("a"), "b")
		// "a/x.txt"'s parent is "a" (created with basename "a", uuid testUuid("a")); "a/b/y.txt"'s
		// parent is "a/b" (created with basename "b", uuid testUuid("b")) — each file must land under
		// its OWN recreated parent, not just any created dir.
		expect(h.upload).toHaveBeenCalledWith(testUuid("a"), expect.any(String), expect.objectContaining({ name: "x.txt" }))
		expect(h.upload).toHaveBeenCalledWith(testUuid("b"), expect.any(String), expect.objectContaining({ name: "y.txt" }))
	})

	it("creates dirs in depth order even when the input array lists deeper paths first", async () => {
		const h = makeHarness()
		resolveByName(h)

		await runDirectoryUpload(h.deps, { rootParentUuid: null, dirs: ["a/b/c", "a", "a/b"], files: [] })

		expect(h.create.mock.calls.map(call => call[1])).toEqual(["a", "b", "c"])
	})

	it("skips a sub-directory's whole subtree — and every file under it — when its parent fails to create", async () => {
		const h = makeHarness()
		// Depth-ascending order processes exactly two dirs here: "a" (call 1) then "a/b" (call 2) —
		// "a/b/c" is never even attempted, since its parent "a/b" never resolves to a uuid.
		h.create.mockResolvedValueOnce(mockDir({ uuid: testUuid("a"), meta: { type: "decoded", data: { name: "a" } } }))
		h.create.mockRejectedValueOnce(sdkDto("DirCreateFileExists"))
		h.upload.mockResolvedValue(mockSdkFile())

		await runDirectoryUpload(h.deps, {
			rootParentUuid: "root-uuid",
			dirs: ["a", "a/b", "a/b/c"],
			files: [
				{ file: mockBrowserFile("under-a.txt"), relPath: "a/under-a.txt" },
				{ file: mockBrowserFile("under-b.txt"), relPath: "a/b/under-b.txt" },
				{ file: mockBrowserFile("under-c.txt"), relPath: "a/b/c/under-c.txt" }
			]
		})

		// "a" created, "b" attempted-and-failed, "c" never even attempted (its parent "a/b" never
		// resolved to a uuid).
		expect(h.create).toHaveBeenCalledTimes(2)
		expect(h.create.mock.calls.map(call => call[1])).toEqual(["a", "b"])

		// Only the file directly under the successfully-created "a" uploads; both files nested under
		// the failed "b" are skipped without ever calling upload.
		expect(h.upload).toHaveBeenCalledTimes(1)
		expect(h.upload).toHaveBeenCalledWith(testUuid("a"), expect.any(String), expect.objectContaining({ name: "under-a.txt" }))

		expect(toastError).toHaveBeenCalledTimes(1)
		expect(toastSuccess).not.toHaveBeenCalled()
	})

	it("records a failed file without blocking its sibling from uploading", async () => {
		const h = makeHarness()
		resolveByName(h)
		// The file fan-out (Promise.all(files.map(...))) invokes deps.upload synchronously in array
		// order before any of them settle, so "ok.txt" is call 1 and "bad.txt" is call 2 regardless of
		// which resolves/rejects first.
		h.upload.mockResolvedValueOnce(mockSdkFile())
		h.upload.mockRejectedValueOnce(sdkDto("UploadFailed"))

		await runDirectoryUpload(h.deps, {
			rootParentUuid: null,
			dirs: ["a"],
			files: [
				{ file: mockBrowserFile("ok.txt"), relPath: "a/ok.txt" },
				{ file: mockBrowserFile("bad.txt"), relPath: "a/bad.txt" }
			]
		})

		expect(h.upload).toHaveBeenCalledTimes(2)
		expect(h.settle).toHaveBeenCalledWith(expect.any(String), "done")
		expect(h.settle).toHaveBeenCalledWith(expect.any(String), "error", sdkDto("UploadFailed"))
		expect(toastError).toHaveBeenCalledTimes(1)
		expect(toastSuccess).not.toHaveBeenCalled()
	})

	it("creates an empty sub-directory (no files anywhere under it) and still toasts success", async () => {
		const h = makeHarness()
		resolveByName(h)

		await runDirectoryUpload(h.deps, { rootParentUuid: null, dirs: ["a", "a/empty"], files: [] })

		expect(h.create).toHaveBeenCalledTimes(2)
		expect(h.upload).not.toHaveBeenCalled()
		expect(toastSuccess).toHaveBeenCalledWith(expect.any(String))
		expect(toastError).not.toHaveBeenCalled()
	})

	it("fans file uploads out in parallel, not one at a time", async () => {
		const h = makeHarness()
		resolveByName(h)
		const callOrder: string[] = []
		const resolvers: (() => void)[] = []

		h.upload.mockImplementation(async (_parentUuid, _transferId, file) => {
			callOrder.push(`called:${file.name}`)
			await new Promise<void>(resolve => {
				resolvers.push(resolve)
			})
			callOrder.push(`resolved:${file.name}`)
			return mockSdkFile()
		})

		const promise = runDirectoryUpload(h.deps, {
			rootParentUuid: null,
			dirs: [],
			files: [
				{ file: mockBrowserFile("a.txt"), relPath: "a.txt" },
				{ file: mockBrowserFile("b.txt"), relPath: "b.txt" }
			]
		})

		// A macrotask turn rather than a fixed number of microtask ticks: the walk awaits its
		// convert-on-upload gate and each file's own conversion step before runUpload is reached.
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(callOrder).toEqual(["called:a.txt", "called:b.txt"])

		resolvers.forEach(resolve => {
			resolve()
		})
		await promise
	})

	it("uploads the CONVERTED file into its own recreated sub-directory when the preference is on", async () => {
		const h = makeHarness()
		resolveByName(h)
		h.readPreference.mockResolvedValue(true)
		h.upload.mockResolvedValue(mockSdkFile())

		await runDirectoryUpload(h.deps, {
			rootParentUuid: null,
			dirs: ["a"],
			files: [{ file: mockBrowserFile("photo.heic"), relPath: "a/photo.heic" }]
		})

		expect(h.transform).toHaveBeenCalledTimes(1)
		// The rename never touches relPath, so the converted file still resolves "a" as its parent.
		expect(h.upload).toHaveBeenCalledWith(testUuid("a"), expect.any(String), expect.objectContaining({ name: "photo.jpg" }))
	})

	it("reads the preference exactly once for a multi-file, multi-directory walk", async () => {
		const h = makeHarness()
		resolveByName(h)
		h.readPreference.mockResolvedValue(true)
		h.upload.mockResolvedValue(mockSdkFile())

		await runDirectoryUpload(h.deps, {
			rootParentUuid: null,
			dirs: ["a", "a/b"],
			files: [
				{ file: mockBrowserFile("one.heic"), relPath: "a/one.heic" },
				{ file: mockBrowserFile("two.heic"), relPath: "a/b/two.heic" },
				{ file: mockBrowserFile("three.txt"), relPath: "a/b/three.txt" }
			]
		})

		expect(h.readPreference).toHaveBeenCalledTimes(1)
		expect(h.transform).toHaveBeenCalledTimes(2)
	})

	it("never reads the preference for a walk with no HEIC/HEIF candidate", async () => {
		const h = makeHarness()
		resolveByName(h)
		h.upload.mockResolvedValue(mockSdkFile())

		await runDirectoryUpload(h.deps, {
			rootParentUuid: null,
			dirs: ["a"],
			files: [{ file: mockBrowserFile("x.txt"), relPath: "a/x.txt" }]
		})

		expect(h.readPreference).not.toHaveBeenCalled()
		expect(h.transform).not.toHaveBeenCalled()
	})

	it("never converts a file whose parent directory failed — the guard precedes the conversion", async () => {
		const h = makeHarness()
		h.readPreference.mockResolvedValue(true)
		h.create.mockRejectedValue(new Error("create failed"))
		h.upload.mockResolvedValue(mockSdkFile())

		await runDirectoryUpload(h.deps, {
			rootParentUuid: null,
			dirs: ["a"],
			files: [{ file: mockBrowserFile("photo.heic"), relPath: "a/photo.heic" }]
		})

		expect(h.transform).not.toHaveBeenCalled()
		expect(h.upload).not.toHaveBeenCalled()
	})
})

describe("runDirectoryUpload — concurrency, cancels, skips and sizes", () => {
	function makeHarness() {
		const create = vi.fn<(parentUuid: string | null, name: string) => Promise<Dir>>()
		const upload = vi.fn<(parentUuid: string | null, transferId: string, file: File, runId?: string) => Promise<SdkFile>>()
		const invalidateDirectorySizes = vi.fn<(parentUuid: string | null, created?: readonly string[]) => void>()
		const deps: RunDirectoryUploadDeps = {
			createDirectory: { createDirectory: create, patchListing: vi.fn() },
			upload: {
				upload,
				store: {
					add: vi.fn(),
					startRunFile: vi.fn(),
					settleRunFile: vi.fn(),
					settle: vi.fn(),
					setItem: vi.fn(),
					remove: vi.fn()
				},
				patchCreated: vi.fn(),
				invalidateDirectorySizes
			},
			heic: { convert: { transform: vi.fn() }, readPreference: vi.fn<() => Promise<boolean>>().mockResolvedValue(false) }
		}

		return { deps, create, upload, invalidateDirectorySizes }
	}

	function dirNamed(name: string): Dir {
		return mockDir({ uuid: testUuid(name), meta: { type: "decoded", data: { name } } })
	}

	it("creates sibling directories concurrently rather than one round trip at a time", async () => {
		const h = makeHarness()
		const pending: (() => void)[] = []

		h.create.mockImplementation(
			(_parentUuid, name) =>
				new Promise(resolve => {
					pending.push(() => {
						resolve(dirNamed(name))
					})
				})
		)

		const promise = runDirectoryUpload(h.deps, { rootParentUuid: null, dirs: ["a", "b", "c"], files: [] })

		await new Promise(resolve => setTimeout(resolve, 0))

		expect(h.create.mock.calls.map(call => call[1])).toEqual(["a", "b", "c"])

		pending.forEach(resolve => {
			resolve()
		})
		await promise
	})

	it("starts a file's upload once its own directory exists, before an unrelated directory finishes", async () => {
		const h = makeHarness()
		let releaseSlow: () => void = () => undefined

		h.create.mockImplementation((_parentUuid, name) =>
			name === "slow"
				? new Promise(resolve => {
						releaseSlow = () => {
							resolve(dirNamed(name))
						}
					})
				: Promise.resolve(dirNamed(name))
		)
		h.upload.mockResolvedValue(mockSdkFile())

		const promise = runDirectoryUpload(h.deps, {
			rootParentUuid: null,
			dirs: ["fast", "slow"],
			files: [{ file: mockBrowserFile("x.txt"), relPath: "fast/x.txt" }]
		})

		await vi.waitFor(() => {
			expect(h.upload).toHaveBeenCalledWith(testUuid("fast"), expect.any(String), expect.any(File))
		})

		releaseSlow()
		await promise

		expect(toastSuccess).toHaveBeenCalledTimes(1)
	})

	it("creates two directories differing only by case one after the other", async () => {
		const h = makeHarness()
		let releaseFirst: () => void = () => undefined

		h.create.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					releaseFirst = () => {
						resolve(dirNamed("Photos"))
					}
				})
		)
		// The backend matches the second name to the first directory.
		h.create.mockResolvedValueOnce(dirNamed("Photos"))

		const promise = runDirectoryUpload(h.deps, { rootParentUuid: null, dirs: ["Photos", "photos"], files: [] })

		await new Promise(resolve => setTimeout(resolve, 0))

		expect(h.create).toHaveBeenCalledTimes(1)

		releaseFirst()
		await promise

		expect(h.create).toHaveBeenCalledTimes(2)
	})

	it("shows no summary when every file was cancelled and there were no directories", async () => {
		const h = makeHarness()
		h.upload.mockRejectedValue(sdkDto("Cancelled"))

		await runDirectoryUpload(h.deps, {
			rootParentUuid: null,
			dirs: [],
			files: [
				{ file: mockBrowserFile("a.txt"), relPath: "a.txt" },
				{ file: mockBrowserFile("b.txt"), relPath: "b.txt" }
			]
		})

		expect(toastSuccess).not.toHaveBeenCalled()
		expect(toastError).not.toHaveBeenCalled()
	})

	it("never counts a cancelled file as uploaded", async () => {
		const h = makeHarness()
		h.create.mockImplementation((_parentUuid, name) => Promise.resolve(dirNamed(name)))
		h.upload.mockResolvedValueOnce(mockSdkFile()).mockRejectedValueOnce(sdkDto("Cancelled"))

		await runDirectoryUpload(h.deps, {
			rootParentUuid: null,
			dirs: ["a"],
			files: [
				{ file: mockBrowserFile("ok.txt"), relPath: "a/ok.txt" },
				{ file: mockBrowserFile("cancelled.txt"), relPath: "a/cancelled.txt" }
			]
		})

		// One directory plus one file.
		expect(toastSuccess).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("2"))
		expect(toastError).not.toHaveBeenCalled()
	})

	it("counts entries the walk skipped as failures", async () => {
		const h = makeHarness()
		h.upload.mockResolvedValue(mockSdkFile())

		await runDirectoryUpload(h.deps, {
			rootParentUuid: null,
			dirs: [],
			files: [{ file: mockBrowserFile("a.txt"), relPath: "a.txt" }],
			skipped: 1
		})

		expect(toastError).toHaveBeenCalledTimes(1)
		expect(toastSuccess).not.toHaveBeenCalled()
	})

	it("invalidates the target's and every created directory's size once, after the whole batch", async () => {
		const h = makeHarness()
		h.create.mockImplementation((_parentUuid, name) => Promise.resolve(dirNamed(name)))
		h.upload.mockResolvedValue(mockSdkFile())

		await runDirectoryUpload(h.deps, {
			rootParentUuid: "root-uuid",
			dirs: ["a", "a/b"],
			files: [
				{ file: mockBrowserFile("x.txt"), relPath: "a/x.txt" },
				{ file: mockBrowserFile("y.txt"), relPath: "a/b/y.txt" }
			]
		})

		expect(h.invalidateDirectorySizes).toHaveBeenCalledTimes(1)

		const [target, created] = h.invalidateDirectorySizes.mock.calls[0] ?? []

		expect(target).toBe("root-uuid")
		expect(new Set(created)).toEqual(new Set([testUuid("a"), testUuid("b")]))
	})
})

// ---------------------------------------------------------------------------
// startDirectoryUpload — real defaultDirectoryUploadDeps wiring against the mocked sdk client/query
// client/sonner declared at the top of this file (mirrors upload.test.ts's own startUploads block).
// ---------------------------------------------------------------------------

describe("startDirectoryUpload (real wiring)", () => {
	it("collects a picked directory and uploads it end-to-end, patching the drive listing and the transfers store", async () => {
		createDirectory.mockImplementation((_parentUuid, name) =>
			Promise.resolve(mockDir({ uuid: testUuid(name), meta: { type: "decoded", data: { name } } }))
		)
		uploadFile.mockImplementation((_parentUuid, _transferId, file) =>
			Promise.resolve(
				mockSdkFile({
					uuid: testUuid(file.name),
					meta: {
						type: "decoded",
						data: { name: file.name, mime: "text/plain", modified: 1_700_000_000_000n, size: 64n, key: "key", version: 2 }
					}
				})
			)
		)

		const files = [mockRelFile("myfolder/a.txt"), mockRelFile("myfolder/sub/b.txt")]

		// The root listing is the one on screen; the directories the upload creates below it are not.
		testQueryClient.setQueryData<DriveItem[]>(driveListingQueryKey({ variant: "drive", uuid: null }), [])

		await startDirectoryUpload({ kind: "files", files }, null)

		expect(getUserInfo).not.toHaveBeenCalled()
		expect(createDirectory).toHaveBeenCalledTimes(2)
		expect(uploadFile).toHaveBeenCalledTimes(2)
		expect(toastSuccess).toHaveBeenCalledWith(expect.any(String))

		// The scanning toast shows for the tree-walk phase, then turns into the upload-started toast in
		// place (not left hanging, not a second toast) once the walk resolves.
		expect(toastLoading).toHaveBeenCalledWith(expect.any(String))
		expect(toastTransferStarted).toHaveBeenCalledExactlyOnceWith(
			{ direction: "upload", name: "myfolder", count: 1, noun: "items" },
			"scan-toast-id"
		)

		// One row for the picked directory, which its files moved: they have none of their own.
		const transfers = useTransfersStore.getState().transfers
		expect(transfers).toHaveLength(1)
		expect(transfers[0]).toMatchObject({ name: "myfolder", status: "done", size: 128, bytesTransferred: 128 })
		expect(transfers[0]?.item?.data.uuid).toBe(testUuid("myfolder"))
		// Both files shared the run's stop and pause.
		expect(uploadFile.mock.calls.map(call => call[3])).toEqual([transfers[0]?.id, transfers[0]?.id])

		// The top-level directory landed in the root listing's own cache — driveListingQueryUpdate
		// patches synchronously, no refetch needed (per createDirectory.ts/upload.ts's own contract).
		const rootListing = testQueryClient.getQueryData<DriveItem[]>(driveListingQueryKey({ variant: "drive", uuid: null }))
		expect(rootListing?.some(item => item.data.uuid === testUuid("myfolder"))).toBe(true)
		// No listing is created for the directories the upload made and nobody has opened.
		expect(testQueryClient.getQueryData(driveListingQueryKey({ variant: "drive", uuid: testUuid("myfolder") }))).toBeUndefined()
		expect(testQueryClient.getQueryData(driveListingQueryKey({ variant: "drive", uuid: testUuid("sub") }))).toBeUndefined()
	})

	it("toasts a generic error and calls neither createDirectory nor uploadFile when the tree walk itself fails", async () => {
		const badDir = mockDirEntry("bad", mockFailingReader())

		await startDirectoryUpload({ kind: "entries", entries: [badDir] }, null)

		expect(createDirectory).not.toHaveBeenCalled()
		expect(uploadFile).not.toHaveBeenCalled()
		// The error toast replaces the scanning toast in place (same id) rather than popping a
		// second, separate toast, and the scanning toast is never separately dismissed on this path.
		expect(toastError).toHaveBeenCalledWith(expect.any(String), { id: "scan-toast-id" })
		expect(toastDismiss).not.toHaveBeenCalled()
		expect(toastSuccess).not.toHaveBeenCalled()
	})

	it("uploads the readable rest of a dropped tree and reports the unreadable entry as a failure", async () => {
		createDirectory.mockImplementation((_parentUuid, name) =>
			Promise.resolve(mockDir({ uuid: testUuid(name), meta: { type: "decoded", data: { name } } }))
		)
		uploadFile.mockResolvedValue(mockSdkFile())

		const root = mockDirEntry(
			"myfolder",
			mockDirectoryReader([mockFileEntry("a.txt", mockBrowserFile("a.txt")), mockFailingFileEntry("gone.txt")])
		)

		await startDirectoryUpload({ kind: "entries", entries: [root] }, null)

		expect(createDirectory).toHaveBeenCalledTimes(1)
		expect(uploadFile).toHaveBeenCalledTimes(1)
		expect(toastTransferStarted).toHaveBeenCalledExactlyOnceWith(
			{ direction: "upload", name: "myfolder", count: 1, noun: "items" },
			"scan-toast-id"
		)
		expect(toastError).toHaveBeenCalledExactlyOnceWith(expect.any(String))
		expect(toastSuccess).not.toHaveBeenCalled()
	})

	// A scanning spinner/indicator at the fire-and-forget call sites (uploadMenu.tsx/
	// uploadDropzone.tsx both just `void startDirectoryUpload(...)`, with no transfer row yet to show
	// progress on): a loading toast fires the instant the walk starts, before the tree walk even
	// resolves.
	it("shows a scanning toast immediately", async () => {
		const badDir = mockDirEntry("bad", mockFailingReader())

		await startDirectoryUpload({ kind: "entries", entries: [badDir] }, null)

		expect(toastLoading).toHaveBeenCalledTimes(1)
		expect(toastLoading).toHaveBeenCalledWith(expect.any(String))
	})
})

// The runs the target listing shows (pendingUploads.logic.ts): one per top-level directory, one for the
// files picked beside them, each cancellable before its files start.
describe("runDirectoryUpload — listing runs", () => {
	function makeHarness() {
		const create = vi.fn<(parentUuid: string | null, name: string) => Promise<Dir>>()
		const upload = vi.fn<(parentUuid: string | null, transferId: string, file: File, runId?: string) => Promise<SdkFile>>()
		const deps: RunDirectoryUploadDeps = {
			createDirectory: { createDirectory: create, patchListing: vi.fn() },
			upload: { upload, store: useTransfersStore.getState(), patchCreated: vi.fn() },
			heic: { convert: { transform: vi.fn() }, readPreference: vi.fn<() => Promise<boolean>>().mockResolvedValue(false) },
			batches: uploadBatchControl
		}

		create.mockImplementation((_parentUuid, name) =>
			Promise.resolve(mockDir({ uuid: testUuid(name), meta: { type: "decoded", data: { name } } }))
		)

		return { deps, create, upload }
	}

	beforeEach(() => {
		useTransfersStore.setState({ transfers: [], uploadBatches: {}, batchSpeedSamples: {} })
	})

	it("tags every file with its top-level directory's run, and the top-level files with a plain run, all keyed to the target", async () => {
		const h = makeHarness()
		const seen: Record<string, { directoryName?: string; parentUuid: string | null; running: boolean } | undefined> = {}

		h.upload.mockImplementation((_parentUuid, transferId, file, runId) => {
			// A directory run's file has no row: it names its run instead.
			const batchId = runId ?? useTransfersStore.getState().transfers.find(candidate => candidate.id === transferId)?.batch?.id
			const batch = batchId === undefined ? undefined : useTransfersStore.getState().uploadBatches[batchId]

			seen[file.name] =
				batch === undefined
					? undefined
					: {
							...(batch.ref.directoryName !== undefined ? { directoryName: batch.ref.directoryName } : {}),
							parentUuid: batch.ref.parentUuid,
							running: batch.running
						}

			return Promise.resolve(mockSdkFile())
		})

		await runDirectoryUpload(h.deps, {
			rootParentUuid: "target",
			dirs: ["a", "a/sub", "b"],
			files: [
				{ file: mockBrowserFile("x.txt"), relPath: "a/x.txt" },
				{ file: mockBrowserFile("y.txt"), relPath: "a/sub/y.txt" },
				{ file: mockBrowserFile("z.txt"), relPath: "b/z.txt" },
				{ file: mockBrowserFile("top.txt"), relPath: "top.txt" }
			]
		})

		expect(seen).toEqual({
			"x.txt": { directoryName: "a", parentUuid: "target", running: true },
			"y.txt": { directoryName: "a", parentUuid: "target", running: true },
			"z.txt": { directoryName: "b", parentUuid: "target", running: true },
			"top.txt": { parentUuid: "target", running: true }
		})
		// Every run ended clean, so none is left behind.
		expect(useTransfersStore.getState().uploadBatches).toEqual({})
	})

	it("stops a run the server refused for storage, keeping its files that did not upload as errors, and reacts once", async () => {
		const h = makeHarness()
		const cancel = vi.fn<(id: string) => void>()
		const onStorageRefusal = vi.fn<() => void>()
		const refusal = sdkDto("MaxStorageReached")
		const waiting: ((dto: ErrorDTO) => void)[] = []

		h.upload.mockImplementation((_parentUuid, _transferId, file) => {
			if (file.name === "big.bin") {
				return new Promise((_resolve, reject) => {
					setTimeout(() => {
						// The worker boundary's error shape: an Error carrying the DTO.
						reject(Object.assign(new Error(refusal.message), { dto: refusal }))
					}, 0)
				})
			}

			return new Promise((_resolve, reject) => {
				waiting.push(reject)
			})
		})
		cancel.mockImplementation(() => {
			for (const reject of waiting) {
				reject(sdkDto("Cancelled"))
			}
		})

		await runDirectoryUpload(
			{ ...h.deps, upload: { ...h.deps.upload, cancel }, onStorageRefusal },
			{
				rootParentUuid: "target",
				dirs: ["a"],
				files: [
					{ file: mockBrowserFile("big.bin"), relPath: "a/big.bin" },
					{ file: mockBrowserFile("x.txt"), relPath: "a/x.txt" }
				]
			}
		)

		// One cancel for the run (its files share its controls), one reaction for the run.
		expect(cancel).toHaveBeenCalledOnce()
		expect(onStorageRefusal).toHaveBeenCalledOnce()

		const failed = useTransfersStore.getState().transfers.filter(transfer => transfer.status === "error")

		expect(failed.map(transfer => transfer.name).sort()).toEqual(["a/big.bin", "a/x.txt"])
		expect(failed.every(transfer => transfer.error?.kind === "MaxStorageReached")).toBe(true)
	})

	it("keeps a directory's run as failed, with the error, when a sub-directory under it could not be created", async () => {
		const h = makeHarness()

		// "a" first, then "sub" under it.
		h.create.mockResolvedValueOnce(mockDir({ uuid: testUuid("a") })).mockRejectedValueOnce(sdkDto("Timeout"))
		h.upload.mockResolvedValue(mockSdkFile())

		await runDirectoryUpload(h.deps, {
			rootParentUuid: "target",
			dirs: ["a", "a/sub"],
			files: [{ file: mockBrowserFile("y.txt"), relPath: "a/sub/y.txt" }]
		})

		const runs = Object.values(useTransfersStore.getState().uploadBatches)

		expect(runs).toHaveLength(1)
		expect(runs[0]).toMatchObject({ ref: { directoryName: "a" }, running: false, failed: 2, error: { kind: "Timeout" } })
	})

	it("starts nothing more once its run is cancelled, counting nothing as failed", async () => {
		const h = makeHarness()
		let releaseCreate: () => void = () => undefined

		h.create.mockImplementation(
			(_parentUuid, name) =>
				new Promise(resolve => {
					releaseCreate = () => {
						resolve(mockDir({ uuid: testUuid(name), meta: { type: "decoded", data: { name } } }))
					}
				})
		)

		const promise = runDirectoryUpload(h.deps, {
			rootParentUuid: "target",
			dirs: ["a"],
			files: [{ file: mockBrowserFile("x.txt"), relPath: "a/x.txt" }]
		})

		await new Promise(resolve => setTimeout(resolve, 0))

		const [run] = Object.keys(useTransfersStore.getState().uploadBatches)

		useTransfersStore.getState().cancelUploadBatches(new Set([run ?? ""]))
		releaseCreate()
		await promise

		expect(h.upload).not.toHaveBeenCalled()
		expect(useTransfersStore.getState().uploadBatches).toEqual({})
		expect(toastError).not.toHaveBeenCalled()
	})
})

// A drop's top-level directories are rows from the drop on, scanning while their trees are walked; each is
// ONE row, which its files move, and only a file that fails gets a row of its own.
describe("startDirectoryUpload — a drop's directory rows", () => {
	// A directory whose listing comes back only once `release` is called.
	function deferredDirEntry(name: string, entries: FileSystemEntry[]): { entry: FileSystemDirectoryEntry; release: () => void } {
		let deliver: () => void = () => undefined
		let delivered = false

		const reader: FileSystemDirectoryReader = {
			readEntries: successCallback => {
				if (delivered) {
					successCallback([])

					return
				}

				deliver = () => {
					delivered = true
					successCallback(entries)
				}
			}
		}

		return {
			entry: mockDirEntry(name, reader),
			release: () => {
				deliver()
			}
		}
	}

	beforeEach(() => {
		useTransfersStore.setState({ transfers: [], uploadBatches: {}, batchSpeedSamples: {}, rowSpeedSamples: {} })
		createDirectory.mockImplementation((_parentUuid, name) =>
			Promise.resolve(mockDir({ uuid: testUuid(name), meta: { type: "decoded", data: { name } } }))
		)
		uploadFile.mockResolvedValue(mockSdkFile())
	})

	it("shows a scanning row at once, counting what the walk finds, and creates nothing before the walk ends", async () => {
		const { entry, release } = deferredDirEntry("photos", [
			mockFileEntry("a.jpg", mockBrowserFile("a.jpg", 100)),
			mockFileEntry("b.jpg", mockBrowserFile("b.jpg", 50))
		])

		const upload = startDirectoryUpload({ kind: "entries", entries: [entry] }, null)

		expect(useTransfersStore.getState().transfers).toMatchObject([{ name: "photos", status: "uploading", size: 0 }])
		expect(Object.values(useTransfersStore.getState().uploadBatches)).toMatchObject([{ scanning: true, files: 0 }])

		release()
		await upload

		expect(createDirectory).toHaveBeenCalledTimes(1)
		expect(uploadFile).toHaveBeenCalledTimes(2)
		expect(useTransfersStore.getState().transfers).toMatchObject([{ name: "photos", status: "done", size: 150 }])
	})

	it("removes the scanning row when the quota blocks the upload, creating nothing", async () => {
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { storageUsed: 0n, maxStorage: 10n })
		// The pre-flight re-reads a cached account that does not fit before it blocks.
		getUserInfo.mockResolvedValue(testUserInfo({ storageUsed: 0n, maxStorage: 10n }))

		const root = mockDirEntry("photos", mockDirectoryReader([mockFileEntry("a.jpg", mockBrowserFile("a.jpg", 100))]))

		await startDirectoryUpload({ kind: "entries", entries: [root] }, null)

		expect(createDirectory).not.toHaveBeenCalled()
		expect(uploadFile).not.toHaveBeenCalled()
		expect(useTransfersStore.getState().transfers).toEqual([])
		expect(useTransfersStore.getState().uploadBatches).toEqual({})
		expect(toastDismiss).toHaveBeenCalledWith("scan-toast-id")
		expect(useReminderStore.getState().storageFullRequested).toBe(true)
		useReminderStore.getState().closeStorageFull()
	})

	it("removes the scanning row when the walk fails", async () => {
		await startDirectoryUpload({ kind: "entries", entries: [mockDirEntry("bad", mockFailingReader())] }, null)

		expect(useTransfersStore.getState().transfers).toEqual([])
		expect(useTransfersStore.getState().uploadBatches).toEqual({})
	})

	it("uploads nothing of a directory cancelled while it was walked, its row gone at once", async () => {
		const { entry, release } = deferredDirEntry("photos", [mockFileEntry("a.jpg", mockBrowserFile("a.jpg", 100))])

		const upload = startDirectoryUpload({ kind: "entries", entries: [entry] }, null)
		const [runId] = Object.keys(useTransfersStore.getState().uploadBatches)

		cancelTransfers([runId ?? ""])

		expect(useTransfersStore.getState().transfers).toEqual([])

		release()
		await upload

		expect(createDirectory).not.toHaveBeenCalled()
		expect(uploadFile).not.toHaveBeenCalled()
		expect(useTransfersStore.getState().uploadBatches).toEqual({})
		expect(toastSuccess).not.toHaveBeenCalled()
	})

	it("ends a run with a failed file as completed with errors, the failed file with a row of its own", async () => {
		uploadFile.mockReset()
		uploadFile.mockResolvedValueOnce(mockSdkFile()).mockRejectedValueOnce(sdkDto("UploadFailed"))

		const root = mockDirEntry(
			"photos",
			mockDirectoryReader([
				mockFileEntry("a.jpg", mockBrowserFile("a.jpg", 100)),
				mockFileEntry("b.jpg", mockBrowserFile("b.jpg", 50))
			])
		)

		await startDirectoryUpload({ kind: "entries", entries: [root] }, null)

		const [run, failed] = useTransfersStore.getState().transfers

		expect(useTransfersStore.getState().transfers).toHaveLength(2)
		expect(run).toMatchObject({ name: "photos", status: "completedWithErrors", failedItems: 1, size: 100, bytesTransferred: 100 })
		expect(failed).toMatchObject({ name: "photos/b.jpg", status: "error", size: 50, error: { kind: "UploadFailed" } })
		// The listing keeps the failed run until it is dismissed.
		expect(Object.values(useTransfersStore.getState().uploadBatches)).toMatchObject([{ running: false, failed: 1 }])
	})
})

describe("runDirectoryUpload — listing patches", () => {
	it("holds the directory creates' listing patches in one batch until the tree exists", async () => {
		const create = vi.fn<(parentUuid: string | null, name: string) => Promise<Dir>>((_parentUuid, name) =>
			Promise.resolve(mockDir({ uuid: testUuid(name), meta: { type: "decoded", data: { name } } }))
		)
		const patchListing = vi.fn()
		let batched = 0
		async function batchPatches<T>(run: () => Promise<T>): Promise<T> {
			batched++

			const result = await run()

			// Every directory patched inside the batch.
			expect(patchListing).toHaveBeenCalledTimes(2)

			return result
		}

		await runDirectoryUpload(
			{
				createDirectory: { createDirectory: create, patchListing },
				upload: {
					upload: vi.fn(),
					store: useTransfersStore.getState(),
					patchCreated: vi.fn()
				},
				heic: { convert: { transform: vi.fn() }, readPreference: vi.fn<() => Promise<boolean>>().mockResolvedValue(false) },
				batchPatches
			},
			{ rootParentUuid: null, dirs: ["a", "a/b"], files: [] }
		)

		expect(batched).toBe(1)
	})
})

describe("collectDirectoryUploads — a stopped run's tree", () => {
	it("reads no further into a top-level directory once its run is stopped, letting go of what it read", async () => {
		const stoppedNames = new Set<string>()
		const heard: string[] = []
		const inner = mockDirEntry("deep", mockDirectoryReader([mockFileEntry("never.txt", mockBrowserFile("never.txt"))]))
		const stopped = mockDirEntry("a", mockDirectoryReader([mockFileEntry("first.txt", mockBrowserFile("first.txt")), inner]))
		const kept = mockDirEntry("b", mockDirectoryReader([mockFileEntry("kept.txt", mockBrowserFile("kept.txt"))]))

		const result = await collectDirectoryUploads(
			{ kind: "entries", entries: [stopped, kept] },
			{
				onFile: relPath => {
					heard.push(relPath)

					// The first file of "a" read, its run is stopped.
					if (relPath === "a/first.txt") {
						stoppedNames.add("a")
					}
				},
				isCancelled: topLevel => stoppedNames.has(topLevel)
			}
		)

		expect(result.files.map(entry => entry.relPath)).toEqual(["b/kept.txt"])
		expect(heard).not.toContain("a/deep/never.txt")
		expect(result.dirs).not.toContain("a/deep")
	})
})

describe("directory upload — names the SDK refuses and the OS's junk", () => {
	function dirNamed(name: string): Dir {
		return mockDir({ uuid: testUuid(name), meta: { type: "decoded", data: { name } } })
	}

	function makeHarness() {
		const create = vi.fn<(parentUuid: string | null, name: string) => Promise<Dir>>()
		const upload = vi.fn<(parentUuid: string | null, transferId: string, file: File, runId?: string) => Promise<SdkFile>>()
		const fail = vi.fn<(id: string, count: number, error?: ErrorDTO, skippedBytes?: number) => void>()
		const deps: RunDirectoryUploadDeps = {
			createDirectory: { createDirectory: create, patchListing: vi.fn() },
			upload: { upload, store: useTransfersStore.getState(), patchCreated: vi.fn() },
			heic: { convert: { transform: vi.fn() }, readPreference: vi.fn<() => Promise<boolean>>().mockResolvedValue(false) },
			batches: { ...uploadBatchControl, fail }
		}

		create.mockImplementation((_parentUuid, name) => Promise.resolve(dirNamed(name)))
		upload.mockResolvedValue(mockSdkFile())

		return { deps, create, upload, fail }
	}

	beforeEach(() => {
		useTransfersStore.setState({ transfers: [], uploadBatches: {}, batchSpeedSamples: {} })
	})

	it("leaves Icon\\r out of a picked directory without counting it", async () => {
		const result = await collectDirectoryUploads({ kind: "files", files: [mockRelFile("pics/Icon\r"), mockRelFile("pics/a.jpg")] })

		expect(result.files.map(entry => entry.relPath)).toEqual(["pics/a.jpg"])
		expect(result.dirs).toEqual(["pics"])
		expect(result.skipped).toBe(0)
	})

	it("leaves Icon\\r out of a dropped directory without counting it", async () => {
		const root = mockDirEntry(
			"pics",
			mockDirectoryReader([mockFileEntry("Icon\r", mockBrowserFile("Icon\r")), mockFileEntry("a.jpg", mockBrowserFile("a.jpg"))])
		)

		const result = await collectDirectoryUploads({
			kind: "entries",
			entries: [root, mockFileEntry("Icon\r", mockBrowserFile("Icon\r"))]
		})

		expect(result.files.map(entry => entry.relPath)).toEqual(["pics/a.jpg"])
		expect(result.skipped).toBe(0)
	})

	it("creates and uploads under the encoded names, keeping the local paths", async () => {
		const h = makeHarness()

		await runDirectoryUpload(h.deps, {
			rootParentUuid: "target",
			dirs: ["a:b", "a:b/c?"],
			files: [{ file: mockBrowserFile("x:y.txt"), relPath: "a:b/c?/x:y.txt" }],
			remoteNames: new Map([
				["a:b", "a：b"],
				["c?", "c？"],
				["x:y.txt", "x：y.txt"]
			])
		})

		expect(h.create.mock.calls.map(call => call[1])).toEqual(["a：b", "c？"])
		expect(h.upload).toHaveBeenCalledExactlyOnceWith(
			testUuid("c？"),
			expect.any(String),
			expect.objectContaining({ name: "x：y.txt" }),
			expect.any(String)
		)
		expect(h.fail).not.toHaveBeenCalled()
	})

	it("claims a directory's encoded name, so a local name equal to it waits for its create", async () => {
		const h = makeHarness()
		let releaseFirst: () => void = () => undefined

		h.create.mockImplementationOnce(
			(_parentUuid, name) =>
				new Promise(resolve => {
					releaseFirst = () => {
						resolve(dirNamed(name))
					}
				})
		)

		const promise = runDirectoryUpload(h.deps, {
			rootParentUuid: null,
			dirs: ["x:y", "x：y"],
			files: [],
			remoteNames: new Map([["x:y", "x：y"]])
		})

		await new Promise(resolve => setTimeout(resolve, 0))

		expect(h.create).toHaveBeenCalledExactlyOnceWith(null, "x：y")

		releaseFirst()
		await promise

		expect(h.create.mock.calls.map(call => call[1])).toEqual(["x：y", "x：y"])
	})

	it("fails everything under a directory that could not be created with that directory's reason", async () => {
		const h = makeHarness()
		h.create.mockResolvedValueOnce(dirNamed("a")).mockRejectedValueOnce(sdkDto("InvalidName"))

		await runDirectoryUpload(h.deps, {
			rootParentUuid: "target",
			dirs: ["a", "a/bad", "a/bad/deep"],
			files: [{ file: mockBrowserFile("f.txt", 10), relPath: "a/bad/deep/f.txt" }]
		})

		expect(h.fail).toHaveBeenCalledTimes(3)
		expect(h.fail.mock.calls.every(call => call[2]?.kind === "InvalidName")).toBe(true)
	})

	it("drops a directory whose junk is left out and whose names are encoded, end to end", async () => {
		createDirectory.mockImplementation((_parentUuid, name) => Promise.resolve(dirNamed(name)))
		uploadFile.mockResolvedValue(mockSdkFile())

		const root = mockDirEntry(
			"a:b",
			mockDirectoryReader([mockFileEntry("Icon\r", mockBrowserFile("Icon\r")), mockFileEntry("c:d.txt", mockBrowserFile("c:d.txt"))])
		)

		await startDirectoryUpload({ kind: "entries", entries: [root] }, null)

		expect(createDirectory).toHaveBeenCalledExactlyOnceWith(null, "a：b")
		// Each name is resolved once: the top level's with the plan, the rest after the walk.
		expect(uploadNames.mock.calls).toEqual([[["a:b"]], [["c:d.txt"]]])
		expect(uploadFile).toHaveBeenCalledExactlyOnceWith(
			testUuid("a：b"),
			expect.any(String),
			expect.objectContaining({ name: "c：d.txt" }),
			expect.any(String)
		)
		expect(toastSuccess).toHaveBeenCalledOnce()
		expect(toastError).not.toHaveBeenCalled()
		expect(useTransfersStore.getState().transfers).toEqual([expect.objectContaining({ name: "a:b", status: "done", size: 64 })])
	})
})
