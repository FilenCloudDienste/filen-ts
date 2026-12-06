import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, onlineManager } from "@tanstack/react-query"
import type { AnyFile, UuidStr } from "@filen/sdk-rs"
import type { DriveItem } from "@/features/drive/lib/item"
import type { ErrorDTO } from "@/lib/sdk/errors"
import type { FsaSaveTarget, SaveTarget, SwSaveTarget } from "@/features/drive/lib/saveDownload"

// Mock boundaries mirror upload.test.ts's own mock boundary: the worker client and query
// client are unresolvable/unwanted under node vitest, and sonner is mocked to assert the summary
// toast without a mounted <Toaster/>. features/drive/lib/saveDownload.ts is ALSO mocked here — runDownload
// calls its real `saveDownload`/`isPickerCancelled` directly (they are not part of RunDownloadDeps),
// so this file controls them the same way it controls the sdk client; saveDownload.test.ts is
// where saveDownload's OWN mechanism-picking and SW-protocol correctness are proven.
const { downloadFileToWriter, cancelTransfer, toStringified, setProgressSink } = vi.hoisted(() => ({
	setProgressSink: vi.fn(),
	downloadFileToWriter: vi.fn(),
	cancelTransfer: vi.fn(),
	toStringified: vi.fn()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { downloadFileToWriter, cancelTransfer, toStringified, setProgressSink } }))

const { saveDownloadMock, isPickerCancelledMock, triggerSwDownloadMock, saveBlobMock } = vi.hoisted(() => ({
	saveDownloadMock: vi.fn(),
	isPickerCancelledMock: vi.fn(),
	triggerSwDownloadMock: vi.fn(),
	saveBlobMock: vi.fn()
}))

// The real pipeToPickedFile runs; only the picking and the service-worker hand-off are faked.
vi.mock("@/features/drive/lib/saveDownload", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/saveDownload")>()),
	saveDownload: saveDownloadMock,
	isPickerCancelled: isPickerCancelledMock,
	triggerSwDownload: triggerSwDownloadMock,
	saveBlob: saveBlobMock
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

const { toastSuccess, toastError } = vi.hoisted(() => ({ toastSuccess: vi.fn(), toastError: vi.fn() }))

vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError } }))

// The start toast renders a router link, which needs the mounted app; this file asserts only that it is said.
const { toastTransferStarted } = vi.hoisted(() => ({ toastTransferStarted: vi.fn() }))

vi.mock("@/features/transfers/lib/transferStartToast", () => ({ toastTransferStarted }))

// The real zip orchestration (runZipDownload/narrowToZipItems/etc.) lives in, and is unit-tested by,
// downloadZip.test.ts — this file only needs to prove startDownloads ROUTES to it, so the whole
// module is replaced with a spy rather than exercising the real zip path here too.
const { startZipDownloadMock } = vi.hoisted(() => ({ startZipDownloadMock: vi.fn() }))

vi.mock("@/features/drive/lib/downloadZip", () => ({ startZipDownload: startZipDownloadMock }))

// On desktop the native host downloads; its own wiring is nativeTransfers.test.ts's.
const { nativeTransfersAvailable, startNativeDownloads } = vi.hoisted(() => ({
	nativeTransfersAvailable: vi.fn(() => false),
	startNativeDownloads: vi.fn((_items: DriveItem[]) => Promise.resolve())
}))

vi.mock("@/features/transfers/lib/nativeHost", () => ({ nativeTransfersAvailable, startNativeDownloads }))

// The desktop app's offline store: the files it holds a copy of.
const { storedFiles } = vi.hoisted(() => ({ storedFiles: new Set<string>() }))

vi.mock("@/features/offline/lib/offlineStore", () => ({ isStoredFile: (uuid: string) => storedFiles.has(uuid) }))

import {
	runDownload,
	narrowToAnyFile,
	defaultDownloadDeps,
	startDownloads,
	needsZip,
	type RunDownloadDeps
} from "@/features/drive/lib/download"
import { useTransfersStore, type Transfer, type TerminalStatus } from "@/features/transfers/store/useTransfersStore"
import { clearPreviewCache, loadPreviewBytes } from "@/features/preview/lib/previewCache"
import { cancelTransfers } from "@/features/transfers/lib/control"

const PARENT_UUID = "22222222-2222-2222-2222-222222222222" as UuidStr
let uuidCounter = 0

