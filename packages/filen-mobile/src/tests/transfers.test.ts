import { vi, describe, it, expect, beforeEach } from "vitest"

const {
	MockPauseSignal,
	createdPauseSignalInstances,
	mockUploadFile,
	mockUploadDirRecursively,
	mockDownloadFileToPath,
	mockDownloadDirRecursively,
	mockSetTransfers,
	mockAddFinishedTransfer,
	mockDriveItemsQueryUpdate,
	mockEnqueueUpload,
	mockGetSdkClients,
	mockTransfersState,
	mockCreateCompositePauseSignal,
	mockCreateCompositeAbortSignal,
	mockWrapAbortSignalForSdk,
	mockUnwrapDirMeta,
	mockUnwrapFileMeta,
	mockUnwrapParentUuid,
	mockFileCacheHas,
	mockFileCacheGet
} = vi.hoisted(() => {
	const mockUploadFile = vi.fn().mockResolvedValue({
		uuid: "uploaded-file-uuid",
		parent: { tag: "Uuid", inner: ["parent-uuid"] },
		canMakeThumbnail: true
	})

	const mockUploadDirRecursively = vi.fn().mockResolvedValue(undefined)
	const mockDownloadFileToPath = vi.fn().mockResolvedValue(undefined)
	const mockDownloadDirRecursively = vi.fn().mockResolvedValue(undefined)

	const state = { transfers: [] as unknown[] }

	const mockSetTransfers = vi.fn((fn: unknown) => {
		if (typeof fn === "function") {
			state.transfers = (fn as (prev: unknown[]) => unknown[])(state.transfers)
		} else {
			state.transfers = fn as unknown[]
		}
	})

	const mockGetSdkClients = vi.fn().mockResolvedValue({
		authedSdkClient: {
			uploadFile: mockUploadFile,
			uploadDirRecursively: mockUploadDirRecursively,
			downloadFileToPath: mockDownloadFileToPath,
			downloadDirRecursively: mockDownloadDirRecursively
		}
	})

	const mockAddFinishedTransfer = vi.fn()

	const mockDriveItemsQueryUpdate = vi.fn()

	const mockEnqueueUpload = vi.fn()

	// Tracks every MockPauseSignal instance created via `new PauseSignal()` in the source.
	// Plain array — not a vi.fn() — so vi.clearAllMocks() does not clear it.
	const createdPauseSignalInstances: InstanceType<typeof MockPauseSignal>[] = []

	class MockPauseSignal {
		private _paused = false
		private _listeners = new Map<string, Set<() => void>>()

		constructor() {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			createdPauseSignalInstances.push(this as any)
		}

		pause() {
			this._paused = true
			this._listeners.get("pause")?.forEach(fn => fn())
		}

		resume() {
			this._paused = false
			this._listeners.get("resume")?.forEach(fn => fn())
		}

		isPaused() {
			return this._paused
		}

		getSignal() {
			return {}
		}

		addEventListener(event: string, fn: () => void) {
			if (!this._listeners.has(event)) {
				this._listeners.set(event, new Set())
			}

			const set = this._listeners.get(event) as Set<() => void>

			set.add(fn)

			return { remove: () => set.delete(fn) }
		}

		removeEventListener(event: string, fn: () => void) {
			this._listeners.get(event)?.delete(fn)
		}

		removeAllListeners() {
			this._listeners.clear()
		}

		dispose = vi.fn(() => {
			this._listeners.clear()
		})
	}

	const mockCreateCompositePauseSignal = vi.fn((..._signals: unknown[]) => Object.assign(new MockPauseSignal(), { dispose: vi.fn() }))

	const mockCreateCompositeAbortSignal = vi.fn((...signals: AbortSignal[]) => {
		const controller = new AbortController()

		for (const s of signals) {
			if (s.aborted) {
				controller.abort()

				return Object.assign(controller.signal, { dispose: vi.fn() })
			}

			s.addEventListener("abort", () => controller.abort(), { once: true })
		}

		return Object.assign(controller.signal, { dispose: vi.fn() })
	})

	// Returns a fresh wrapped ManagedAbortSignal stand-in per call, each carrying its own uniffiDestroy
	// spy so tests can assert the SDK handle is released (matching the real uniffi binding's reclaim path).
	const mockWrapAbortSignalForSdk = vi.fn(() => ({ uniffiDestroy: vi.fn() }))

	const mockUnwrapDirMeta = vi.fn()
	const mockUnwrapFileMeta = vi.fn()
	const mockUnwrapParentUuid = vi.fn()
	const mockFileCacheHas = vi.fn().mockResolvedValue(false)
	const mockFileCacheGet = vi.fn()

	return {
		MockPauseSignal,
		createdPauseSignalInstances,
		mockUploadFile,
		mockUploadDirRecursively,
		mockDownloadFileToPath,
		mockDownloadDirRecursively,
		mockSetTransfers,
		mockAddFinishedTransfer,
		mockDriveItemsQueryUpdate,
		mockEnqueueUpload,
		mockGetSdkClients,
		mockTransfersState: state,
		mockCreateCompositePauseSignal,
		mockCreateCompositeAbortSignal,
		mockWrapAbortSignalForSdk,
		mockUnwrapDirMeta,
		mockUnwrapFileMeta,
		mockUnwrapParentUuid,
		mockFileCacheHas,
		mockFileCacheGet
	}
})

const { mockMarkDirectorySizesStale, mockAddAccountStorageUsed } = vi.hoisted(() => ({
	mockMarkDirectorySizesStale: vi.fn(),
	mockAddAccountStorageUsed: vi.fn()
}))

vi.mock("@/features/drive/queries/useDirectorySize.query", () => ({
	markDirectorySizesStale: mockMarkDirectorySizesStale
}))

vi.mock("@/queries/useAccount.query", () => ({
	addAccountStorageUsed: mockAddAccountStorageUsed
}))

vi.mock("@filen/sdk-rs", async () => ({
	...(await import("@/tests/mocks/sdkRs")),
	File: class {},
	ErrorKind: { Io: "Io", Cancelled: "Cancelled", Reqwest: "Reqwest" },
	FilenSdkError: {
		hasInner: vi.fn(() => false),
		getInner: vi.fn(() => new Error("sdk error"))
	},
	AnySharedDirWithContext: {
		new: vi.fn(({ dir, shareInfo }: { dir: unknown; shareInfo: unknown }) => ({ dir, shareInfo }))
	}
}))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: mockGetSdkClients
	}
}))

vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

vi.mock("@/features/transfers/store/useTransfers.store", () => ({
	default: {
		getState: () => ({
			setTransfers: mockSetTransfers,
			transfers: mockTransfersState.transfers,
			addFinishedTransfer: mockAddFinishedTransfer
		})
	}
}))

vi.mock("@/features/drive/queries/useDriveItems.query", () => ({
	driveItemsQueryUpsertManyForNormalParent: mockDriveItemsQueryUpdate
}))

vi.mock("@/features/drive/socketCreateBatcher", () => ({
	default: {
		enqueueUpload: mockEnqueueUpload
	}
}))

vi.mock("@/lib/cache", () => ({
	default: {
		directoryUuidToAnySharedDirWithContext: new Map(),
		cacheNewFile: vi.fn(),
		cacheNewNormalDir: vi.fn(),
		forgetItem: vi.fn()
	}
}))

vi.mock("@/lib/fileCache", () => ({
	default: {
		has: mockFileCacheHas,
		get: mockFileCacheGet,
		set: vi.fn(),
		remove: vi.fn()
	}
}))

vi.mock("@op-engineering/op-sqlite", async () => await import("@/tests/mocks/opSqlite"))

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))

vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))

vi.mock("@/features/drive/drive", () => ({
	default: {
		createDirectory: vi.fn().mockResolvedValue({ data: { uuid: "dir-uuid" } })
	}
}))

vi.mock("@/lib/thumbnails", () => ({
	default: {
		generateFromLocalFile: vi.fn().mockResolvedValue(null)
	}
}))

vi.mock("@/lib/fsUtils", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/fsUtils")>()),
	listLocalDirectoryRecursive: vi.fn(() => [])
}))

vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapDirMeta: mockUnwrapDirMeta,
	unwrapFileMeta: mockUnwrapFileMeta,
	unwrapParentUuid: mockUnwrapParentUuid
}))

// ForSdk strips the scheme AND percent-DECODES every segment — the form the SDK opens verbatim. The
// stub decodes for real so the post-upload thumbnail's path assertion means something. ForExpo is
// that same decode followed by an encode, so an already-encoded URI passes through unchanged while a
// decoded path carrying a literal `%20` decodes again; an identity stub could express neither.
vi.mock("@/lib/paths", async () => await import("@/tests/mocks/paths"))

vi.mock("@/lib/signals", () => ({
	wrapAbortSignalForSdk: mockWrapAbortSignalForSdk,
	// Faithful to the real disposeSdkAbortSignal: it frees the wrapped signal handle (and its
	// controller). The mock-returned wrapped value only carries uniffiDestroy, so free that — keeps the
	// "no uniffi handle leak" assertions meaningful now that disposal routes through this function.
	disposeSdkAbortSignal: vi.fn((signal?: { uniffiDestroy?: () => void }) => {
		signal?.uniffiDestroy?.()
	}),
	PauseSignal: MockPauseSignal,
	createCompositePauseSignal: mockCreateCompositePauseSignal,
	createCompositeAbortSignal: mockCreateCompositeAbortSignal
}))

import { FilenSdkError } from "@filen/sdk-rs"
import transfers from "@/features/transfers/transfers"
import { LEFT_FOREGROUND } from "@/features/transfers/leftForeground"
import { shouldRemoveSettledTransfer } from "@/features/transfers/transferCore"
import cache from "@/lib/cache"
import { fs, File as MockFile, Directory as MockDir } from "@/tests/mocks/expoFileSystem"
import type * as FileSystem from "expo-file-system"

const FsFile = MockFile as unknown as typeof FileSystem.File
const FsDirectory = MockDir as unknown as typeof FileSystem.Directory

function makeParentDir(uuid: string): any {
	return { tag: "Dir" as const, inner: [{ uuid }] }
}

function makeFileItem(uuid: string, size = 1024n): any {
	return {
		type: "file" as const,
		data: {
			uuid,
			size,
			parent: { tag: "Uuid", inner: ["parent-uuid"] },
			meta: { name: "test.txt" },
			favorited: false,
			region: "us",
			bucket: "bucket",
			timestamp: 1000,
			chunks: 1n,
			canMakeThumbnail: false
		}
	}
}

function makeDirItem(uuid: string): any {
	return {
		type: "directory" as const,
		data: {
			uuid,
			parent: { tag: "Uuid", inner: ["parent-uuid"] },
			color: "default",
			timestamp: 1000,
			favorited: false,
			meta: { name: "testdir" },
			size: 0n,
			decryptedMeta: { name: "testdir" }
		}
	}
}