function nextUuid(): UuidStr {
	uuidCounter += 1

	return `${uuidCounter.toString().padStart(8, "0")}-0000-0000-0000-000000000000` as UuidStr
}

function fileItem(params: { uuid?: UuidStr; name?: string; size?: bigint } = {}): DriveItem {
	const uuid = params.uuid ?? nextUuid()
	const name = params.name ?? `file-${uuid}`
	const size = params.size ?? 1_024n

	return {
		type: "file",
		data: {
			uuid,
			stableUUID: undefined,
			parent: PARENT_UUID,
			size,
			favorited: false,
			region: "de-1",
			bucket: "filen-1",
			timestamp: 1_700_000_000_000n,
			chunks: 1n,
			canMakeThumbnail: false,
			meta: { type: "decoded", data: { name, mime: "application/pdf", modified: 0n, size, key: "key", version: 2 } },
			undecryptable: false,
			decryptedMeta: { name, mime: "application/pdf", modified: 0n, size, key: "key", version: 2 }
		}
	}
}

function dirItem(params: { uuid?: UuidStr; name?: string } = {}): DriveItem {
	const uuid = params.uuid ?? nextUuid()
	const name = params.name ?? `dir-${uuid}`

	return {
		type: "directory",
		data: {
			uuid,
			parent: PARENT_UUID,
			color: "default",
			timestamp: 1_700_000_000_000n,
			favorited: false,
			meta: { type: "decoded", data: { name } },
			size: 0n,
			undecryptable: false,
			decryptedMeta: { name }
		}
	}
}

function testFile(overrides: Partial<AnyFile> = {}): AnyFile {
	return {
		uuid: nextUuid(),
		stableUUID: undefined,
		meta: { type: "encrypted", data: "ciphertext" },
		parent: PARENT_UUID,
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: false,
		...overrides
	}
}

function sdkDto(kind: string): ErrorDTO {
	return { species: "sdk", kind, message: `${kind} message`, label: `${kind} label` }
}

// A real WritableStream (so pipeTo's teardown/close semantics are the genuine WHATWG behavior, not
// a hand-rolled stand-in) augmented with stub FSA convenience methods to satisfy
// FileSystemWritableFileStream's type — pipeTo never calls write()/seek()/truncate() itself (it uses
// the stream's own writer protocol via `sink`), so these three are never actually invoked here.
function fsaWritable(sink: UnderlyingSink<Uint8Array> = {}): FileSystemWritableFileStream {
	return Object.assign(new WritableStream<Uint8Array>(sink), {
		write: () => Promise.resolve(),
		seek: () => Promise.resolve(),
		truncate: () => Promise.resolve()
	})
}

// The picked file's handle; `remove` is what discarding a failed download's file calls.
function fsaHandle(remove = vi.fn(() => Promise.resolve())): FileSystemFileHandle {
	const unused = () => Promise.reject(new Error("unused"))

	return {
		kind: "file",
		name: "picked",
		createWritable: unused,
		getFile: unused,
		createSyncAccessHandle: unused,
		isSameEntry: unused,
		remove
	}
}

// A genuine per-call fsa SaveTarget (mirrors what handle.createWritable() returns) rather than a
// shared module-level one — downloadViaFsa's real pipe now runs to actual completion against this
// default (see the fsa sink close-failure describe block below), and a WritableStream is single-use:
// a shared instance would already be closed/aborted by whichever test in this file ran first.
function fsaTarget(): SaveTarget {
	return { kind: "fsa", handle: fsaHandle(), writable: fsaWritable() }
}

beforeEach(() => {
	vi.clearAllMocks()
	useTransfersStore.setState({ transfers: [], speedSamples: [] })
	saveDownloadMock.mockResolvedValue(fsaTarget())
	isPickerCancelledMock.mockReturnValue(false)
	startZipDownloadMock.mockResolvedValue(undefined)
})

afterEach(() => {
	vi.useRealTimers()
})

describe("narrowToAnyFile", () => {
	it("returns the file's data (structurally an AnyFile) for a file item", () => {
		const item = fileItem({ name: "a.txt", size: 10n })

		const file = narrowToAnyFile(item)

		expect(file.uuid).toBe(item.data.uuid)
		expect(file.size).toBe(10n)
	})

	it("throws for a directory item", () => {
		expect(() => narrowToAnyFile(dirItem())).toThrow()
	})
})

// ---------------------------------------------------------------------------
// runDownload — injected deps, no worker/query client; saveDownload/isPickerCancelled mocked at
// the module boundary (see the mock declarations above).
// ---------------------------------------------------------------------------

describe("runDownload (injected deps, save-download mocked)", () => {
	function makeHarness() {
		const download =
			vi.fn<(file: AnyFile, transferId: string, save: SaveTarget, onProgress: (bytes: bigint) => void) => Promise<void>>()
		const add = vi.fn<(t: Omit<Transfer, "paused">) => void>()
		const setProgress = vi.fn<(id: string, bytesTransferred: number) => void>()
		const settle = vi.fn<(id: string, status: TerminalStatus, error?: ErrorDTO) => void>()
		const remove = vi.fn<(id: string) => void>()
		const deps: RunDownloadDeps = { download, store: { add, setProgress, settle, remove } }

		return { deps, download, add, setProgress, settle, remove }
	}

	it("adds a downloading transfer (parentUuid null, size narrowed to a number) before calling download", async () => {
		const h = makeHarness()
		h.download.mockResolvedValue(undefined)

		await runDownload(h.deps, { item: fileItem({ name: "report.pdf", size: 2_048n }) })

		expect(h.add).toHaveBeenCalledTimes(1)
		expect(h.add.mock.calls[0]?.[0]).toMatchObject({
			direction: "download",
			name: "report.pdf",
			size: 2_048,
			bytesTransferred: 0,
			status: "downloading",
			parentUuid: null
		})
		expect(h.download).toHaveBeenCalledTimes(1)
	})

	it("resolves the save target using the item's decrypted name", async () => {
		const h = makeHarness()
		h.download.mockResolvedValue(undefined)

		await runDownload(h.deps, { item: fileItem({ name: "photo.png" }) })

		expect(saveDownloadMock).toHaveBeenCalledWith("photo.png")
	})

	it("settles done on success", async () => {
		const h = makeHarness()
		h.download.mockResolvedValue(undefined)

		const outcome = await runDownload(h.deps, { item: fileItem() })

		expect(outcome).toEqual({ status: "success" })
		expect(h.settle).toHaveBeenCalledWith(expect.any(String), "done")
	})

	it("reports the first progress notification through to store.setProgress, narrowed to a number", async () => {
		const h = makeHarness()
		h.download.mockImplementation((_file, _id, _save, onProgress) => {
			onProgress(512n)

			return Promise.resolve()
		})

		await runDownload(h.deps, { item: fileItem() })

		expect(h.setProgress).toHaveBeenCalledWith(expect.any(String), 512)
	})

	it("returns an error outcome and settles error on a non-cancel rejection", async () => {
		const h = makeHarness()
		const dto = sdkDto("Timeout")
		h.download.mockRejectedValue(dto)

		const outcome = await runDownload(h.deps, { item: fileItem() })

		expect(outcome).toEqual({ status: "error", dto })
		expect(h.settle).toHaveBeenCalledWith(expect.any(String), "error", dto)
	})

	it("keeps a re-run's origin on its failed row's payload", async () => {
		const h = makeHarness()
		const setRetry = vi.fn()
		const item = fileItem()
		h.download.mockRejectedValue(sdkDto("Reqwest"))

		await runDownload({ ...h.deps, store: { ...h.deps.store, setRetry } }, { item, origin: { autoRestarted: true } })

		expect(setRetry.mock.calls[0]?.slice(1)).toEqual([{ kind: "download", items: [item], autoRestarted: true }, undefined])
	})

	it("settles cancelled then removes the row on a Cancelled rejection, returning a clean success", async () => {
		const h = makeHarness()
		h.download.mockRejectedValue(sdkDto("Cancelled"))

		const outcome = await runDownload(h.deps, { item: fileItem() })

		expect(outcome).toEqual({ status: "success" })
		const id = h.settle.mock.calls[0]?.[0]
		expect(h.settle).toHaveBeenCalledWith(id, "cancelled")
		expect(h.remove).toHaveBeenCalledWith(id)
	})

	it("is a clean no-op (no store writes, no download call) when the user cancels the save picker", async () => {
		const h = makeHarness()
		saveDownloadMock.mockRejectedValue(new Error("aborted"))
		isPickerCancelledMock.mockReturnValue(true)

		const outcome = await runDownload(h.deps, { item: fileItem() })

		expect(outcome).toEqual({ status: "success" })
		expect(h.add).not.toHaveBeenCalled()
		expect(h.download).not.toHaveBeenCalled()
	})

	it("returns an error outcome (not a no-op) when saveDownload rejects for a real reason", async () => {
		const h = makeHarness()
		saveDownloadMock.mockRejectedValue(new Error("disk full"))
		isPickerCancelledMock.mockReturnValue(false)

		const outcome = await runDownload(h.deps, { item: fileItem() })

		expect(outcome.status).toBe("error")
		expect(h.add).not.toHaveBeenCalled()
	})

	it("returns an error outcome for a directory item without prompting a save dialog or touching the store", async () => {
		const h = makeHarness()

		const outcome = await runDownload(h.deps, { item: dirItem() })

		expect(outcome.status).toBe("error")
		expect(saveDownloadMock).not.toHaveBeenCalled()
		expect(h.add).not.toHaveBeenCalled()
		expect(h.download).not.toHaveBeenCalled()
	})
})