describe("Transfers", () => {
	beforeEach(() => {
		fs.clear()
		transfers.cancelAll()
		mockTransfersState.transfers = []
		vi.clearAllMocks()

		mockUploadFile.mockResolvedValue({
			uuid: "uploaded-file-uuid",
			parent: { tag: "Uuid", inner: ["parent-uuid"] },
			canMakeThumbnail: true
		})

		mockUploadDirRecursively.mockResolvedValue(undefined)
		mockDownloadFileToPath.mockResolvedValue(undefined)
		mockDownloadDirRecursively.mockResolvedValue(undefined)

		mockGetSdkClients.mockResolvedValue({
			authedSdkClient: {
				uploadFile: mockUploadFile,
				uploadDirRecursively: mockUploadDirRecursively,
				downloadFileToPath: mockDownloadFileToPath,
				downloadDirRecursively: mockDownloadDirRecursively
			}
		})

		mockUnwrapFileMeta.mockReturnValue({
			shared: false,
			file: { uuid: "uploaded-file-uuid" },
			meta: { name: "test.txt" }
		})

		mockUnwrapDirMeta.mockReturnValue({
			shared: false,
			dir: { uuid: "uploaded-dir-uuid" },
			meta: { name: "testdir" }
		})

		mockUnwrapParentUuid.mockReturnValue("parent-uuid")

		mockFileCacheHas.mockResolvedValue(false)
		mockFileCacheGet.mockResolvedValue(undefined)
	})

	describe("upload", () => {
		describe("file", () => {
			it("adds the uploaded bytes to the cached account figure, except in someone else's share", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))

				mockUploadFile.mockResolvedValueOnce({ uuid: "own", size: 3n, parent: { tag: "Uuid", inner: ["parent-uuid"] } })
				await transfers.upload({ localFileOrDir: file, parent: makeParentDir("parent-uuid") })

				expect(mockAddAccountStorageUsed).toHaveBeenCalledExactlyOnceWith(3n)

				mockAddAccountStorageUsed.mockClear()
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				mockUnwrapFileMeta.mockReturnValue({ shared: true, file: { uuid: "theirs" }, meta: { name: "test.txt" } })
				mockUploadFile.mockResolvedValueOnce({ uuid: "theirs", size: 3n, parent: { tag: "Uuid", inner: ["parent-uuid"] } })
				await transfers.upload({ localFileOrDir: file, parent: makeParentDir("parent-uuid") })

				expect(mockAddAccountStorageUsed).not.toHaveBeenCalled()
			})

			it("uploads file and updates query cache", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				const result = await transfers.upload({
					localFileOrDir: file,
					parent
				})

				expect(mockUploadFile).toHaveBeenCalledTimes(1)
				expect(result!.files).toHaveLength(1)
				expect(result!.directories).toHaveLength(0)

				// Upserted through the helper that caches only the new item, not the whole listing again. Photos and
				// Recents follow in the batcher's one write for many uploads.
				const driveItem = {
					type: "file",
					data: {
						uuid: "uploaded-file-uuid",
						decryptedMeta: { name: "test.txt" },
						undecryptable: false
					}
				}

				expect(mockDriveItemsQueryUpdate).toHaveBeenCalledExactlyOnceWith({
					parentUuid: "parent-uuid",
					items: [driveItem]
				})
				expect(mockEnqueueUpload).toHaveBeenCalledExactlyOnceWith({
					parentUuid: "parent-uuid",
					item: driveItem
				})
			})

			it("adds transfer to store", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				expect(mockSetTransfers).toHaveBeenCalled()

				const firstCall = mockSetTransfers.mock.calls[0] as [unknown]
				expect(typeof firstCall[0]).toBe("function")

				const added = (firstCall[0] as (prev: unknown[]) => unknown[])([] as unknown[])
				expect(added).toHaveLength(1)
				expect((added[0] as { id: string }).id).toBeTypeOf("string")
				expect((added[0] as { type: string }).type).toBe("uploadFile")
			})

			it("epoch-0 created/modified survive to the SDK uploadFile params as 0n (null-guard, not falsy-drop)", async () => {
				// REGRESSION: `created ? BigInt(created) : undefined` dropped a valid
				// epoch-0 timestamp to undefined, letting the server assign its own created
				// and breaking camera upload's dedup identity for both-null-timestamp assets.
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				await transfers.upload({
					localFileOrDir: file,
					parent,
					created: 0,
					modified: 0
				})

				expect(mockUploadFile).toHaveBeenCalledTimes(1)

				const params = mockUploadFile.mock.calls[0]?.[0] as { created?: bigint; modified?: bigint }

				expect(params.created).toBe(0n)
				expect(params.modified).toBe(0n)
			})

			it("absent created/modified stay undefined in the SDK uploadFile params", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				expect(mockUploadFile).toHaveBeenCalledTimes(1)

				const params = mockUploadFile.mock.calls[0]?.[0] as { created?: bigint; modified?: bigint }

				expect(params.created).toBeUndefined()
				expect(params.modified).toBeUndefined()
			})

			it("second upload succeeds after first upload throws (no residual state blocking retry)", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				mockUploadFile.mockRejectedValueOnce(new Error("upload failed"))

				await expect(
					transfers.upload({
						localFileOrDir: file,
						parent
					})
				).rejects.toThrow("upload failed")

				const result = await transfers.upload({
					localFileOrDir: file,
					parent
				})

				expect(result).not.toBeNull()
				expect(result!.files).toHaveLength(1)
			})

			it("disposes composite signals on completion", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				const compositePause = mockCreateCompositePauseSignal.mock.results[0] as { value: { dispose: ReturnType<typeof vi.fn> } }
				const compositeAbort = mockCreateCompositeAbortSignal.mock.results[0] as { value: { dispose: ReturnType<typeof vi.fn> } }

				expect(compositePause.value.dispose).toHaveBeenCalledTimes(1)
				expect(compositeAbort.value.dispose).toHaveBeenCalledTimes(1)
			})

			it("destroys the wrapped SDK abort signal on completion (no uniffi handle leak)", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				const wrapped = mockWrapAbortSignalForSdk.mock.results[0] as { value: { uniffiDestroy: ReturnType<typeof vi.fn> } }

				expect(mockWrapAbortSignalForSdk).toHaveBeenCalledTimes(1)
				expect(wrapped.value.uniffiDestroy).toHaveBeenCalledTimes(1)
			})

			// wrapAbortSignalForSdk allocates a uniffi ManagedAbortController that can throw under
			// memory pressure. The disposal defer() must be armed BEFORE that allocation, so an early throw
			// still frees the composite PauseSignal/AbortSignal handles created outside the run() block.
			it("disposes the composite signals even when wrapAbortSignalForSdk throws before the SDK call (no handle leak on early throw)", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				mockWrapAbortSignalForSdk.mockImplementationOnce(() => {
					throw new Error("uniffi ctor failed")
				})

				await expect(
					transfers.upload({
						localFileOrDir: file,
						parent
					})
				).rejects.toThrow("uniffi ctor failed")

				const compositePause = mockCreateCompositePauseSignal.mock.results[0] as { value: { dispose: ReturnType<typeof vi.fn> } }
				const compositeAbort = mockCreateCompositeAbortSignal.mock.results[0] as { value: { dispose: ReturnType<typeof vi.fn> } }

				expect(compositePause.value.dispose).toHaveBeenCalledTimes(1)
				expect(compositeAbort.value.dispose).toHaveBeenCalledTimes(1)

				// The SDK upload was never reached (the throw happened before it).
				expect(mockUploadFile).not.toHaveBeenCalled()
			})

			it("disposes the per-transfer pause signal it allocates", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				const owned = mockCreateCompositePauseSignal.mock.calls[0]?.[1] as { dispose: ReturnType<typeof vi.fn> }

				expect(owned.dispose).toHaveBeenCalledTimes(1)
			})

			it("throws when local file does not exist", async () => {
				const file = new FsFile("file:///document/nonexistent.txt")
				const parent = makeParentDir("parent-uuid")

				await expect(
					transfers.upload({
						localFileOrDir: file,
						parent
					})
				).rejects.toThrow("Local file does not exist")
			})

			it("returns null (not an unresolved promise or unexpected value) when aborted", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")
				const controller = new AbortController()

				mockUploadFile.mockImplementation(async () => {
					controller.abort()

					throw new Error("Aborted")
				})

				const result = await transfers.upload({
					localFileOrDir: file,
					parent,
					signal: controller.signal
				})

				expect(result).toBeNull()
			})

			it("registers and graceful-aborts with external signal", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")
				const controller = new AbortController()

				mockSetTransfers.mockClear()

				mockUploadFile.mockImplementation(async () => {
					controller.abort()

					throw new Error("Aborted")
				})

				const result = await transfers.upload({
					localFileOrDir: file,
					parent,
					signal: controller.signal
				})

				expect(result).toBeNull()
				expect(mockSetTransfers).toHaveBeenCalled()
			})

			it("skips query cache update for shared files", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				mockUnwrapFileMeta.mockReturnValueOnce({
					shared: true,
					file: { uuid: "uploaded-file-uuid" },
					meta: { name: "test.txt" }
				})

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				expect(mockDriveItemsQueryUpdate).not.toHaveBeenCalled()
				expect(mockEnqueueUpload).not.toHaveBeenCalled()
			})

			it("writes the error to the store entry then removes the settled (errored) transfer and upload throws a non-abort error", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")
				const uploadError = new Error("network failure")

				mockUploadFile.mockRejectedValueOnce(uploadError)

				// Snapshot every store update so we can assert the error was written BEFORE the entry was
				// removed — the error must surface to the transfers screen even though the entry is dropped.
				type ErroredEntry = { type: string; errors: { unknown: Error[]; upload: unknown[] } }
				const snapshots: { type: string; unknownCount: number }[][] = []

				mockSetTransfers.mockImplementation((fn: unknown) => {
					if (typeof fn === "function") {
						mockTransfersState.transfers = (fn as (prev: unknown[]) => unknown[])(mockTransfersState.transfers)
					} else {
						mockTransfersState.transfers = fn as unknown[]
					}

					// Project to a bigint-free shape — the download entries embed bigint-laden DriveItems
					// that JSON.stringify cannot serialize.
					snapshots.push(
						(mockTransfersState.transfers as ErroredEntry[]).map(t => ({
							type: t.type,
							unknownCount: t.errors.unknown.length
						}))
					)
				})

				await expect(
					transfers.upload({
						localFileOrDir: file,
						parent
					})
				).rejects.toThrow("network failure")

				// Let the removal .then() microtask flush.
				await new Promise(res => setTimeout(res, 0))

				// At some point the entry carried the appended error (so the error surfaced).
				const erroredSnapshot = snapshots.find(snapshot => snapshot.some(t => t.type === "uploadFile" && t.unknownCount === 1))

				expect(erroredSnapshot).toBeDefined()

				// And the settled, errored transfer is no longer in the store — the leak is fixed.
				const finalEntry = (mockTransfersState.transfers as ErroredEntry[]).find(t => t.type === "uploadFile")

				expect(finalEntry).toBeUndefined()
			})

			it("keeps the error's translated text for the finished row, not the SDK's own", async () => {
				const file = new FsFile("file:///document/test.txt")

				fs.set(file.uri, new Uint8Array([1]))
				vi.mocked(FilenSdkError.hasInner).mockReturnValue(true)
				vi.mocked(FilenSdkError.getInner).mockReturnValue({
					kind: () => "Reqwest",
					message: () => "Error of kind Reqwest: error sending request for url (https://example.com)",
					serverMessage: () => undefined,
					innerMessage: () => "error sending request for url (https://example.com)",
					uniffiDestroy: () => {}
				} as never)
				mockUploadFile.mockRejectedValueOnce(new Error("sdk"))

				try {
					await expect(transfers.upload({ localFileOrDir: file, parent: makeParentDir("parent-uuid") })).rejects.toThrow("sdk")
					await new Promise(res => setTimeout(res, 0))
				} finally {
					vi.mocked(FilenSdkError.hasInner).mockReset().mockReturnValue(false)
					vi.mocked(FilenSdkError.getInner)
						.mockReset()
						.mockImplementation(() => new Error("sdk error") as never)
				}

				expect(mockAddFinishedTransfer).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({ outcome: "errored", errorMessage: "network_error" })
				)
			})

			// The image gate is the uploaded record's own canMakeThumbnail, not an extension list — the
			// SDK decodes this thumbnail, so its verdict on the file it just stored is the honest answer.
			it("calls thumbnails.generateFromLocalFile when the uploaded record says canMakeThumbnail", async () => {
				const file = new FsFile("file:///document/photo.jpg")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				const { default: thumbnails } = await import("@/lib/thumbnails")

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				expect(thumbnails.generateFromLocalFile).toHaveBeenCalledTimes(1)
				expect(thumbnails.generateFromLocalFile).toHaveBeenCalledWith(
					expect.objectContaining({
						uuid: "uploaded-file-uuid",
						canMakeThumbnail: true
					})
				)
			})

			it("hands the thumbnail the frame width the caller asks for, and none when it asks for none", async () => {
				const file = new FsFile("file:///document/clip.mov")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				const { default: thumbnails } = await import("@/lib/thumbnails")

				await transfers.upload({ localFileOrDir: file, parent, thumbnailWidth: 768 })
				await transfers.upload({ localFileOrDir: file, parent })

				expect(vi.mocked(thumbnails.generateFromLocalFile).mock.calls.map(([params]) => params.width)).toEqual([768, undefined])
			})

			// A .dng is absent from the manipulator list, so this upload used to produce no thumbnail.
			it("thumbnails an uploaded RAW the manipulator list excluded, on the SDK's verdict alone", async () => {
				const file = new FsFile("file:///document/IMG_0001.dng")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				const { default: thumbnails } = await import("@/lib/thumbnails")

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				expect(thumbnails.generateFromLocalFile).toHaveBeenCalledTimes(1)
			})

			// The percent-ENCODED URI is the only form both branches can derive theirs from: the SDK
			// decode wants it decoded once, and the video extractor normalizes with a helper that
			// decodes before it encodes — so a path decoded here would decode twice and address a file
			// that does not exist.
			it("hands the thumbnail the ENCODED expo URI, not the decoded plain path", async () => {
				const file = new FsFile("file:///document/IMG%201234%20(1).jpg")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				const { default: thumbnails } = await import("@/lib/thumbnails")

				await transfers.upload({
					localFileOrDir: file,
					parent,
					name: "IMG 1234 (1).jpg"
				})

				expect(thumbnails.generateFromLocalFile).toHaveBeenCalledWith(
					expect.objectContaining({
						localUri: "file:///document/IMG%201234%20(1).jpg"
					})
				)
			})

			// A name whose own characters include a percent-escape: `.uri` doubles it, and exactly one
			// decode has to survive the hand-off or the frame extractor opens `clip one.mov`.
			it("hands a video's doubly-escaped uri through untouched", async () => {
				const file = new FsFile("file:///document/clip%2520one.mov")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				mockUploadFile.mockResolvedValueOnce({
					uuid: "uploaded-file-uuid",
					parent: { tag: "Uuid", inner: ["parent-uuid"] },
					canMakeThumbnail: false
				})

				const { default: thumbnails } = await import("@/lib/thumbnails")

				await transfers.upload({
					localFileOrDir: file,
					parent,
					name: "clip%20one.mov"
				})

				expect(thumbnails.generateFromLocalFile).toHaveBeenCalledWith(
					expect.objectContaining({
						localUri: "file:///document/clip%2520one.mov"
					})
				)
			})

			// Video keeps its extension gate — that frame comes from the JS extractor, and the SDK flag
			// is about images.
			it("still thumbnails a video the SDK vetoes, on the extension gate", async () => {
				const file = new FsFile("file:///document/clip.mp4")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				mockUploadFile.mockResolvedValueOnce({
					uuid: "uploaded-file-uuid",
					parent: { tag: "Uuid", inner: ["parent-uuid"] },
					canMakeThumbnail: false
				})

				const { default: thumbnails } = await import("@/lib/thumbnails")

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				expect(thumbnails.generateFromLocalFile).toHaveBeenCalledWith(
					expect.objectContaining({
						canMakeThumbnail: false
					})
				)
			})

			// .ico is on the manipulator list but the SDK cannot decode it — it now shows an icon.
			it("makes no thumbnail call for a listed-but-undecodable image the SDK vetoes", async () => {
				const file = new FsFile("file:///document/icon.ico")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				mockUploadFile.mockResolvedValueOnce({
					uuid: "uploaded-file-uuid",
					parent: { tag: "Uuid", inner: ["parent-uuid"] },
					canMakeThumbnail: false
				})

				const { default: thumbnails } = await import("@/lib/thumbnails")

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				expect(thumbnails.generateFromLocalFile).not.toHaveBeenCalled()
			})

			// The post-upload thumbnail runs AFTER the upload's run() block, whose finally already
			// disposed the upload composite — passing that disposed composite would yield an uncancellable
			// signal. The fix builds a FRESH composite (a SECOND createCompositeAbortSignal call) for the
			// thumbnail and disposes it after the work settles. Assert the thumbnail gets the live composite,
			// NOT the disposed upload one, and that the fresh composite is cleaned up.
			it("passes a fresh, still-live composite abort signal to the post-upload thumbnail (not the disposed upload composite)", async () => {
				const file = new FsFile("file:///document/photo.jpg")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				const { default: thumbnails } = await import("@/lib/thumbnails")

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				// Two composites: [0] for the upload run() (disposed in its finally), [1] for the thumbnail.
				expect(mockCreateCompositeAbortSignal).toHaveBeenCalledTimes(2)

				const uploadComposite = mockCreateCompositeAbortSignal.mock.results[0] as {
					value: AbortSignal & { dispose: ReturnType<typeof vi.fn> }
				}
				const thumbnailComposite = mockCreateCompositeAbortSignal.mock.results[1] as {
					value: AbortSignal & { dispose: ReturnType<typeof vi.fn> }
				}

				const passedSignal = (thumbnails.generateFromLocalFile as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.signal

				// The thumbnail received the FRESH composite, not the upload's disposed one.
				expect(passedSignal).toBe(thumbnailComposite.value)
				expect(passedSignal).not.toBe(uploadComposite.value)

				// The fresh composite was never aborted (it can still fire) and is disposed after the work.
				expect(passedSignal.aborted).toBe(false)
				expect(thumbnailComposite.value.dispose).toHaveBeenCalledTimes(1)
			})

			it("does not call thumbnails.generateFromLocalFile for a vetoed, non-video upload", async () => {
				const file = new FsFile("file:///document/document.pdf")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				mockUploadFile.mockResolvedValueOnce({
					uuid: "uploaded-file-uuid",
					parent: { tag: "Uuid", inner: ["parent-uuid"] },
					canMakeThumbnail: false
				})

				const { default: thumbnails } = await import("@/lib/thumbnails")

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				expect(thumbnails.generateFromLocalFile).not.toHaveBeenCalled()
			})

			it("onUpdate callback increments bytesTransferred in the store", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				// Capture each intermediate state snapshot so we can find the peak
				// bytesTransferred value before the async deferred filter removes the entry.
				const stateSnapshots: unknown[][] = []

				mockSetTransfers.mockImplementation((fn: unknown) => {
					if (typeof fn === "function") {
						const next = (fn as (prev: unknown[]) => unknown[])(mockTransfersState.transfers)

						stateSnapshots.push([...next])
						mockTransfersState.transfers = next
					} else {
						const next = fn as unknown[]

						stateSnapshots.push([...next])
						mockTransfersState.transfers = next
					}
				})

				mockUploadFile.mockImplementationOnce(
					async (_opts: unknown, _path: string, callbacks: { onUpdate: (n: bigint) => void }) => {
						// Fire the onUpdate callback — this calls setTransfers with a map-updater
						// that increments bytesTransferred on the matching in-flight transfer.
						callbacks.onUpdate(512n)

						return {
							uuid: "uploaded-file-uuid",
							parent: { tag: "Uuid", inner: ["parent-uuid"] }
						}
					}
				)

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				// Find the snapshot that shows bytesTransferred === 512 for the upload transfer.
				type TransferSnapshot = { type?: string; bytesTransferred?: number }
				const progressSnapshot = stateSnapshots.find(snapshot =>
					(snapshot as TransferSnapshot[]).some(t => t.type === "uploadFile" && t.bytesTransferred === 512)
				)

				expect(progressSnapshot).toBeDefined()
			})

			it("onNetworkState sets the row's retry state; bytes keep it, Resumed and Ended clear it", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")
				const states: (string | undefined)[] = []

				mockSetTransfers.mockImplementation((fn: unknown) => {
					const next =
						typeof fn === "function" ? (fn as (prev: unknown[]) => unknown[])(mockTransfersState.transfers) : (fn as unknown[])
					const row = (next as { type?: string; retryState?: string }[]).find(t => t.type === "uploadFile")

					if (row !== undefined) {
						states.push(row.retryState)
					}

					mockTransfersState.transfers = next
				})

				type Callbacks = { onUpdate: (n: bigint) => void; onNetworkState: (state: { tag: string }) => void }

				mockUploadFile.mockImplementationOnce(async (_opts: unknown, _path: string, callbacks: Callbacks) => {
					callbacks.onNetworkState({ tag: "WaitingForNetwork" })
					callbacks.onUpdate(0n)
					callbacks.onUpdate(16n)
					callbacks.onNetworkState({ tag: "Retrying" })
					callbacks.onNetworkState({ tag: "Resumed" })
					callbacks.onNetworkState({ tag: "Retrying" })
					callbacks.onNetworkState({ tag: "Ended" })

					return {
						uuid: "uploaded-file-uuid",
						parent: { tag: "Uuid", inner: ["parent-uuid"] }
					}
				})

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				expect(states.slice(1, 8)).toEqual([
					"waitingForNetwork",
					"waitingForNetwork",
					"waitingForNetwork",
					"retrying",
					undefined,
					"retrying",
					undefined
				])
			})

			it("onNetworkState writes nothing once the row is gone", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")
				let writesAfterGone: number | null = null

				mockSetTransfers.mockImplementation((fn: unknown) => {
					mockTransfersState.transfers =
						typeof fn === "function" ? (fn as (prev: unknown[]) => unknown[])(mockTransfersState.transfers) : (fn as unknown[])
				})

				mockUploadFile.mockImplementationOnce(
					async (_opts: unknown, _path: string, callbacks: { onNetworkState: (state: { tag: string }) => void }) => {
						mockTransfersState.transfers = []

						const before = mockSetTransfers.mock.calls.length

						callbacks.onNetworkState({ tag: "WaitingForNetwork" })
						writesAfterGone = mockSetTransfers.mock.calls.length - before

						return {
							uuid: "uploaded-file-uuid",
							parent: { tag: "Uuid", inner: ["parent-uuid"] }
						}
					}
				)

				await transfers.upload({
					localFileOrDir: file,
					parent
				})

				expect(writesAfterGone).toBe(0)
			})

			it("awaitExternalCompletionBeforeMarkingAsFinished defers removal from store until callback resolves", async () => {
				const file = new FsFile("file:///document/test.txt")
				fs.set(file.uri, new Uint8Array([1, 2, 3]))
				const parent = makeParentDir("parent-uuid")

				let resolveExternal!: () => void
				const externalPromise = new Promise<void>(res => {
					resolveExternal = res
				})

				// Seed the transfers store so the filter updater actually removes the entry.
				mockTransfersState.transfers = [{ id: "seeded", type: "uploadFile" }]

				let filterCallCount = 0

				mockSetTransfers.mockImplementation((fn: unknown) => {
					if (typeof fn === "function") {
						const result = (fn as (prev: unknown[]) => unknown[])(mockTransfersState.transfers)

						// Detect the filter call (removes the upload entry)
						if (result.length < mockTransfersState.transfers.length) {
							filterCallCount++
						}

						mockTransfersState.transfers = result
					} else {
						mockTransfersState.transfers = fn as unknown[]
					}
				})

				const uploadPromise = transfers.upload({
					localFileOrDir: file,
					parent,
					awaitExternalCompletionBeforeMarkingAsFinished: () => externalPromise
				})

				await uploadPromise

				// The deferred callback hasn't resolved yet — the removal filter must not have run.
				expect(filterCallCount).toBe(0)

				// Now resolve to trigger the deferred removal.
				resolveExternal()

				// Give microtasks a turn to flush the .then() chain.
				await new Promise(res => setTimeout(res, 0))

				expect(filterCallCount).toBe(1)
			})
		})

		describe("directory", () => {
			it("creates directory in root before uploading", async () => {
				const dir = new FsDirectory("file:///document/testdir")
				fs.set(dir.uri, "dir")
				const parent: any = { tag: "Root" as const, inner: [{ uuid: "root" }] }

				const { default: drive } = await import("@/features/drive/drive")

				await transfers.upload({
					localFileOrDir: dir,
					parent
				})

				expect(drive.createDirectory).toHaveBeenCalled()
			})

			it("throws when local directory does not exist", async () => {
				const dir = new FsDirectory("file:///document/nonexistent")
				const parent = makeParentDir("parent-uuid")

				await expect(
					transfers.upload({
						localFileOrDir: dir,
						parent
					})
				).rejects.toThrow("Local directory does not exist")
			})

			// Same as the file branch — the disposal defer() must be armed before the fallible
			// wrapAbortSignalForSdk allocation so an early throw cannot leak the composite handles.
			it("disposes the composite signals even when wrapAbortSignalForSdk throws before the SDK call (directory branch)", async () => {
				const dir = new FsDirectory("file:///document/testdir")
				fs.set(dir.uri, "dir")
				const parent = makeParentDir("parent-uuid")

				mockWrapAbortSignalForSdk.mockImplementationOnce(() => {
					throw new Error("uniffi ctor failed")
				})

				await expect(
					transfers.upload({
						localFileOrDir: dir,
						parent
					})
				).rejects.toThrow("uniffi ctor failed")

				const compositePause = mockCreateCompositePauseSignal.mock.results[0] as { value: { dispose: ReturnType<typeof vi.fn> } }
				const compositeAbort = mockCreateCompositeAbortSignal.mock.results[0] as { value: { dispose: ReturnType<typeof vi.fn> } }

				expect(compositePause.value.dispose).toHaveBeenCalledTimes(1)
				expect(compositeAbort.value.dispose).toHaveBeenCalledTimes(1)

				expect(mockUploadDirRecursively).not.toHaveBeenCalled()
			})

			it("uses each uploaded item's own parent UUID for cache updates", async () => {
				const dir = new FsDirectory("file:///document/testdir")
				fs.set(dir.uri, "dir")
				const topParentUuid = "top-parent-uuid"
				const subDirParentUuid = "sub-dir-parent-uuid"
				const subFileParentUuid = "sub-file-parent-uuid"
				const parent = makeParentDir(topParentUuid)

				const uploadedDir = {
					uuid: "uploaded-dir-uuid",
					parent: { tag: "Uuid", inner: [subDirParentUuid] }
				}

				const uploadedFile = {
					uuid: "uploaded-file-uuid",
					size: 512n,
					parent: { tag: "Uuid", inner: [subFileParentUuid] }
				}

				mockUnwrapParentUuid.mockReturnValueOnce(subDirParentUuid).mockReturnValueOnce(subFileParentUuid)

				mockUnwrapDirMeta.mockReturnValueOnce({
					shared: false,
					dir: uploadedDir,
					meta: { name: "subdir" }
				})

				mockUnwrapFileMeta.mockReturnValueOnce({
					shared: false,
					file: uploadedFile,
					meta: { name: "file.txt" }
				})

				mockUploadDirRecursively.mockImplementationOnce(async (_path: string, callbacks: any) => {
					callbacks.onUploadUpdate([uploadedDir], [uploadedFile], 512n)
				})

				await transfers.upload({
					localFileOrDir: dir,
					parent
				})

				expect(mockDriveItemsQueryUpdate).toHaveBeenCalledTimes(2)

				expect(mockDriveItemsQueryUpdate).toHaveBeenNthCalledWith(1, {
					parentUuid: subDirParentUuid,
					items: [
						{
							type: "directory",
							data: {
								...uploadedDir,
								size: 0n,
								decryptedMeta: { name: "subdir" },
								undecryptable: false
							}
						}
					]
				})
				expect(mockDriveItemsQueryUpdate).toHaveBeenNthCalledWith(2, {
					parentUuid: subFileParentUuid,
					items: [
						{
							type: "file",
							data: {
								...uploadedFile,
								decryptedMeta: { name: "file.txt" },
								undecryptable: false
							}
						}
					]
				})
			})

			it("writes the entries of one callback into their directory at once", async () => {
				const dir = new FsDirectory("file:///document/testdir")

				fs.set(dir.uri, "dir")
				mockUploadDirRecursively.mockImplementationOnce(async (_path: string, callbacks: any) => {
					callbacks.onUploadUpdate(
						[{ uuid: "sub" }],
						["a", "b", "c"].map(uuid => ({ uuid, size: 1n })),
						3n
					)
				})

				await transfers.upload({ localFileOrDir: dir, parent: makeParentDir("parent-uuid") })

				expect(mockDriveItemsQueryUpdate).toHaveBeenCalledOnce()
				expect(mockDriveItemsQueryUpdate.mock.calls[0]?.[0].items).toHaveLength(4)
			})

			it("skips cache update for shared directories", async () => {
				const dir = new FsDirectory("file:///document/testdir")
				fs.set(dir.uri, "dir")
				const parent = makeParentDir("parent-uuid")

				const uploadedDir = {
					uuid: "uploaded-dir-uuid",
					parent: { tag: "Uuid", inner: ["parent-uuid"] }
				}

				mockUnwrapDirMeta.mockReturnValueOnce({
					shared: true,
					dir: uploadedDir,
					meta: { name: "shared-dir" }
				})

				mockUploadDirRecursively.mockImplementationOnce(async (_path: string, callbacks: any) => {
					callbacks.onUploadUpdate([uploadedDir], [], 0n)
				})

				await transfers.upload({
					localFileOrDir: dir,
					parent
				})

				expect(mockDriveItemsQueryUpdate).not.toHaveBeenCalled()
			})

			it("returns uploaded files and directories", async () => {
				const dir = new FsDirectory("file:///document/testdir")
				fs.set(dir.uri, "dir")
				const parent = makeParentDir("parent-uuid")

				const uploadedDir = { uuid: "dir-1", parent: { tag: "Uuid", inner: ["parent-uuid"] } }
				const uploadedFile = { uuid: "file-1", size: 1024n, parent: { tag: "Uuid", inner: ["dir-1"] } }

				mockUploadDirRecursively.mockImplementationOnce(async (_path: string, callbacks: any) => {
					callbacks.onUploadUpdate([uploadedDir], [uploadedFile], 1024n)
				})

				const result = await transfers.upload({
					localFileOrDir: dir,
					parent
				})

				expect(result!.directories).toHaveLength(1)
				expect(result!.files).toHaveLength(1)
				expect(mockAddAccountStorageUsed).toHaveBeenCalledExactlyOnceWith(1024n)
			})

			it("adds the uploaded bytes to the cached account once, however many batches, and not after Cancel all", async () => {
				const dir = new FsDirectory("file:///document/testdir")
				fs.set(dir.uri, "dir")
				const parent = makeParentDir("parent-uuid")
				const files = Array.from({ length: 50 }, (_, i) => ({
					uuid: `f${i}`,
					size: 10n,
					parent: { tag: "Uuid", inner: ["parent-uuid"] }
				}))

				mockUploadDirRecursively.mockImplementationOnce(async (_path: string, callbacks: any) => {
					for (const uploaded of files) {
						callbacks.onUploadUpdate([], [uploaded], 10n)
					}
				})

				await transfers.upload({
					localFileOrDir: dir,
					parent
				})

				expect(mockAddAccountStorageUsed).toHaveBeenCalledExactlyOnceWith(500n)

				mockAddAccountStorageUsed.mockClear()

				mockUploadDirRecursively.mockImplementationOnce(async (_path: string, callbacks: any) => {
					callbacks.onUploadUpdate([], [files[0]], 10n)
					transfers.cancelAll()

					throw new Error("Aborted")
				})

				await transfers.upload({
					localFileOrDir: dir,
					parent
				})

				expect(mockAddAccountStorageUsed).not.toHaveBeenCalled()
			})

			// Pins the directory-branch resolved-value contract (parity with downloadCore): per-entry
			// failures arrive ONLY via the onUploadErrors callback (the SDK call still resolves Ok)
			// and MUST be included in the resolved value so callers can act on partial uploads.
			it("resolves { files, directories, errors } with callback-fed upload errors included", async () => {
				const dir = new FsDirectory("file:///document/testdir")
				fs.set(dir.uri, "dir")
				const parent = makeParentDir("parent-uuid")
				const entryError = { error: { message: () => "entry failed" }, path: "/document/testdir/f.txt" }
				const uploadedFile = { uuid: "file-1", size: 256n, parent: { tag: "Uuid", inner: ["parent-uuid"] } }

				mockUploadDirRecursively.mockImplementationOnce(async (_path: string, callbacks: any) => {
					callbacks.onUploadErrors([entryError])
					callbacks.onUploadUpdate([], [uploadedFile], 256n)
				})

				const result = await transfers.upload({
					localFileOrDir: dir,
					parent
				})

				expect(result).not.toBeNull()
				expect(result && "errors" in result ? result.errors : null).toEqual([entryError])
				expect(result!.files).toEqual([uploadedFile])
			})

			it("returns null (not a rejected promise or unexpected value) when directory upload is aborted", async () => {
				const dir = new FsDirectory("file:///document/testdir")
				fs.set(dir.uri, "dir")
				const parent = makeParentDir("parent-uuid")
				const controller = new AbortController()

				mockUploadDirRecursively.mockImplementation(async () => {
					controller.abort()

					throw new Error("Aborted")
				})

				const result = await transfers.upload({
					localFileOrDir: dir,
					parent,
					signal: controller.signal
				})

				expect(result).toBeNull()
			})

			it("registers and graceful-aborts a directory upload with external signal", async () => {
				const dir = new FsDirectory("file:///document/testdir")
				fs.set(dir.uri, "dir")
				const parent: any = { tag: "Root" as const, inner: [{ uuid: "root" }] }
				const controller = new AbortController()

				mockSetTransfers.mockClear()

				mockUploadDirRecursively.mockImplementation(async () => {
					controller.abort()

					throw new Error("Aborted")
				})

				const result = await transfers.upload({
					localFileOrDir: dir,
					parent,
					signal: controller.signal
				})

				expect(result).toBeNull()
				expect(mockSetTransfers).toHaveBeenCalled()
			})

			it("writes the error to the store entry then removes the settled (errored) transfer and directory upload throws a non-abort error", async () => {
				const dir = new FsDirectory("file:///document/testdir")
				fs.set(dir.uri, "dir")
				const parent = makeParentDir("parent-uuid")
				const uploadError = new Error("dir upload failed")

				mockUploadDirRecursively.mockRejectedValueOnce(uploadError)

				type ErroredEntry = { type: string; errors: { unknown: Error[]; upload: unknown[] } }
				const snapshots: { type: string; unknownCount: number }[][] = []

				mockSetTransfers.mockImplementation((fn: unknown) => {
					if (typeof fn === "function") {
						mockTransfersState.transfers = (fn as (prev: unknown[]) => unknown[])(mockTransfersState.transfers)
					} else {
						mockTransfersState.transfers = fn as unknown[]
					}

					// Project to a bigint-free shape — the download entries embed bigint-laden DriveItems
					// that JSON.stringify cannot serialize.
					snapshots.push(
						(mockTransfersState.transfers as ErroredEntry[]).map(t => ({
							type: t.type,
							unknownCount: t.errors.unknown.length
						}))
					)
				})

				await expect(
					transfers.upload({
						localFileOrDir: dir,
						parent
					})
				).rejects.toThrow("dir upload failed")

				await new Promise(res => setTimeout(res, 0))

				const erroredSnapshot = snapshots.find(snapshot => snapshot.some(t => t.type === "uploadDirectory" && t.unknownCount === 1))

				expect(erroredSnapshot).toBeDefined()

				const finalEntry = (mockTransfersState.transfers as ErroredEntry[]).find(t => t.type === "uploadDirectory")

				expect(finalEntry).toBeUndefined()
			})
		})
	})

	describe("download", () => {
		describe("file", () => {
			it("downloads file to destination", async () => {
				const dest = new FsFile("file:///document/dest1.txt")
				const item = makeFileItem("file-uuid")

				const result = await transfers.download({
					item,
					destination: dest
				})

				expect(mockDownloadFileToPath).toHaveBeenCalledTimes(1)
				expect((result && "files" in result ? result.files : null)).toHaveLength(1)
				expect((result && "files" in result ? result.directories : null)).toHaveLength(0)
			})

			it("marks the SDK download interactive only when asked (Open with / Export)", async () => {
				const { ManagedFuture } = await import("@filen/sdk-rs")

				await transfers.download({ item: makeFileItem("file-uuid"), destination: new FsFile("file:///document/bulk.txt") })

				expect(vi.mocked(ManagedFuture.new).mock.lastCall?.[0]).toMatchObject({ interactive: undefined })

				await transfers.download({
					item: makeFileItem("file-uuid"),
					destination: new FsFile("file:///document/open.txt"),
					interactive: true
				})

				expect(vi.mocked(ManagedFuture.new).mock.lastCall?.[0]).toMatchObject({ interactive: true })
			})

			it("serves file from cache when fileCache has a cached copy", async () => {
				const cachedFile = new FsFile("file:///document/cached.txt")
				fs.set(cachedFile.uri, new Uint8Array([9, 8, 7]))

				const dest = new FsFile("file:///document/dest-cached.txt")
				const item = makeFileItem("file-uuid")

				mockFileCacheHas.mockResolvedValue(true)
				mockFileCacheGet.mockResolvedValue(cachedFile)

				const result = await transfers.download({
					item,
					destination: dest
				})

				expect(mockDownloadFileToPath).not.toHaveBeenCalled()
				expect(result).not.toBeNull()
				expect((result && "files" in result ? result.files : null)).toHaveLength(1)
			})

			it("does NOT call wrapAbortSignalForSdk on a fileCache cache hit (no handle allocated)", async () => {
				const cachedFile = new FsFile("file:///document/cached.txt")
				fs.set(cachedFile.uri, new Uint8Array([9, 8, 7]))

				const dest = new FsFile("file:///document/dest-cached.txt")
				const item = makeFileItem("file-uuid")

				mockFileCacheHas.mockResolvedValue(true)
				mockFileCacheGet.mockResolvedValue(cachedFile)

				await transfers.download({
					item,
					destination: dest
				})

				expect(mockWrapAbortSignalForSdk).not.toHaveBeenCalled()
			})

			it("bypassCache: re-downloads via the SDK even when fileCache reports a hit (self-heal must not alias the destination)", async () => {
				// Mirrors the offline standalone self-heal: the destination IS the offline file's own
				// path, which is exactly what fileCache.get() resolves to. Without bypassCache the
				// shortcut deletes the destination then copies the now-deleted file onto itself,
				// destroying the bytes. bypassCache must skip the shortcut and do a real download.
				const dest = new FsFile("file:///offline/files/uuid/name.txt")
				fs.set(dest.uri, new Uint8Array([1, 2, 3]))
				const item = makeFileItem("file-uuid")

				mockFileCacheHas.mockResolvedValue(true)
				mockFileCacheGet.mockResolvedValue(dest)

				const result = await transfers.download({
					item,
					destination: dest,
					bypassCache: true
				})

				expect(mockFileCacheHas).not.toHaveBeenCalled()
				expect(mockDownloadFileToPath).toHaveBeenCalledTimes(1)
				expect(result).not.toBeNull()
			})

			it("disposes composite signals on completion", async () => {
				const dest = new FsFile("file:///document/dest.txt")
				const item = makeFileItem("file-uuid")

				await transfers.download({
					item,
					destination: dest
				})

				const compositePause = mockCreateCompositePauseSignal.mock.results[0] as { value: { dispose: ReturnType<typeof vi.fn> } }
				const compositeAbort = mockCreateCompositeAbortSignal.mock.results[0] as { value: { dispose: ReturnType<typeof vi.fn> } }

				expect(compositePause.value.dispose).toHaveBeenCalledTimes(1)
				expect(compositeAbort.value.dispose).toHaveBeenCalledTimes(1)
			})

			it("second download succeeds after first download throws (no residual state blocking retry)", async () => {
				const dest = new FsFile("file:///document/dest.txt")
				const item = makeFileItem("file-uuid")

				mockDownloadFileToPath.mockRejectedValueOnce(new Error("download failed"))

				await expect(
					transfers.download({
						item,
						destination: dest
					})
				).rejects.toThrow("download failed")

				const result = await transfers.download({
					item,
					destination: dest
				})

				expect(result).not.toBeNull()
				expect((result && "files" in result ? result.files : null)).toHaveLength(1)
			})

			it("returns null (not a non-null result) when file download is aborted", async () => {
				const dest = new FsFile("file:///document/dest.txt")
				const item = makeFileItem("file-uuid")
				const controller = new AbortController()

				mockDownloadFileToPath.mockImplementation(async () => {
					controller.abort()

					throw new Error("Aborted")
				})

				const result = await transfers.download({
					item,
					destination: dest,
					signal: controller.signal
				})

				expect(result).toBeNull()
			})

			it("registers and graceful-aborts a file download with external signal", async () => {
				const dest = new FsFile("file:///document/dest.txt")
				const item = makeFileItem("file-uuid")
				const controller = new AbortController()

				mockSetTransfers.mockClear()

				mockDownloadFileToPath.mockImplementation(async () => {
					controller.abort()

					throw new Error("Aborted")
				})

				const result = await transfers.download({
					item,
					destination: dest,
					signal: controller.signal
				})

				expect(result).toBeNull()
				expect(mockSetTransfers).toHaveBeenCalled()
			})

			it("throws when destination is a Directory for a file item", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				const item = makeFileItem("file-uuid")

				await expect(
					transfers.download({
						item,
						destination: dest
					})
				).rejects.toThrow("Destination must be a file for file downloads.")
			})

			it("writes the error to the store entry then removes the settled (errored) transfer and file download throws a non-abort error", async () => {
				const dest = new FsFile("file:///document/dest.txt")
				const item = makeFileItem("file-uuid")
				const downloadError = new Error("download failed")

				mockDownloadFileToPath.mockRejectedValueOnce(downloadError)

				type ErroredEntry = { type: string; errors: { unknown: Error[]; download: unknown[] } }
				const snapshots: { type: string; unknownCount: number }[][] = []

				mockSetTransfers.mockImplementation((fn: unknown) => {
					if (typeof fn === "function") {
						mockTransfersState.transfers = (fn as (prev: unknown[]) => unknown[])(mockTransfersState.transfers)
					} else {
						mockTransfersState.transfers = fn as unknown[]
					}

					// Project to a bigint-free shape — the download entries embed bigint-laden DriveItems
					// that JSON.stringify cannot serialize.
					snapshots.push(
						(mockTransfersState.transfers as ErroredEntry[]).map(t => ({
							type: t.type,
							unknownCount: t.errors.unknown.length
						}))
					)
				})

				await expect(
					transfers.download({
						item,
						destination: dest
					})
				).rejects.toThrow("download failed")

				await new Promise(res => setTimeout(res, 0))

				const erroredSnapshot = snapshots.find(snapshot => snapshot.some(t => t.type === "downloadFile" && t.unknownCount === 1))

				expect(erroredSnapshot).toBeDefined()

				const finalEntry = (mockTransfersState.transfers as ErroredEntry[]).find(t => t.type === "downloadFile")

				expect(finalEntry).toBeUndefined()
			})
		})

		describe("directory", () => {
			it("rejects file destination for directory download", async () => {
				const dest = new FsFile("file:///document/dest.txt")
				const item = makeDirItem("dir-uuid")

				await expect(
					transfers.download({
						item,
						destination: dest
					})
				).rejects.toThrow("Destination must be a directory")
			})

			it("downloads directory to destination", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				const item = makeDirItem("dir-uuid")

				const result = await transfers.download({
					item,
					destination: dest
				})

				expect(mockDownloadDirRecursively).toHaveBeenCalledTimes(1)
				expect(result).toEqual({ errors: [], scanErrors: [] })
			})

			// Directory-download branch — the disposal defer() must be armed before the fallible
			// wrapAbortSignalForSdk allocation so an early throw cannot leak the composite handles.
			it("disposes the composite signals even when wrapAbortSignalForSdk throws before the SDK call (directory download branch)", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				const item = makeDirItem("dir-uuid")

				mockWrapAbortSignalForSdk.mockImplementationOnce(() => {
					throw new Error("uniffi ctor failed")
				})

				await expect(
					transfers.download({
						item,
						destination: dest
					})
				).rejects.toThrow("uniffi ctor failed")

				const compositePause = mockCreateCompositePauseSignal.mock.results[0] as { value: { dispose: ReturnType<typeof vi.fn> } }
				const compositeAbort = mockCreateCompositeAbortSignal.mock.results[0] as { value: { dispose: ReturnType<typeof vi.fn> } }

				expect(compositePause.value.dispose).toHaveBeenCalledTimes(1)
				expect(compositeAbort.value.dispose).toHaveBeenCalledTimes(1)

				expect(mockDownloadDirRecursively).not.toHaveBeenCalled()
			})

			// Pins the directory-branch resolved-value contract the offline reconcile depends on:
			// per-entry failures arrive ONLY via the onDownloadErrors callback (the SDK call still
			// resolves Ok) and MUST be included in the resolved value — offline treats a non-empty
			// errors array as pass failure for that tree.
			// Downloaded items are not retained in the resolved value; progress still reaches the store.
			it("resolves { errors, scanErrors } with callback-fed download errors and patches update bytes", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				const item = makeDirItem("dir-uuid")
				const entryError = { error: { message: () => "entry failed" }, path: "/private/destdir/sub/f.txt" }
				const downloadedDir = { path: "/private/destdir/sub", dir: {} }
				const downloadedFile = { path: "/private/destdir/sub/g.txt", file: {} }
				let bytesAfterUpdate: number | undefined

				mockDownloadDirRecursively.mockImplementationOnce(async (_path: string, callbacks: any) => {
					callbacks.onDownloadErrors([entryError])
					callbacks.onDownloadUpdate([downloadedDir], [downloadedFile], 128n)

					bytesAfterUpdate = (mockTransfersState.transfers as { type?: string; bytesTransferred?: number }[]).find(
						t => t.type === "downloadDirectory"
					)?.bytesTransferred
				})

				const result = await transfers.download({
					item,
					destination: dest
				})

				expect(result).not.toBeNull()
				expect(result && "files" in result).toBe(false)
				expect(result && "errors" in result ? result.errors : null).toEqual([entryError])
				expect(bytesAfterUpdate).toBe(128)
			})

			describe("device storage full", () => {
				type SdkOpts = { signal: AbortSignal }

				const entryError = (kind: string, message: string) => ({
					error: { kind: () => kind, message: () => message },
					path: "/document/destdir/big.bin"
				})
				const diskFullError = () => entryError("Io", "Error of kind IO: error: No space left on device (os error 28)")

				// One file lands, then the given entry error arrives. The call goes on, as the SDK's does, unless its signal aborts.
				function mockEntryError(destUri: string, error: unknown, afterError?: () => void): void {
					mockDownloadDirRecursively.mockImplementationOnce(
						async (_path: string, callbacks: any, _dir: unknown, _future: unknown, { signal }: SdkOpts) => {
							fs.set(destUri, "dir")
							fs.set(`${destUri}/done.txt`, new Uint8Array([1]))
							callbacks.onDownloadErrors([error])
							afterError?.()

							if (signal.aborted) {
								throw new Error("Cancelled")
							}
						}
					)
				}

				it("stops the SDK call, keeps what was downloaded and settles as completedWithErrors", async () => {
					const dest = new FsDirectory("file:///document/destdir")
					const error = diskFullError()

					mockEntryError(dest.uri, error)

					const result = await transfers.download({ item: makeDirItem("dir-uuid"), destination: dest })

					expect((mockDownloadDirRecursively.mock.calls[0]?.[4] as SdkOpts).signal.aborted).toBe(true)
					expect(result).toEqual({ errors: [error], scanErrors: [], diskFull: true })
					expect(fs.has(`${dest.uri}/done.txt`)).toBe(true)

					await new Promise(res => setTimeout(res, 0))

					expect(mockAddFinishedTransfer).toHaveBeenCalledExactlyOnceWith(
						expect.objectContaining({ type: "downloadDirectory", outcome: "completedWithErrors", errorCount: 1 })
					)
					expect(mockTransfersState.transfers).toEqual([])
				})

				it("reports it when the call resolved before the stop reached it", async () => {
					const dest = new FsDirectory("file:///document/destdir")
					const error = diskFullError()

					mockDownloadDirRecursively.mockImplementationOnce(async (_path: string, callbacks: any) => {
						callbacks.onDownloadErrors([error])
					})

					expect(await transfers.download({ item: makeDirItem("dir-uuid"), destination: dest })).toEqual({
						errors: [error],
						scanErrors: [],
						diskFull: true
					})
				})

				it("a user abort after it still resolves null and removes the destination", async () => {
					const dest = new FsDirectory("file:///document/destdir")
					const controller = new AbortController()

					mockEntryError(dest.uri, diskFullError(), () => controller.abort())

					const result = await transfers.download({
						item: makeDirItem("dir-uuid"),
						destination: dest,
						signal: controller.signal
					})

					expect(result).toBeNull()
					expect(fs.has(dest.uri)).toBe(false)

					await new Promise(res => setTimeout(res, 0))

					expect(mockAddFinishedTransfer).not.toHaveBeenCalled()
				})

				it("does not stop a preserveDestinationOnStart download", async () => {
					const dest = new FsDirectory("file:///document/destdir")
					const error = diskFullError()

					mockEntryError(dest.uri, error)

					const result = await transfers.download({
						item: makeDirItem("dir-uuid"),
						destination: dest,
						preserveDestinationOnStart: true
					})

					expect((mockDownloadDirRecursively.mock.calls[0]?.[4] as SdkOpts).signal.aborted).toBe(false)
					expect(result).toEqual({ errors: [error], scanErrors: [] })
				})

				it.each([
					["another io error", entryError("Io", "Permission denied (os error 13)")],
					["the same text under another kind", entryError("Reqwest", "No space left on device (os error 28)")]
				])("does not stop on %s", async (_name, error) => {
					const dest = new FsDirectory("file:///document/destdir")

					mockEntryError(dest.uri, error)

					expect(await transfers.download({ item: makeDirItem("dir-uuid"), destination: dest })).toEqual({
						errors: [error],
						scanErrors: []
					})
				})
			})

			// Offline's in-place tree reconcile contract: the destination IS the live stored tree.
			// preserveDestinationOnStart: true must never delete it — not at start, not on failure,
			// not on abort — while the default destructive behavior stays for every other caller.
			it("preserveDestinationOnStart: true keeps an existing destination intact at start and on a non-abort failure", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				fs.set(dest.uri, "dir")
				fs.set(`${dest.uri}/keep.txt`, new Uint8Array([1]))
				const item = makeDirItem("dir-uuid")
				let existedAtSdkCall: boolean | null = null

				mockDownloadDirRecursively.mockImplementationOnce(async () => {
					existedAtSdkCall = fs.has(`${dest.uri}/keep.txt`)
				})

				await transfers.download({
					item,
					destination: dest,
					preserveDestinationOnStart: true
				})

				// The SDK saw the existing bytes (hash-idempotency depends on them)…
				expect(existedAtSdkCall).toBe(true)
				expect(fs.has(`${dest.uri}/keep.txt`)).toBe(true)

				// …and a failed pass leaves them for the next reconcile.
				mockDownloadDirRecursively.mockRejectedValueOnce(new Error("dir download failed"))

				await expect(
					transfers.download({
						item,
						destination: dest,
						preserveDestinationOnStart: true
					})
				).rejects.toThrow("dir download failed")

				expect(fs.has(`${dest.uri}/keep.txt`)).toBe(true)
			})

			it("preserveDestinationOnStart: true keeps the destination intact when the download is aborted (resolves null)", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				fs.set(dest.uri, "dir")
				fs.set(`${dest.uri}/keep.txt`, new Uint8Array([1]))
				const item = makeDirItem("dir-uuid")
				const controller = new AbortController()

				mockDownloadDirRecursively.mockImplementationOnce(async () => {
					controller.abort()

					throw new Error("Aborted")
				})

				const result = await transfers.download({
					item,
					destination: dest,
					signal: controller.signal,
					preserveDestinationOnStart: true
				})

				expect(result).toBeNull()
				expect(fs.has(`${dest.uri}/keep.txt`)).toBe(true)
			})

			it("default (no preserveDestinationOnStart) deletes an existing destination before the SDK call and again on a non-abort failure", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				fs.set(dest.uri, "dir")
				fs.set(`${dest.uri}/keep.txt`, new Uint8Array([1]))
				const item = makeDirItem("dir-uuid")
				let existedAtSdkCall: boolean | null = null

				mockDownloadDirRecursively.mockImplementationOnce(async () => {
					existedAtSdkCall = fs.has(`${dest.uri}/keep.txt`)
				})

				await transfers.download({
					item,
					destination: dest
				})

				expect(existedAtSdkCall).toBe(false)
				expect(fs.has(`${dest.uri}/keep.txt`)).toBe(false)

				// Failure-path cleanup: partial bytes the SDK wrote before failing are deleted too
				// (non-offline callers download into a disposable destination).
				mockDownloadDirRecursively.mockImplementationOnce(async () => {
					fs.set(dest.uri, "dir")
					fs.set(`${dest.uri}/partial.txt`, new Uint8Array([1]))

					throw new Error("dir download failed")
				})

				await expect(
					transfers.download({
						item,
						destination: dest
					})
				).rejects.toThrow("dir download failed")

				expect(fs.has(`${dest.uri}/partial.txt`)).toBe(false)
				expect(fs.has(dest.uri)).toBe(false)
			})

			it("returns null (not a non-null result) when directory download is aborted", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				const item = makeDirItem("dir-uuid")
				const controller = new AbortController()

				mockDownloadDirRecursively.mockImplementation(async () => {
					controller.abort()

					throw new Error("Aborted")
				})

				const result = await transfers.download({
					item,
					destination: dest,
					signal: controller.signal
				})

				expect(result).toBeNull()
			})

			it("registers and graceful-aborts a directory download with external signal", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				const item = makeDirItem("dir-uuid")
				const controller = new AbortController()

				mockSetTransfers.mockClear()

				mockDownloadDirRecursively.mockImplementation(async () => {
					controller.abort()

					throw new Error("Aborted")
				})

				const result = await transfers.download({
					item,
					destination: dest,
					signal: controller.signal
				})

				expect(result).toBeNull()
				expect(mockSetTransfers).toHaveBeenCalled()
			})

			it("writes the error to the store entry then removes the settled (errored) transfer and directory download throws a non-abort error", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				const item = makeDirItem("dir-uuid")
				const downloadError = new Error("dir download failed")

				mockDownloadDirRecursively.mockRejectedValueOnce(downloadError)

				type ErroredEntry = { type: string; errors: { unknown: Error[]; download: unknown[] } }
				const snapshots: { type: string; unknownCount: number }[][] = []

				mockSetTransfers.mockImplementation((fn: unknown) => {
					if (typeof fn === "function") {
						mockTransfersState.transfers = (fn as (prev: unknown[]) => unknown[])(mockTransfersState.transfers)
					} else {
						mockTransfersState.transfers = fn as unknown[]
					}

					// Project to a bigint-free shape — the download entries embed bigint-laden DriveItems
					// that JSON.stringify cannot serialize.
					snapshots.push(
						(mockTransfersState.transfers as ErroredEntry[]).map(t => ({
							type: t.type,
							unknownCount: t.errors.unknown.length
						}))
					)
				})

				await expect(
					transfers.download({
						item,
						destination: dest
					})
				).rejects.toThrow("dir download failed")

				await new Promise(res => setTimeout(res, 0))

				const erroredSnapshot = snapshots.find(snapshot =>
					snapshot.some(t => t.type === "downloadDirectory" && t.unknownCount === 1)
				)

				expect(erroredSnapshot).toBeDefined()

				const finalEntry = (mockTransfersState.transfers as ErroredEntry[]).find(t => t.type === "downloadDirectory")

				expect(finalEntry).toBeUndefined()
			})

			// A cache miss on the parent's share context is NO LONGER a hard failure when the item
			// itself carries its sharingRole (the listing path stamps the parent's role onto the child). The
			// download recovers using item.data.sharingRole instead of throwing.
			it("falls back to the item's own sharingRole when the parent share context is not cached", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				const sharedDirItem = {
					type: "sharedDirectory" as const,
					data: {
						inner: {
							parent: { tag: "Uuid", inner: ["missing-parent-uuid"] },
							uuid: "shared-dir-uuid"
						},
						sharingRole: "item-share-info"
					}
				}

				mockUnwrapParentUuid.mockReturnValue("missing-parent-uuid")

				// Ensure the cache does NOT have the parent entry — Map is a fresh instance per describe block.
				const cacheMap = (cache as any).directoryUuidToAnySharedDirWithContext as Map<string, unknown>

				cacheMap.clear()

				const result = await transfers.download({
					item: sharedDirItem as any,
					destination: dest
				})

				expect(mockDownloadDirRecursively).toHaveBeenCalledTimes(1)
				expect(result).not.toBeNull()

				// The targeted dir is the CHILD itself, and shareInfo was borrowed from the item's own role.
				const targetDir = mockDownloadDirRecursively.mock.calls[0]?.[2] as any
				const sharedCtx = targetDir.inner[0]

				expect(sharedCtx.shareInfo).toBe("item-share-info")
				expect(sharedCtx.dir.tag).toBe("Dir")
				expect(sharedCtx.dir.inner[0]).toBe(sharedDirItem.data)
			})

			// Only when NEITHER the cached parent NOR the item carries a share context do we still
			// throw — with a clearer, retryable message (open the shared dir once, then retry).
			it("throws a clearer retryable error when neither the cache nor the item carries the share context", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				const sharedDirItem = {
					type: "sharedDirectory" as const,
					data: {
						inner: {
							parent: { tag: "Uuid", inner: ["missing-parent-uuid"] },
							uuid: "shared-dir-uuid"
						}
						// no sharingRole on the item
					}
				}

				mockUnwrapParentUuid.mockReturnValue("missing-parent-uuid")

				const cacheMap = (cache as any).directoryUuidToAnySharedDirWithContext as Map<string, unknown>

				cacheMap.clear()

				await expect(
					transfers.download({
						item: sharedDirItem as any,
						destination: dest
					})
				).rejects.toThrow("Shared directory is missing its share context. Open the shared directory once, then retry.")
			})

			it("resolves the sharedRootDirectory targetDir branch without throwing", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				const sharedRootItem = {
					type: "sharedRootDirectory" as const,
					data: {
						uuid: "shared-root-uuid",
						sharingRole: "owner"
					}
				}

				const result = await transfers.download({
					item: sharedRootItem as any,
					destination: dest
				})

				expect(mockDownloadDirRecursively).toHaveBeenCalledTimes(1)
				expect(result).not.toBeNull()
			})

			it("hands a caller's directoryContext to the SDK in place of the item's own", async () => {
				const item = { type: "directory" as const, data: { uuid: "dir-uuid" } }
				const directoryContext = { tag: "Linked", inner: [{ dir: "dir", link: "link" }] }

				await transfers.download({
					item: item as any,
					destination: new FsDirectory("file:///document/destdir"),
					directoryContext: directoryContext as any
				})
				await transfers.download({
					item: item as any,
					destination: new FsDirectory("file:///document/destdir")
				})

				expect(mockDownloadDirRecursively.mock.calls[0]?.[2]).toBe(directoryContext)
				expect((mockDownloadDirRecursively.mock.calls[1]?.[2] as any).tag).toBe("Normal")
			})

			// Regression: a sharedDirectory (non-root) download must target the CHILD directory itself
			// (item.data), borrowing only the shareInfo from the cached parent — NOT the parent's whole
			// AnySharedDirWithContext, which would download the parent's (larger) tree.
			it("targets the child directory (item.data), not the parent, for a sharedDirectory download", async () => {
				const dest = new FsDirectory("file:///document/destdir")
				const sharedDirItem = {
					type: "sharedDirectory" as const,
					data: {
						inner: {
							parent: { tag: "Uuid", inner: ["parent-uuid"] },
							uuid: "shared-dir-uuid"
						},
						sharingRole: "owner"
					}
				}

				mockUnwrapParentUuid.mockReturnValue("parent-uuid")

				// Seed the cache with the PARENT's shared-dir context (a distinct uuid/shareInfo).
				const parentSharedDirWithContext = {
					dir: { tag: "Root", inner: [{ inner: { uuid: "parent-uuid" } }] },
					shareInfo: "parent-share-info"
				}
				const cacheMap = (cache as any).directoryUuidToAnySharedDirWithContext as Map<string, unknown>

				cacheMap.clear()
				cacheMap.set("parent-uuid", parentSharedDirWithContext)

				await transfers.download({
					item: sharedDirItem as any,
					destination: dest
				})

				expect(mockDownloadDirRecursively).toHaveBeenCalledTimes(1)

				// downloadDirRecursively(path, callbacks, targetDir, future, opts) — targetDir is arg index 2.
				const targetDir = mockDownloadDirRecursively.mock.calls[0]?.[2] as any

				// AnyDirWithContext.Shared wrapping AnySharedDirWithContext.new({ dir, shareInfo }).
				expect(targetDir.tag).toBe("Shared")

				const sharedCtx = targetDir.inner[0]

				// shareInfo is borrowed from the cached PARENT...
				expect(sharedCtx.shareInfo).toBe("parent-share-info")

				// ...but the targeted dir is the CHILD (item.data) wrapped in AnySharedDir.Dir, NOT the parent.
				expect(sharedCtx.dir.tag).toBe("Dir")
				expect(sharedCtx.dir.inner[0].inner.uuid).toBe("shared-dir-uuid")
				expect(sharedCtx.dir.inner[0]).toBe(sharedDirItem.data)
			})
		})
	})

	// pauseAll()/resumeAll() must iterate the live transfers' PER-TRANSFER signals, NOT toggle
	// the global signal. Each transfer's SDK pause state is the composite of (global, per-transfer) and
	// the store `paused` flag is flipped from both inputs; driving the global input alone leaves the
	// store flag and the composite incoherent (a later per-row resume reports "running" while the SDK
	// stays paused) and leaves the global input sticky-paused for future programmatic transfers.
	describe("pauseAll and resumeAll", () => {
		it("pauseAll/resumeAll iterate each live transfer's pause/resume — not the global signal", () => {
			// After beforeEach, cancelAll() has created a fresh MockPauseSignal. It is the last
			// entry in createdPauseSignalInstances (the tracker is a plain array, not a vi.fn(),
			// so vi.clearAllMocks() does not reset it).
			const globalSignal = createdPauseSignalInstances[createdPauseSignalInstances.length - 1]

			expect(globalSignal).toBeDefined()

			const a = { id: "a", type: "uploadFile", pause: vi.fn(), resume: vi.fn() }
			const b = { id: "b", type: "downloadFile", pause: vi.fn(), resume: vi.fn() }

			mockTransfersState.transfers = [a, b]

			transfers.pauseAll()

			expect(a.pause).toHaveBeenCalledTimes(1)
			expect(b.pause).toHaveBeenCalledTimes(1)

			transfers.resumeAll()

			expect(a.resume).toHaveBeenCalledTimes(1)
			expect(b.resume).toHaveBeenCalledTimes(1)

			// The global signal must be left untouched — toggling it would make it sticky-paused for
			// any future programmatic upload/download whose composite includes it.
			expect(globalSignal?.isPaused()).toBe(false)
		})

		it("pauseAll/resumeAll are no-ops (and do not throw) when there are no live transfers", () => {
			mockTransfersState.transfers = []

			expect(() => transfers.pauseAll()).not.toThrow()
			expect(() => transfers.resumeAll()).not.toThrow()
		})

		// The core desync the fix prevents: after a global pause, a single per-row resume() would leave
		// the store flag "running" while the composite stays paused. Iterating per-transfer keeps the
		// store flag and the per-transfer signal coherent, so resuming one row truly resumes it.
		it("a per-row resume after pauseAll genuinely resumes that transfer (no sticky-global desync)", () => {
			const resumed = { id: "a", type: "uploadFile", pause: vi.fn(), resume: vi.fn() }

			mockTransfersState.transfers = [resumed]

			transfers.pauseAll()

			expect(resumed.pause).toHaveBeenCalledTimes(1)

			// Resuming the single row drives its own per-transfer signal — no leftover global pause input
			// can hold the composite paused, because pauseAll() never touched the global signal.
			resumed.resume()

			expect(resumed.resume).toHaveBeenCalledTimes(1)
		})
	})

	// Settle honesty: a directory transfer that RESOLVES while having accumulated per-entry
	// errors (via the SDK error callbacks) must settle as "completedWithErrors", not "succeeded" —
	// and a clean resolution stays "succeeded" with errorCount 0.
	describe("settle honesty (completedWithErrors)", () => {
		it("settles a resolved directory download with accumulated entry errors as completedWithErrors", async () => {
			const dest = new FsDirectory("file:///document/destdir")
			const item = makeDirItem("dir-uuid")
			const entryError = { error: { message: () => "entry failed" }, path: "/document/destdir/f.txt" }

			mockDownloadDirRecursively.mockImplementationOnce(async (_path: string, callbacks: any) => {
				callbacks.onDownloadErrors([entryError])
			})

			const result = await transfers.download({
				item,
				destination: dest
			})

			expect(result).not.toBeNull()

			// Let the deferred removal/append .then() microtask flush.
			await new Promise(res => setTimeout(res, 0))

			expect(mockAddFinishedTransfer).toHaveBeenCalledTimes(1)
			expect(mockAddFinishedTransfer).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "downloadDirectory",
					outcome: "completedWithErrors",
					errorCount: 1
				})
			)

			// The settled entry is still removed from the active store (no floating-bar leak).
			const finalEntry = (mockTransfersState.transfers as { type: string }[]).find(t => t.type === "downloadDirectory")

			expect(finalEntry).toBeUndefined()
		})

		it("settles a resolved directory upload with accumulated entry errors as completedWithErrors", async () => {
			const dir = new FsDirectory("file:///document/testdir")
			fs.set(dir.uri, "dir")
			const parent = makeParentDir("parent-uuid")
			const entryError = { error: { message: () => "entry failed" }, path: "/document/testdir/f.txt" }

			mockUploadDirRecursively.mockImplementationOnce(async (_path: string, callbacks: any) => {
				callbacks.onUploadErrors([entryError])
			})

			const result = await transfers.upload({
				localFileOrDir: dir,
				parent
			})

			expect(result).not.toBeNull()

			await new Promise(res => setTimeout(res, 0))

			expect(mockAddFinishedTransfer).toHaveBeenCalledTimes(1)
			expect(mockAddFinishedTransfer).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "uploadDirectory",
					outcome: "completedWithErrors",
					errorCount: 1
				})
			)

			const finalEntry = (mockTransfersState.transfers as { type: string }[]).find(t => t.type === "uploadDirectory")

			expect(finalEntry).toBeUndefined()
		})

		it("upload rows carry the EFFECTIVE remote name — the supplied override, not a staged tmp source's random one", async () => {
			// Staged sources (share intents, scanned documents) upload from tmp files with
			// random/uuid names; the row and the finished snapshot must show the real name.
			const file = new FsFile("file:///tmp/2f1a9c3e-7b.tmp")
			fs.set(file.uri, new Uint8Array([1, 2, 3]))
			const parent = makeParentDir("parent-uuid")

			const stateSnapshots: unknown[][] = []

			mockSetTransfers.mockImplementation((fn: unknown) => {
				const next =
					typeof fn === "function" ? (fn as (prev: unknown[]) => unknown[])(mockTransfersState.transfers) : (fn as unknown[])

				stateSnapshots.push([...next])
				mockTransfersState.transfers = next
			})

			mockUploadFile.mockImplementationOnce(async () => ({
				uuid: "uploaded-file-uuid",
				parent: { tag: "Uuid", inner: ["parent-uuid"] }
			}))

			await transfers.upload({
				localFileOrDir: file,
				parent,
				name: "Vacation Photo.jpg"
			})

			const liveEntry = stateSnapshots.flat().find(t => (t as { type?: string }).type === "uploadFile") as { name: string }

			expect(liveEntry.name).toBe("Vacation Photo.jpg")

			await new Promise(res => setTimeout(res, 0))

			expect(mockAddFinishedTransfer).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "uploadFile",
					name: "Vacation Photo.jpg"
				})
			)
		})

		it("upload rows fall back to the local file name when no override is supplied", async () => {
			const file = new FsFile("file:///document/report.pdf")
			fs.set(file.uri, new Uint8Array([1]))
			const parent = makeParentDir("parent-uuid")

			const stateSnapshots: unknown[][] = []

			mockSetTransfers.mockImplementation((fn: unknown) => {
				const next =
					typeof fn === "function" ? (fn as (prev: unknown[]) => unknown[])(mockTransfersState.transfers) : (fn as unknown[])

				stateSnapshots.push([...next])
				mockTransfersState.transfers = next
			})

			mockUploadFile.mockImplementationOnce(async () => ({
				uuid: "uploaded-file-uuid",
				parent: { tag: "Uuid", inner: ["parent-uuid"] }
			}))

			await transfers.upload({
				localFileOrDir: file,
				parent
			})

			const liveEntry = stateSnapshots.flat().find(t => (t as { type?: string }).type === "uploadFile") as { name: string }

			expect(liveEntry.name).toBe("report.pdf")
		})

		it("settles a cleanly resolved directory download as succeeded with errorCount 0", async () => {
			const dest = new FsDirectory("file:///document/destdir")
			const item = makeDirItem("dir-uuid")

			const result = await transfers.download({
				item,
				destination: dest
			})

			expect(result).not.toBeNull()

			await new Promise(res => setTimeout(res, 0))

			expect(mockAddFinishedTransfer).toHaveBeenCalledTimes(1)
			expect(mockAddFinishedTransfer).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "downloadDirectory",
					outcome: "succeeded",
					errorCount: 0
				})
			)
		})

		it("does not append a finished snapshot for an aborted directory download (dropped silently)", async () => {
			const dest = new FsDirectory("file:///document/destdir")
			const item = makeDirItem("dir-uuid")
			const controller = new AbortController()

			mockDownloadDirRecursively.mockImplementationOnce(async (_path: string, callbacks: any) => {
				// Accumulate an entry error, then abort — abort wins, no snapshot.
				callbacks.onDownloadErrors([{ error: { message: () => "entry failed" }, path: "/x" }])
				controller.abort()

				throw new Error("Aborted")
			})

			const result = await transfers.download({
				item,
				destination: dest,
				signal: controller.signal
			})

			expect(result).toBeNull()

			await new Promise(res => setTimeout(res, 0))

			expect(mockAddFinishedTransfer).not.toHaveBeenCalled()
		})
	})

	describe("cancelAll", () => {
		it("aborts an in-flight transfer when cancelAll is called mid-upload", async () => {
			const file = new FsFile("file:///document/test.txt")
			fs.set(file.uri, new Uint8Array([1, 2, 3]))
			const parent = makeParentDir("parent-uuid")

			// uploadFile hangs until the abort signal fires.
			mockUploadFile.mockImplementation(
				(_opts: unknown, _path: string, _cb: unknown, _future: unknown, opts: { signal: AbortSignal }) => {
					return new Promise<never>((_resolve, reject) => {
						opts.signal.addEventListener("abort", () => reject(new Error("Aborted")), { once: true })
					})
				}
			)

			const uploadPromise = transfers.upload({
				localFileOrDir: file,
				parent
			})

			// Give the upload a tick to reach the awaited SDK call.
			await new Promise(res => setTimeout(res, 0))

			transfers.cancelAll()

			const result = await uploadPromise

			expect(result).toBeNull()
		})
	})

	it("scopeSignal follows the scope a transfer runs under: leaving the app reaches only the foreground one", () => {
		const foreground = transfers.scopeSignal(false)
		const background = transfers.scopeSignal(true)

		transfers.cancelForegroundTransfers()

		expect(foreground.aborted).toBe(true)
		expect(background.aborted).toBe(false)

		transfers.cancelAll()

		expect(background.aborted).toBe(true)
		expect(transfers.scopeSignal(false).aborted).toBe(false)
		expect(transfers.scopeSignal(true).aborted).toBe(false)
	})

	it("cancelAllSignal answers to Cancel all alone", () => {
		const signal = transfers.cancelAllSignal()

		transfers.cancelForegroundTransfers()

		expect(signal.aborted).toBe(false)

		transfers.cancelAll()

		expect(signal.aborted).toBe(true)
		expect(transfers.cancelAllSignal().aborted).toBe(false)
	})

	describe("copies", () => {
		it("run under the foreground scope: cancelAll and cancelForegroundTransfers both reach them", () => {
			const first = transfers.copyScopeSignal()

			transfers.cancelForegroundTransfers()

			expect(first.aborted).toBe(true)

			const second = transfers.copyScopeSignal()

			transfers.cancelAll()

			expect(second.aborted).toBe(true)
			expect(transfers.copyScopeSignal().aborted).toBe(false)
		})

		it("endSession moves the epoch a copy checks before any late side effect", () => {
			const before = transfers.sessionEpoch

			transfers.endSession()

			expect(transfers.sessionEpoch).toBe(before + 1)
		})

		it("awaitCopiesSettled resolves as soon as the tracked copies settle", async () => {
			let settle: () => void = () => {}

			transfers.trackCopy(
				new Promise<void>(resolve => {
					settle = resolve
				})
			)

			const waited = transfers.awaitCopiesSettled(60_000)

			settle()

			await expect(waited).resolves.toBeUndefined()
		})

		it("awaitCopiesSettled gives up after its timeout on a copy that never settles", async () => {
			vi.useFakeTimers()

			let settle: () => void = () => {}

			try {
				transfers.trackCopy(
					new Promise<void>(resolve => {
						settle = resolve
					})
				)

				const waited = transfers.awaitCopiesSettled(6000)
				let done = false

				void waited.then(() => {
					done = true
				})

				await vi.advanceTimersByTimeAsync(5999)

				expect(done).toBe(false)

				await vi.advanceTimersByTimeAsync(1)

				expect(done).toBe(true)
			} finally {
				settle()
				await vi.advanceTimersByTimeAsync(0)
				vi.useRealTimers()
			}
		})

		it("awaitCopiesSettled returns at once with nothing tracked", async () => {
			await expect(transfers.awaitCopiesSettled(6000)).resolves.toBeUndefined()
		})
	})

	describe("cancelForegroundTransfers", () => {
		it("aborts a foreground-scoped upload but leaves a background-scoped upload running", async () => {
			const fgFile = new FsFile("file:///document/fg.txt")
			const bgFile = new FsFile("file:///document/bg.txt")
			fs.set(fgFile.uri, new Uint8Array([1]))
			fs.set(bgFile.uri, new Uint8Array([2]))
			const parent = makeParentDir("parent-uuid")

			mockUploadFile.mockImplementation(
				(_opts: unknown, _path: string, _cb: unknown, _future: unknown, opts: { signal: AbortSignal }) => {
					return new Promise<never>((_resolve, reject) => {
						opts.signal.addEventListener("abort", () => reject(new Error("Aborted")), { once: true })
					})
				}
			)

			const fgPromise = transfers.upload({ localFileOrDir: fgFile, parent })
			const bgPromise = transfers.upload({ localFileOrDir: bgFile, parent, background: true })

			await new Promise(res => setTimeout(res, 0))

			transfers.cancelForegroundTransfers()

			expect(await fgPromise).toBeNull()

			const pending = Symbol("pending")
			const raced = await Promise.race([bgPromise, new Promise(res => setTimeout(() => res(pending), 0))])
			expect(raced).toBe(pending)

			transfers.cancelAll()
			expect(await bgPromise).toBeNull()
		})
	})
})