// ---------------------------------------------------------------------------
// defaultDownloadDeps.download — the real Comlink.transfer/Comlink.proxy + coordinated-teardown
// wiring, exercised against real WHATWG streams with only sdkApi.downloadFileToWriter mocked.
// ---------------------------------------------------------------------------

describe("defaultDownloadDeps.download — fsa branch", () => {
	it("pipes bytes written to the transferred writer through to the fsa sink", async () => {
		const written: Uint8Array[] = []
		const sinkAbort = vi.fn()
		const remove = vi.fn(() => Promise.resolve())
		const save: FsaSaveTarget = {
			kind: "fsa",
			handle: fsaHandle(remove),
			writable: fsaWritable({ write: chunk => void written.push(chunk), abort: sinkAbort })
		}

		downloadFileToWriter.mockImplementation(async (_file: AnyFile, _id: string, writer: WritableStream<Uint8Array>) => {
			const w = writer.getWriter()
			await w.write(new Uint8Array([1, 2, 3]))
			await w.close()
		})

		await defaultDownloadDeps.download(testFile(), "transfer-id", save, vi.fn())

		expect(written).toEqual([new Uint8Array([1, 2, 3])])
		expect(sinkAbort).not.toHaveBeenCalled()
		expect(remove).not.toHaveBeenCalled()
	})

	// The row's bytes come through the worker's one progress channel, registered ahead of the download,
	// rather than a callback of its own.
	it("reports through the worker's progress channel, opened before the download starts", async () => {
		const order: string[] = []

		setProgressSink.mockImplementation(() => {
			order.push("sink")

			return Promise.resolve()
		})
		downloadFileToWriter.mockImplementation(async (_file: AnyFile, _id: string, writer: WritableStream<Uint8Array>) => {
			order.push("download")
			await writer.getWriter().close()
		})
		// A fresh module graph, so the channel's open-once latch starts closed whatever ran earlier in this file.
		vi.resetModules()

		const { defaultDownloadDeps: fresh } = await import("@/features/drive/lib/download")

		await fresh.download(testFile(), "transfer-id", { kind: "fsa", handle: fsaHandle(), writable: fsaWritable() }, vi.fn())

		expect(downloadFileToWriter).toHaveBeenCalledWith(expect.anything(), "transfer-id", expect.anything())
		expect(order).toEqual(["sink", "download"])

		// Once for the page: a second download reuses the open channel.
		await fresh.download(testFile(), "transfer-id-2", { kind: "fsa", handle: fsaHandle(), writable: fsaWritable() }, vi.fn())

		expect(order).toEqual(["sink", "download", "download"])
		expect(setProgressSink).toHaveBeenCalledOnce()
	})

	it("tears down (aborts) the fsa sink when the worker call rejects — coordinated teardown", async () => {
		const sinkAbort = vi.fn()
		const remove = vi.fn(() => Promise.resolve())
		const save: FsaSaveTarget = { kind: "fsa", handle: fsaHandle(remove), writable: fsaWritable({ abort: sinkAbort }) }
		const dto = sdkDto("Cancelled")

		// Mirrors the SDK's own leave-writable-open-on-abort behavior: the worker call rejects without
		// ever closing the transferred writer.
		downloadFileToWriter.mockRejectedValue(dto)

		await expect(defaultDownloadDeps.download(testFile(), "transfer-id", save, vi.fn())).rejects.toEqual(dto)

		expect(sinkAbort).toHaveBeenCalledTimes(1)
		// The picker already created the file; a failed or cancelled download must not leave it empty on disk.
		expect(remove).toHaveBeenCalledTimes(1)
	})
})