describe("a transfer stopped by the app leaving the foreground", () => {
	const rowAbort = () => (mockTransfersState.transfers as { abort: () => void }[])[0]?.abort()
	const outcomes = () => mockAddFinishedTransfer.mock.calls.map(([finished]) => finished.outcome)
	const hang = (_a: unknown, _b: unknown, _c: unknown, _d: unknown, opts: { signal: AbortSignal }) =>
		new Promise<never>((_resolve, reject) => {
			if (opts.signal.aborted) {
				reject(new Error("Aborted"))
			}

			opts.signal.addEventListener("abort", () => reject(new Error("Aborted")), { once: true })
		})

	const upload = (params: Partial<Parameters<typeof transfers.upload>[0]> = {}) => {
		const file = new FsFile("file:///document/test.txt")

		fs.set(file.uri, new Uint8Array([1]))

		return transfers.upload({ localFileOrDir: file, parent: makeParentDir("parent-uuid"), ...params })
	}

	const tick = () => new Promise(res => setTimeout(res, 0))

	beforeEach(() => {
		fs.clear()
		transfers.cancelAll()
		mockTransfersState.transfers = []
		vi.clearAllMocks()
		mockSetTransfers.mockImplementation((fn: any) => {
			mockTransfersState.transfers = fn(mockTransfersState.transfers)
		})
		mockUploadFile.mockReset().mockImplementation(hang)
		mockDownloadFileToPath.mockReset().mockImplementation(hang)
		mockFileCacheHas.mockResolvedValue(false)
	})

	it("stays in the finished list as interrupted, uploads and downloads alike", async () => {
		const settled = Promise.all([
			upload(),
			upload({ signal: transfers.cancelAllSignal() }),
			// A caller that read the same scope when its work began.
			upload({ signal: transfers.scopeSignal(false) }),
			transfers.download({ item: makeFileItem("f"), destination: new FsFile("file:///document/down.txt") })
		])

		await tick()
		transfers.cancelForegroundTransfers()

		expect(await settled).toEqual([null, null, null, null])

		await tick()

		expect(outcomes()).toEqual(["interrupted", "interrupted", "interrupted", "interrupted"])
		expect(mockTransfersState.transfers).toHaveLength(0)
	})

	it("also when it had not started yet", async () => {
		const signal = transfers.scopeSignal(false)

		transfers.cancelForegroundTransfers()

		expect(await upload({ signal })).toBeNull()

		await tick()

		expect(outcomes()).toEqual(["interrupted"])
	})

	it.each([
		["cancelled in its row first", {}, () => rowAbort()],
		["cancelled with all others first", {}, () => transfers.cancelAll()],
		["work an engine repeats", { automatic: true }, () => {}]
	] as const)("leaves no trace when %s", async (_, params, first) => {
		const settled = upload(params)

		await tick()
		first()
		transfers.cancelForegroundTransfers()

		expect(await settled).toBeNull()

		await tick()

		expect(mockAddFinishedTransfer).not.toHaveBeenCalled()
		expect(mockTransfersState.transfers).toHaveLength(0)
	})

	it("leaves no trace when its caller had cancelled it", async () => {
		const caller = new AbortController()
		const settled = upload({ signal: caller.signal })

		await tick()
		caller.abort()
		transfers.cancelForegroundTransfers()
		await settled
		await tick()

		expect(mockAddFinishedTransfer).not.toHaveBeenCalled()
	})

	it("counts as uploaded when it had made it", async () => {
		mockUploadFile.mockReset().mockImplementation(async () => {
			transfers.cancelForegroundTransfers()

			return { uuid: "own", size: 1n, parent: { tag: "Uuid", inner: ["parent-uuid"] } }
		})

		expect(await upload()).not.toBeNull()

		await tick()

		expect(outcomes()).toEqual(["succeeded"])
	})

	it("tells listeners of the scope why", () => {
		const signal = transfers.scopeSignal(false)

		transfers.cancelForegroundTransfers()

		expect(signal.reason).toBe(LEFT_FOREGROUND)
	})
})

describe("shouldRemoveSettledTransfer", () => {
	it("removes a transfer that succeeded", () => {
		expect(shouldRemoveSettledTransfer({ succeeded: true, aborted: false, hasErrors: false })).toBe(true)
	})

	it("removes a transfer that was aborted", () => {
		expect(shouldRemoveSettledTransfer({ succeeded: false, aborted: true, hasErrors: false })).toBe(true)
	})

	it("removes a transfer that settled with errors (the previously-leaked case)", () => {
		expect(shouldRemoveSettledTransfer({ succeeded: false, aborted: false, hasErrors: true })).toBe(true)
	})

	it("keeps a still-running transfer (none of succeeded/aborted/errored)", () => {
		expect(shouldRemoveSettledTransfer({ succeeded: false, aborted: false, hasErrors: false })).toBe(false)
	})

	it("removes when more than one terminal condition is true", () => {
		expect(shouldRemoveSettledTransfer({ succeeded: true, aborted: true, hasErrors: true })).toBe(true)
		expect(shouldRemoveSettledTransfer({ succeeded: false, aborted: true, hasErrors: true })).toBe(true)
	})
})