// A genuine close/flush failure (disk full at close, a revoked handle) must not be mistaken for a
// finished download — exercised through the real runDownload + defaultDownloadDeps + store, since the
// injected-deps harness above fakes `download` entirely and can't reach this sink-level failure mode.
describe("runDownload (real defaultDownloadDeps) — fsa sink close failure", () => {
	it("settles error (not done) and returns an error outcome when the sink's close() rejects after a successful worker resolve", async () => {
		const closeError = new Error("disk full")
		const remove = vi.fn(() => Promise.resolve())
		const save: FsaSaveTarget = {
			kind: "fsa",
			handle: fsaHandle(remove),
			writable: fsaWritable({ close: () => Promise.reject(closeError) })
		}
		saveDownloadMock.mockResolvedValue(save)
		downloadFileToWriter.mockImplementation(async (_file: AnyFile, _id: string, writer: WritableStream<Uint8Array>) => {
			await writer.getWriter().close()
		})

		const outcome = await runDownload(defaultDownloadDeps, { item: fileItem() })

		expect(outcome.status).toBe("error")
		expect(useTransfersStore.getState().transfers[0]?.status).toBe("error")
		expect(remove).toHaveBeenCalledTimes(1)
	})
})

// The picked file changed on disk before its commit (a sync app, a scanner): written once more, downloading again.
describe("runDownload (real defaultDownloadDeps) — picked file changed on disk", () => {
	function changedOnDisk(): DOMException {
		return new DOMException("The state had changed since it was read from disk.", "InvalidStateError")
	}

	function changingTarget(retryClose: () => Promise<void>): { save: FsaSaveTarget; remove: ReturnType<typeof vi.fn> } {
		const remove = vi.fn(() => Promise.resolve())
		const handle = Object.assign(fsaHandle(remove), {
			createWritable: () => Promise.resolve(fsaWritable({ close: retryClose }))
		})

		return { save: { kind: "fsa", handle, writable: fsaWritable({ close: () => Promise.reject(changedOnDisk()) }) }, remove }
	}

	// Each run reports the whole file as the worker's progress channel would, after noting what the row showed.
	function downloadReporting(size: number, seen: number[]): void {
		downloadFileToWriter.mockImplementation(async (_file: AnyFile, id: string, writer: WritableStream<Uint8Array>) => {
			seen.push(useTransfersStore.getState().transfers.find(row => row.id === id)?.bytesTransferred ?? -1)
			useTransfersStore.getState().setProgress(id, size)
			await writer.getWriter().close()
		})
	}

	it("downloads again into a fresh writable and finishes, its progress restarted and never past the size", async () => {
		const { save, remove } = changingTarget(() => Promise.resolve())
		const seen: number[] = []

		saveDownloadMock.mockResolvedValue(save)
		downloadReporting(2_048, seen)

		const outcome = await runDownload(defaultDownloadDeps, { item: fileItem({ size: 2_048n }) })
		const row = useTransfersStore.getState().transfers[0]

		expect(outcome).toEqual({ status: "success" })
		expect(downloadFileToWriter).toHaveBeenCalledTimes(2)
		expect(seen).toEqual([0, 0])
		expect(row?.status).toBe("done")
		expect(row?.bytesTransferred).toBe(2_048)
		expect(remove).not.toHaveBeenCalled()
	})

	it("settles the row as DownloadSaveFailed and discards the file when the retry fails too", async () => {
		const { save, remove } = changingTarget(() => Promise.reject(changedOnDisk()))

		saveDownloadMock.mockResolvedValue(save)
		downloadReporting(1_024, [])

		const outcome = await runDownload(defaultDownloadDeps, { item: fileItem() })
		const row = useTransfersStore.getState().transfers[0]

		expect(outcome.status).toBe("error")
		expect(downloadFileToWriter).toHaveBeenCalledTimes(2)
		expect(row?.status).toBe("error")
		expect(row?.error?.kind).toBe("DownloadSaveFailed")
		expect(remove).toHaveBeenCalledOnce()
	})

	it("drops the row for a Cancel sent while the file is reopened, downloading nothing more", async () => {
		const remove = vi.fn(() => Promise.resolve())
		let rowId = ""
		const handle = Object.assign(fsaHandle(remove), {
			createWritable: () => {
				cancelTransfers([rowId])

				return Promise.resolve(fsaWritable())
			}
		})

		saveDownloadMock.mockResolvedValue({
			kind: "fsa",
			handle,
			writable: fsaWritable({ close: () => Promise.reject(changedOnDisk()) })
		} satisfies FsaSaveTarget)
		downloadFileToWriter.mockImplementation(async (_file: AnyFile, id: string, writer: WritableStream<Uint8Array>) => {
			rowId = id
			await writer.getWriter().close()
		})

		const outcome = await runDownload(defaultDownloadDeps, { item: fileItem() })

		expect(outcome).toEqual({ status: "success" })
		expect(downloadFileToWriter).toHaveBeenCalledOnce()
		expect(useTransfersStore.getState().transfers).toEqual([])
		expect(remove).toHaveBeenCalledOnce()
	})
})

describe("defaultDownloadDeps.download — sw branch", () => {
	it("delegates to triggerSwDownload for a sw target, never touching the worker op", async () => {
		triggerSwDownloadMock.mockResolvedValue(undefined)
		const save: SwSaveTarget = { kind: "sw", id: "id-1", url: "/sw/download/id-1", name: "a.txt" }
		const file = testFile()

		await defaultDownloadDeps.download(file, "transfer-id", save, vi.fn())

		expect(triggerSwDownloadMock).toHaveBeenCalledWith(file, save, "transfer-id", expect.any(Function))
		expect(downloadFileToWriter).not.toHaveBeenCalled()
	})
})

// A file the open preview holds whole is saved from those bytes, never fetched again.
describe("defaultDownloadDeps.download — bytes the preview already holds", () => {
	afterEach(() => {
		clearPreviewCache()
	})

	async function held(file: AnyFile): Promise<Uint8Array> {
		const bytes = new Uint8Array([4, 5, 6])

		await loadPreviewBytes("authed", file.uuid, bytes.length, () => Promise.resolve(bytes))

		return bytes
	}

	it("writes them to the picked file", async () => {
		const file = testFile()
		const bytes = await held(file)
		const write = vi.fn(() => Promise.resolve())
		const save: FsaSaveTarget = { kind: "fsa", handle: fsaHandle(), writable: Object.assign(fsaWritable(), { write }) }
		const onProgress = vi.fn()

		await defaultDownloadDeps.download(file, "transfer-id", save, onProgress)

		expect(write).toHaveBeenCalledWith(bytes)
		expect(onProgress).toHaveBeenCalledWith(3n)
		expect(downloadFileToWriter).not.toHaveBeenCalled()
	})

	it("saves them as a blob where there is no picker, without the service worker", async () => {
		const file = testFile()

		await held(file)
		await defaultDownloadDeps.download(
			file,
			"transfer-id",
			{ kind: "sw", id: "id-1", url: "/sw/download/id-1", name: "a.txt" },
			vi.fn()
		)

		expect(saveBlobMock).toHaveBeenCalledWith(expect.any(Blob), "a.txt")
		expect(triggerSwDownloadMock).not.toHaveBeenCalled()
	})

	it("discards the picked file when the write fails", async () => {
		const file = testFile()

		await held(file)

		const remove = vi.fn(() => Promise.resolve())
		const save: FsaSaveTarget = {
			kind: "fsa",
			handle: fsaHandle(remove),
			writable: Object.assign(fsaWritable(), { write: () => Promise.reject(new Error("disk full")) })
		}

		await expect(defaultDownloadDeps.download(file, "transfer-id", save, vi.fn())).rejects.toThrow("disk full")
		expect(remove).toHaveBeenCalled()
	})
})

describe("defaultDownloadDeps.cancel", () => {
	it("fires sdkApi.cancelTransfer for the given transferId", () => {
		defaultDownloadDeps.cancel?.("transfer-id")

		expect(cancelTransfer).toHaveBeenCalledWith("transfer-id")
	})
})

// ---------------------------------------------------------------------------
// startDownloads / startZipDownload — real runDownload + defaultDownloadDeps wiring.
// ---------------------------------------------------------------------------

describe("startDownloads (real runDownload + defaultDownloadDeps)", () => {
	it("is a no-op for an empty selection", async () => {
		await startDownloads([])

		expect(saveDownloadMock).not.toHaveBeenCalled()
		expect(toastSuccess).not.toHaveBeenCalled()
		expect(toastError).not.toHaveBeenCalled()
	})

	it("downloads a single file directly without a misleading success toast (the transfers row is the signal)", async () => {
		downloadFileToWriter.mockImplementation(async (_file: AnyFile, _id: string, writer: WritableStream<Uint8Array>) => {
			await writer.getWriter().close()
		})

		await startDownloads([fileItem({ name: "a.txt" })])

		expect(saveDownloadMock).toHaveBeenCalledTimes(1)
		expect(toastSuccess).not.toHaveBeenCalled()
		expect(toastError).not.toHaveBeenCalled()
	})

	// runDownload can't distinguish a picker-cancel from a real download (both resolve
	// {status:"success"}) — proves the fix never fires the misleading toast either way.
	it("produces no success toast when the user cancels the save picker (a clean no-op, not a download)", async () => {
		saveDownloadMock.mockRejectedValue(new Error("aborted"))
		isPickerCancelledMock.mockReturnValue(true)

		await startDownloads([fileItem()])

		expect(toastSuccess).not.toHaveBeenCalled()
		expect(toastError).not.toHaveBeenCalled()
	})

	it("toasts the failed item by name when the single download errors", async () => {
		downloadFileToWriter.mockRejectedValue(sdkDto("Timeout"))

		await startDownloads([fileItem({ name: "report.pdf" })])

		expect(toastError).toHaveBeenCalledTimes(1)
		expect(toastError.mock.lastCall?.[0]).toBe("Couldn't download report.pdf")
		// The app saved this one itself (and deleted the picked file), so there is nothing to point at.
		expect(toastError.mock.lastCall?.[1]).toBeUndefined()
		expect(toastSuccess).not.toHaveBeenCalled()
	})

	it("points at the browser's downloads list when a download the browser was saving fails", async () => {
		saveDownloadMock.mockResolvedValue({ kind: "sw", id: "id-1", url: "/sw/download/id-1", name: "a.txt" })
		triggerSwDownloadMock.mockRejectedValue(sdkDto("Network"))

		await startDownloads([fileItem({ name: "a.txt" })])

		expect(toastError).toHaveBeenCalledWith("Couldn't download a.txt", {
			description: "The part already downloaded may remain where the file was being saved. Delete it there."
		})
	})

	it("routes a single directory to the zip seam instead of downloading directly", async () => {
		await startDownloads([dirItem()])

		expect(saveDownloadMock).not.toHaveBeenCalled()
		expect(startZipDownloadMock).toHaveBeenCalledTimes(1)
		expect(toastSuccess).not.toHaveBeenCalled()
		expect(toastError).not.toHaveBeenCalled()
	})

	it("routes a multi-file selection (no directory) to the zip seam, never N single downloads", async () => {
		const items = [fileItem({ name: "a.txt" }), fileItem({ name: "b.txt" })]

		await startDownloads(items)

		expect(saveDownloadMock).not.toHaveBeenCalled()
		expect(startZipDownloadMock).toHaveBeenCalledWith(items, undefined)
	})

	it("says the download started, by name, on the File System Access path", async () => {
		downloadFileToWriter.mockImplementation(async (_file: AnyFile, _id: string, writer: WritableStream<Uint8Array>) => {
			await writer.getWriter().close()
		})

		await startDownloads([fileItem({ name: "report.pdf" })])

		expect(toastTransferStarted).toHaveBeenCalledExactlyOnceWith({ direction: "download", name: "report.pdf", count: 1, noun: "items" })
	})

	it("says the download started on the service-worker path too", async () => {
		saveDownloadMock.mockResolvedValue({ kind: "sw", id: "id-1", url: "/sw/download/id-1", name: "report.pdf" } satisfies SwSaveTarget)
		triggerSwDownloadMock.mockResolvedValue(undefined)

		await startDownloads([fileItem({ name: "report.pdf" })])

		expect(toastTransferStarted).toHaveBeenCalledExactlyOnceWith({ direction: "download", name: "report.pdf", count: 1, noun: "items" })
	})

	it("says nothing when the save picker is cancelled — nothing started", async () => {
		saveDownloadMock.mockRejectedValue(new Error("aborted"))
		isPickerCancelledMock.mockReturnValue(true)

		await startDownloads([fileItem()])

		expect(toastTransferStarted).not.toHaveBeenCalled()
	})

	it("says nothing when the save target fails for a real reason", async () => {
		saveDownloadMock.mockRejectedValue(new Error("quota"))

		await startDownloads([fileItem()])

		expect(toastTransferStarted).not.toHaveBeenCalled()
	})

	it("registers one done transfer in the real transfers store for a single successful download", async () => {
		downloadFileToWriter.mockImplementation(async (_file: AnyFile, _id: string, writer: WritableStream<Uint8Array>) => {
			await writer.getWriter().close()
		})

		await startDownloads([fileItem()])

		const transfers = useTransfersStore.getState().transfers
		expect(transfers).toHaveLength(1)
		expect(transfers[0]).toMatchObject({ direction: "download", status: "done" })
	})
})

// The exported single-unifying-gate predicate every download entry point (item-menu/bulk-bar/keymap)
// enables on — proven directly here so those call sites can trust it without re-deriving the rule.
describe("needsZip (the zip-gate predicate)", () => {
	it("is false for a single file", () => {
		expect(needsZip([fileItem()])).toBe(false)
	})

	it("is true for a single directory", () => {
		expect(needsZip([dirItem()])).toBe(true)
	})

	it("is true for more than one item, even all files", () => {
		expect(needsZip([fileItem(), fileItem()])).toBe(true)
	})

	it("is false for an empty selection", () => {
		expect(needsZip([])).toBe(false)
	})
})

describe("startDownloads on desktop", () => {
	afterEach(() => {
		nativeTransfersAvailable.mockReturnValue(false)
		clearPreviewCache()
	})

	it("never zips and hands every item to the native host", async () => {
		nativeTransfersAvailable.mockReturnValue(true)

		const items = [fileItem(), dirItem()]

		await startDownloads(items)

		expect(startNativeDownloads).toHaveBeenCalledWith(items)
		expect(startZipDownloadMock).not.toHaveBeenCalled()
		expect(saveDownloadMock).not.toHaveBeenCalled()
	})

	it("a single file with held preview bytes keeps the web path", async () => {
		nativeTransfersAvailable.mockReturnValue(true)

		const item = fileItem()

		await loadPreviewBytes("authed", item.data.uuid, 3, () => Promise.resolve(new Uint8Array([1, 2, 3])))
		isPickerCancelledMock.mockReturnValue(true)
		saveDownloadMock.mockRejectedValue(new Error("cancelled"))
		await startDownloads([item])

		expect(startNativeDownloads).not.toHaveBeenCalled()
		expect(saveDownloadMock).toHaveBeenCalled()
	})

	it("in a browser it zips as before", async () => {
		await startDownloads([fileItem(), fileItem()])

		expect(startNativeDownloads).not.toHaveBeenCalled()
		expect(startZipDownloadMock).toHaveBeenCalled()
	})
})

describe("startDownloads offline, of files the offline store holds", () => {
	afterEach(() => {
		nativeTransfersAvailable.mockReturnValue(false)
		onlineManager.setOnline(true)
		storedFiles.clear()
	})

	it("a stored file downloads offline", async () => {
		const items = [fileItem(), fileItem()]

		nativeTransfersAvailable.mockReturnValue(true)
		onlineManager.setOnline(false)

		for (const item of items) {
			storedFiles.add(item.data.uuid)
		}

		await startDownloads(items)

		expect(startNativeDownloads).toHaveBeenCalledWith(items)
		expect(toastError).not.toHaveBeenCalled()
	})

	it("a selection with one file not stored is still refused offline", async () => {
		const stored = fileItem()
		const directory = dirItem()

		nativeTransfersAvailable.mockReturnValue(true)
		onlineManager.setOnline(false)
		storedFiles.add(stored.data.uuid)
		storedFiles.add(directory.data.uuid)

		await startDownloads([stored, fileItem()])
		await startDownloads([stored, directory])

		expect(startNativeDownloads).not.toHaveBeenCalled()
		expect(toastError.mock.calls).toEqual([["Unavailable while offline"], ["Unavailable while offline"]])
	})

	it("in a browser a stored uuid changes nothing", async () => {
		const item = fileItem()

		onlineManager.setOnline(false)
		storedFiles.add(item.data.uuid)
		await startDownloads([item])

		expect(toastError).toHaveBeenCalledExactlyOnceWith("Unavailable while offline")
	})
})
