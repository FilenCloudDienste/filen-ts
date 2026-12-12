import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { AnyFile, AnyItemWithContext, SharedDir, SharedRootDir, SharingRole, UuidStr } from "@filen/sdk-rs"
import { narrowToSdkItems, type DriveItem } from "@/features/drive/lib/item"
import type { ErrorDTO } from "@/lib/sdk/errors"
import type { FsaSaveTarget, SaveTarget, SwSaveTarget } from "@/features/drive/lib/saveDownload"

// Mock boundaries mirror download.test.ts's own: the worker client, save-download, query
// client, and sonner are all unresolvable/unwanted (or assertion-only) under node vitest.
const { downloadItemsToZip } = vi.hoisted(() => ({ downloadItemsToZip: vi.fn() }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { downloadItemsToZip } }))

const { openProgressChannel } = vi.hoisted(() => ({ openProgressChannel: vi.fn() }))

vi.mock("@/features/transfers/lib/progressChannel", () => ({ openProgressChannel }))

const { saveDownloadMock, isPickerCancelledMock, triggerSwZipDownloadMock } = vi.hoisted(() => ({
	saveDownloadMock: vi.fn(),
	isPickerCancelledMock: vi.fn(),
	triggerSwZipDownloadMock: vi.fn()
}))

// The real pipeToPickedFile runs; only the picking and the service-worker hand-off are faked.
vi.mock("@/features/drive/lib/saveDownload", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/saveDownload")>()),
	saveDownload: saveDownloadMock,
	isPickerCancelled: isPickerCancelledMock,
	triggerSwZipDownload: triggerSwZipDownloadMock
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

const { toastSuccess, toastError } = vi.hoisted(() => ({ toastSuccess: vi.fn(), toastError: vi.fn() }))

vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError } }))

// The start toast renders a router link, which needs the mounted app; this file asserts only that it is said.
const { toastTransferStarted } = vi.hoisted(() => ({ toastTransferStarted: vi.fn() }))

vi.mock("@/features/transfers/lib/transferStartToast", () => ({ toastTransferStarted }))

import { runZipDownload, defaultZipDownloadDeps, startZipDownload, type RunZipDownloadDeps } from "@/features/drive/lib/downloadZip"
import { useTransfersStore, type Transfer, type TerminalStatus } from "@/features/transfers/store/useTransfersStore"
import { sharerRole } from "@/tests/fixtures/sdk"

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

// A shared-with-others/shared-with-me ROOT directory — role is required on this arm (see item.ts).
function sharedRootDirItem(params: { uuid?: UuidStr; name?: string; role?: SharingRole } = {}): DriveItem {
	const uuid = params.uuid ?? nextUuid()
	const name = params.name ?? `shared-root-dir-${uuid}`
	const role = params.role ?? sharerRole(42, "sharer@filen.io")
	const shareSource: SharedRootDir = {
		inner: { uuid, color: "default", timestamp: 1_700_000_000_000n, meta: { type: "decoded", data: { name } } },
		sharingRole: role,
		writeAccess: true
	}

	return {
		type: "sharedRootDirectory",
		data: {
			uuid,
			parent: uuid,
			color: "default",
			timestamp: 1_700_000_000_000n,
			favorited: false,
			meta: { type: "decoded", data: { name } },
			size: 0n,
			undecryptable: false,
			decryptedMeta: { name },
			sharingRole: role,
			writeAccess: true,
			shareSource
		}
	}
}

// A nested shared directory (browsed into from a shared root) — `role` mirrors the fetcher's spread
// (queries/drive.ts); omitted reproduces a directory the spread never reached.
function sharedDirItem(params: { uuid?: UuidStr; name?: string; role?: SharingRole } = {}): DriveItem {
	const uuid = params.uuid ?? nextUuid()
	const name = params.name ?? `shared-dir-${uuid}`
	const shareSource: SharedDir = {
		inner: {
			uuid,
			parent: PARENT_UUID,
			color: "default",
			timestamp: 1_700_000_000_000n,
			favorited: false,
			meta: { type: "decoded", data: { name } }
		},
		sharedTag: true
	}

	return {
		type: "sharedDirectory",
		data: {
			uuid,
			parent: PARENT_UUID,
			color: "default",
			timestamp: 1_700_000_000_000n,
			favorited: false,
			meta: { type: "decoded", data: { name } },
			size: 0n,
			undecryptable: false,
			decryptedMeta: { name },
			sharedTag: true,
			...(params.role !== undefined ? { sharingRole: params.role } : {}),
			shareSource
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

// Mirrors download.test.ts's own fsaWritable/fsaTarget doubles.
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

// A genuine per-call fsa SaveTarget rather than a shared module-level one — mirrors download.test.ts's
// own fix: downloadZipViaFsa's real pipe now runs to actual completion against this default, and a
// WritableStream is single-use, so a shared instance would already be closed/aborted by whichever
// test in this file ran first.
function fsaTarget(): SaveTarget {
	return { kind: "fsa", handle: fsaHandle(), writable: fsaWritable() }
}

beforeEach(() => {
	vi.clearAllMocks()
	useTransfersStore.setState({ transfers: [], speedSamples: [] })
	saveDownloadMock.mockResolvedValue(fsaTarget())
	isPickerCancelledMock.mockReturnValue(false)
})

afterEach(() => {
	vi.useRealTimers()
})

describe("narrowToSdkItems", () => {
	it("maps a file item to its data (structurally an AnyFile)", () => {
		const item = fileItem({ name: "a.txt", size: 10n })

		const [zipItem] = narrowToSdkItems([item])

		expect(zipItem).toEqual(item.data)
	})

	it("maps a directory item to its data (structurally an AnyDirWithContext via the AnyNormalDir=Dir arm)", () => {
		const item = dirItem({ name: "Documents" })

		const [zipItem] = narrowToSdkItems([item])

		expect(zipItem).toEqual(item.data)
	})

	it("maps a mixed selection in order", () => {
		const file = fileItem({ name: "a.txt" })
		const dir = dirItem({ name: "Documents" })

		expect(narrowToSdkItems([file, dir])).toEqual([file.data, dir.data])
	})

	it("returns an empty array for an empty selection", () => {
		expect(narrowToSdkItems([])).toEqual([])
	})

	// A flattened shared directory would match the SDK's untagged AnyDirWithContext on its owned
	// (AnyNormalDir) arm instead of the dedicated Shared arm — the {dir, shareInfo} wrapper below is
	// what actually routes it through the share endpoint/crypter. See item.ts's toAnyDirWithContext.
	it("maps a sharedRootDirectory to the {dir, shareInfo} wrapper over its retained shareSource", () => {
		const item = sharedRootDirItem({ name: "SharedRoot" })

		if (item.type !== "sharedRootDirectory") {
			throw new Error("expected a sharedRootDirectory arm")
		}

		const [zipItem] = narrowToSdkItems([item])

		expect(zipItem).toEqual({ dir: item.data.shareSource, shareInfo: item.data.sharingRole })
	})

	it("maps a nested sharedDirectory WITH a role to the {dir, shareInfo} wrapper over its retained shareSource", () => {
		const role = sharerRole(7, "owner@filen.io")
		const item = sharedDirItem({ name: "SharedChild", role })

		if (item.type !== "sharedDirectory") {
			throw new Error("expected a sharedDirectory arm")
		}

		const [zipItem] = narrowToSdkItems([item])

		expect(zipItem).toEqual({ dir: item.data.shareSource, shareInfo: role })
	})

	// No role anywhere (never spread, no resolver) leaves no correct arm to dispatch to — throwing
	// here is what stops this from silently falling through to the owned arm (the Critical bug this
	// fix closes), never a state the real gated callers (FSA-gated Download entries) can reach.
	it("throws for a nested sharedDirectory with no sharingRole, rather than mis-dispatching to the owned arm", () => {
		const item = sharedDirItem({ name: "SharedChild" })

		expect(() => narrowToSdkItems([item])).toThrow(/sharingRole/)
	})

	it("preserves selection order across a mix of owned and shared arms", () => {
		const file = fileItem({ name: "a.txt" })
		const dir = dirItem({ name: "Documents" })
		const sharedDir = sharedDirItem({ name: "SharedChild", role: sharerRole(1, "a@filen.io") })
		const sharedRootDir = sharedRootDirItem({ name: "SharedRoot" })

		if (sharedDir.type !== "sharedDirectory" || sharedRootDir.type !== "sharedRootDirectory") {
			throw new Error("expected shared arms")
		}

		expect(narrowToSdkItems([file, sharedDir, dir, sharedRootDir])).toEqual([
			file.data,
			{ dir: sharedDir.data.shareSource, shareInfo: sharedDir.data.sharingRole },
			dir.data,
			{ dir: sharedRootDir.data.shareSource, shareInfo: sharedRootDir.data.sharingRole }
		])
	})
})

// ---------------------------------------------------------------------------
// runZipDownload — injected deps, no worker/query client; saveDownload/isPickerCancelled mocked at
// the module boundary (see the mock declarations above).
// ---------------------------------------------------------------------------

describe("runZipDownload (injected deps, save-download mocked)", () => {
	function makeHarness() {
		const downloadZip =
			vi.fn<
				(
					items: AnyItemWithContext[],
					transferId: string,
					save: SaveTarget,
					onProgress: (bytesWritten: bigint, totalBytes: bigint, itemsProcessed: bigint, totalItems: bigint) => void
				) => Promise<void>
			>()
		const add = vi.fn<(t: Omit<Transfer, "paused">) => void>()
		const setProgress = vi.fn<(id: string, bytesTransferred: number) => void>()
		const setSize = vi.fn<(id: string, size: number) => void>()
		const settle = vi.fn<(id: string, status: TerminalStatus, error?: ErrorDTO) => void>()
		const remove = vi.fn<(id: string) => void>()
		const deps: RunZipDownloadDeps = { downloadZip, store: { add, setProgress, setSize, settle, remove } }

		return { deps, downloadZip, add, setProgress, setSize, settle, remove }
	}

	it("adds ONE downloading transfer (size 0, name = suggestedName) before calling downloadZip, regardless of selection size", async () => {
		const h = makeHarness()
		h.downloadZip.mockResolvedValue(undefined)

		await runZipDownload(h.deps, { items: [fileItem(), fileItem(), dirItem()], suggestedName: "Filen.zip" })

		expect(h.add).toHaveBeenCalledTimes(1)
		expect(h.add.mock.calls[0]?.[0]).toMatchObject({
			direction: "download",
			name: "Filen.zip",
			size: 0,
			bytesTransferred: 0,
			status: "downloading",
			parentUuid: null
		})
		expect(h.downloadZip).toHaveBeenCalledTimes(1)
	})

	it("passes the narrowed AnyItemWithContext items (not the raw DriveItems) to downloadZip", async () => {
		const h = makeHarness()
		h.downloadZip.mockResolvedValue(undefined)
		const items = [fileItem(), dirItem()]

		await runZipDownload(h.deps, { items, suggestedName: "Filen.zip" })

		expect(h.downloadZip.mock.calls[0]?.[0]).toEqual(narrowToSdkItems(items))
	})

	it("resolves the save target using the suggestedName", async () => {
		const h = makeHarness()
		h.downloadZip.mockResolvedValue(undefined)

		await runZipDownload(h.deps, { items: [dirItem()], suggestedName: "Documents.zip" })

		expect(saveDownloadMock).toHaveBeenCalledWith("Documents.zip")
	})

	it("calls saveDownload exactly once regardless of selection size (one dialog, not N)", async () => {
		const h = makeHarness()
		h.downloadZip.mockResolvedValue(undefined)

		await runZipDownload(h.deps, { items: [fileItem(), fileItem(), fileItem()], suggestedName: "Filen.zip" })

		expect(saveDownloadMock).toHaveBeenCalledTimes(1)
	})

	it("settles done on success (the SDK exposes no partial-failure signal)", async () => {
		const h = makeHarness()
		h.downloadZip.mockResolvedValue(undefined)

		const outcome = await runZipDownload(h.deps, { items: [dirItem()], suggestedName: "Documents.zip" })

		expect(outcome).toEqual({ status: "success" })
		expect(h.settle).toHaveBeenCalledWith(expect.any(String), "done")
	})

	it("updates size from totalBytes and progress from bytesWritten on every progress tick", async () => {
		const h = makeHarness()
		h.downloadZip.mockImplementation((_items, _id, _save, onProgress) => {
			onProgress(512n, 2_048n, 1n, 4n)

			return Promise.resolve()
		})

		await runZipDownload(h.deps, { items: [dirItem()], suggestedName: "Documents.zip" })

		expect(h.setSize).toHaveBeenCalledWith(expect.any(String), 2_048)
		expect(h.setProgress).toHaveBeenCalledWith(expect.any(String), 512)
	})

	it("returns an error outcome and settles error on a non-cancel rejection", async () => {
		const h = makeHarness()
		const dto = sdkDto("Timeout")
		h.downloadZip.mockRejectedValue(dto)

		const outcome = await runZipDownload(h.deps, { items: [dirItem()], suggestedName: "Documents.zip" })

		expect(outcome).toEqual({ status: "error", dto })
		expect(h.settle).toHaveBeenCalledWith(expect.any(String), "error", dto)
	})

	it("keeps a re-run's origin on its failed row's payload", async () => {
		const h = makeHarness()
		const setRetry = vi.fn()
		const items = [dirItem()]
		h.downloadZip.mockRejectedValue(sdkDto("Reqwest"))

		await runZipDownload(
			{ ...h.deps, store: { ...h.deps.store, setRetry } },
			{ items, suggestedName: "Documents.zip", origin: { autoRestarted: true } }
		)

		expect(setRetry.mock.calls[0]?.slice(1)).toEqual([{ kind: "download", items, autoRestarted: true }, undefined])
	})

	// narrowToSdkItems' throw (a nested sharedDirectory with no sharingRole) happens synchronously
	// inside the same try this catches every other downloadZip failure with — settling a clean error
	// outcome, never calling downloadZip with a bare, wrongly-dispatched Dir.
	it("settles a clean error outcome and never calls downloadZip when a nested sharedDirectory has no sharingRole", async () => {
		const h = makeHarness()

		const outcome = await runZipDownload(h.deps, { items: [sharedDirItem({ name: "SharedChild" })], suggestedName: "Filen.zip" })

		expect(outcome.status).toBe("error")
		expect(h.downloadZip).not.toHaveBeenCalled()
		expect(h.settle).toHaveBeenCalledWith(expect.any(String), "error", expect.anything())
	})

	it("settles cancelled then removes the row on a Cancelled rejection, returning a clean success", async () => {
		const h = makeHarness()
		h.downloadZip.mockRejectedValue(sdkDto("Cancelled"))

		const outcome = await runZipDownload(h.deps, { items: [dirItem()], suggestedName: "Documents.zip" })

		expect(outcome).toEqual({ status: "success" })
		const id = h.settle.mock.calls[0]?.[0]
		expect(h.settle).toHaveBeenCalledWith(id, "cancelled")
		expect(h.remove).toHaveBeenCalledWith(id)
	})

	it("is a clean no-op (no store writes, no downloadZip call) when the user cancels the save picker", async () => {
		const h = makeHarness()
		saveDownloadMock.mockRejectedValue(new Error("aborted"))
		isPickerCancelledMock.mockReturnValue(true)

		const outcome = await runZipDownload(h.deps, { items: [dirItem()], suggestedName: "Documents.zip" })

		expect(outcome).toEqual({ status: "success" })
		expect(h.add).not.toHaveBeenCalled()
		expect(h.downloadZip).not.toHaveBeenCalled()
	})

	// The sw hand-off resolves once the navigation is issued, with no progress and no size: a row there
	// could only claim a finished "0 B" download while the SW is still streaming.
	it("gives a sw zip a browser-managed row that settles on the worker's report", async () => {
		const h = makeHarness()
		const save: SwSaveTarget = { kind: "sw", id: "id-1", url: "/sw/download/id-1", name: "Documents.zip" }
		saveDownloadMock.mockResolvedValue(save)
		h.downloadZip.mockResolvedValue(undefined)
		const items = [dirItem()]

		const outcome = await runZipDownload(h.deps, { items, suggestedName: "Documents.zip" })

		expect(outcome).toEqual({ status: "success" })
		expect(h.downloadZip).toHaveBeenCalledWith(narrowToSdkItems(items), expect.any(String), save, expect.any(Function))
		expect(h.add).toHaveBeenCalledWith(expect.objectContaining({ name: "Documents.zip", browserManaged: true }))
		expect(h.settle).toHaveBeenCalledWith(expect.any(String), "done")
	})

	it("settles a sw zip the worker reports failed as an error, not done", async () => {
		const h = makeHarness()
		const dto = sdkDto("Timeout")
		saveDownloadMock.mockResolvedValue({ kind: "sw", id: "id-1", url: "/sw/download/id-1", name: "Documents.zip" })
		h.downloadZip.mockRejectedValue(dto)

		const outcome = await runZipDownload(h.deps, { items: [dirItem()], suggestedName: "Documents.zip" })

		// Flagged as the browser's save, whose partial file the failure toast tells the user about.
		expect(outcome).toEqual({ status: "error", dto, browserManaged: true })
		expect(h.settle).toHaveBeenCalledWith(expect.any(String), "error", dto)
		expect(h.settle).not.toHaveBeenCalledWith(expect.any(String), "done")
	})

	it("returns an error outcome (not a no-op) when saveDownload rejects for a real reason", async () => {
		const h = makeHarness()
		saveDownloadMock.mockRejectedValue(new Error("disk full"))
		isPickerCancelledMock.mockReturnValue(false)

		const outcome = await runZipDownload(h.deps, { items: [dirItem()], suggestedName: "Documents.zip" })

		expect(outcome.status).toBe("error")
		expect(h.add).not.toHaveBeenCalled()
	})
})

// ---------------------------------------------------------------------------
// defaultZipDownloadDeps.downloadZip — the real Comlink.transfer/Comlink.proxy + coordinated-teardown
// wiring, exercised against real WHATWG streams with only sdkApi.downloadItemsToZip mocked.
// ---------------------------------------------------------------------------

describe("defaultZipDownloadDeps.downloadZip — fsa branch", () => {
	it("pipes bytes written to the transferred writer through to the fsa sink, and forwards all 4 progress args", async () => {
		const written: Uint8Array[] = []
		const sinkAbort = vi.fn()
		const remove = vi.fn(() => Promise.resolve())
		const save: FsaSaveTarget = {
			kind: "fsa",
			handle: fsaHandle(remove),
			writable: fsaWritable({ write: chunk => void written.push(chunk), abort: sinkAbort })
		}

		downloadItemsToZip.mockImplementation(
			async (
				_items: AnyItemWithContext[],
				_id: string,
				writer: WritableStream<Uint8Array>,
				onProgress: (bytesWritten: bigint, totalBytes: bigint, itemsProcessed: bigint, totalItems: bigint) => void
			) => {
				const w = writer.getWriter()
				await w.write(new Uint8Array([1, 2, 3]))
				onProgress(3n, 3n, 1n, 1n)
				await w.close()
			}
		)

		const onProgress = vi.fn()

		await defaultZipDownloadDeps.downloadZip([testFile()], "transfer-id", save, onProgress)

		expect(written).toEqual([new Uint8Array([1, 2, 3])])
		expect(onProgress).toHaveBeenCalledWith(3n, 3n, 1n, 1n)
		// The zip's retry states reach its row through the worker's one progress channel, opened ahead of the op.
		expect(openProgressChannel).toHaveBeenCalled()
		expect(openProgressChannel.mock.invocationCallOrder[0]).toBeLessThan(downloadItemsToZip.mock.invocationCallOrder.at(-1) ?? 0)
		expect(sinkAbort).not.toHaveBeenCalled()
		expect(remove).not.toHaveBeenCalled()
	})

	it("tears down (aborts) the fsa sink when the worker call rejects — coordinated teardown", async () => {
		const sinkAbort = vi.fn()
		const remove = vi.fn(() => Promise.resolve())
		const save: FsaSaveTarget = { kind: "fsa", handle: fsaHandle(remove), writable: fsaWritable({ abort: sinkAbort }) }
		const dto = sdkDto("Cancelled")

		// Mirrors the SDK's own leave-writable-open-on-abort behavior: the worker call rejects without
		// ever closing the transferred writer.
		downloadItemsToZip.mockRejectedValue(dto)

		await expect(defaultZipDownloadDeps.downloadZip([testFile()], "transfer-id", save, vi.fn())).rejects.toEqual(dto)

		expect(sinkAbort).toHaveBeenCalledTimes(1)
		// The picker already created the file; a failed or cancelled download must not leave it empty on disk.
		expect(remove).toHaveBeenCalledTimes(1)
	})
})

// Mirrors download.test.ts's own fsa sink close-failure case: a genuine close/flush failure must not
// be mistaken for a finished zip download, exercised through the real runZipDownload +
// defaultZipDownloadDeps + store.
describe("runZipDownload (real defaultZipDownloadDeps) — fsa sink close failure", () => {
	it("settles error (not done) and returns an error outcome when the sink's close() rejects after a successful worker resolve", async () => {
		const closeError = new Error("disk full")
		const remove = vi.fn(() => Promise.resolve())
		const save: FsaSaveTarget = {
			kind: "fsa",
			handle: fsaHandle(remove),
			writable: fsaWritable({ close: () => Promise.reject(closeError) })
		}
		saveDownloadMock.mockResolvedValue(save)
		downloadItemsToZip.mockImplementation(async (_items: AnyItemWithContext[], _id: string, writer: WritableStream<Uint8Array>) => {
			await writer.getWriter().close()
		})

		const outcome = await runZipDownload(defaultZipDownloadDeps, { items: [dirItem()], suggestedName: "Documents.zip" })

		expect(outcome.status).toBe("error")
		expect(useTransfersStore.getState().transfers[0]?.status).toBe("error")
		expect(remove).toHaveBeenCalledTimes(1)
	})
})

describe("runZipDownload (real defaultZipDownloadDeps) — picked file changed on disk", () => {
	it("zips again into a fresh writable of the same file, settling done", async () => {
		const remove = vi.fn(() => Promise.resolve())
		const createWritable = vi.fn(() => Promise.resolve(fsaWritable()))
		const save: FsaSaveTarget = {
			kind: "fsa",
			handle: Object.assign(fsaHandle(remove), { createWritable }),
			writable: fsaWritable({ close: () => Promise.reject(new DOMException("changed", "InvalidStateError")) })
		}
		saveDownloadMock.mockResolvedValue(save)
		downloadItemsToZip.mockImplementation(async (_items: AnyItemWithContext[], _id: string, writer: WritableStream<Uint8Array>) => {
			await writer.getWriter().close()
		})

		const outcome = await runZipDownload(defaultZipDownloadDeps, { items: [dirItem()], suggestedName: "Documents.zip" })

		expect(outcome).toEqual({ status: "success" })
		expect(downloadItemsToZip).toHaveBeenCalledTimes(2)
		expect(createWritable).toHaveBeenCalledOnce()
		expect(useTransfersStore.getState().transfers[0]?.status).toBe("done")
		expect(remove).not.toHaveBeenCalled()
	})
})

describe("defaultZipDownloadDeps.downloadZip — sw branch", () => {
	it("delegates to triggerSwZipDownload with the narrowed items and the sw save target, never touching the worker", async () => {
		const save: SwSaveTarget = { kind: "sw", id: "id-1", url: "/sw/download/id-1", name: "Filen.zip" }
		const items = [testFile(), testFile()]
		triggerSwZipDownloadMock.mockResolvedValue(undefined)

		await defaultZipDownloadDeps.downloadZip(items, "transfer-id", save, vi.fn())

		expect(triggerSwZipDownloadMock).toHaveBeenCalledWith(items, save, "transfer-id", expect.any(Function))
		expect(downloadItemsToZip).not.toHaveBeenCalled()
	})

	it("propagates a triggerSwZipDownload rejection", async () => {
		const save: SwSaveTarget = { kind: "sw", id: "id-1", url: "/sw/download/id-1", name: "Filen.zip" }
		triggerSwZipDownloadMock.mockRejectedValue(new Error("no active service worker"))

		await expect(defaultZipDownloadDeps.downloadZip([testFile()], "transfer-id", save, vi.fn())).rejects.toThrow(
			"no active service worker"
		)
	})
})

// ---------------------------------------------------------------------------
// startZipDownload — real runZipDownload + defaultZipDownloadDeps wiring.
// ---------------------------------------------------------------------------

describe("startZipDownload (real runZipDownload + defaultZipDownloadDeps)", () => {
	it("is a no-op for an empty selection", async () => {
		await startZipDownload([])

		expect(saveDownloadMock).not.toHaveBeenCalled()
		expect(toastSuccess).not.toHaveBeenCalled()
		expect(toastError).not.toHaveBeenCalled()
	})

	it("suggests `${dirName}.zip` for a single directory", async () => {
		downloadItemsToZip.mockImplementation(async (_items: AnyItemWithContext[], _id: string, writer: WritableStream<Uint8Array>) => {
			await writer.getWriter().close()
		})

		await startZipDownload([dirItem({ name: "Documents" })])

		expect(saveDownloadMock).toHaveBeenCalledWith("Documents.zip")
	})

	it("suggests a generic archive name for a multi-item selection", async () => {
		downloadItemsToZip.mockImplementation(async (_items: AnyItemWithContext[], _id: string, writer: WritableStream<Uint8Array>) => {
			await writer.getWriter().close()
		})

		await startZipDownload([fileItem({ name: "a.txt" }), fileItem({ name: "b.txt" })])

		expect(saveDownloadMock).toHaveBeenCalledWith("Filen.zip")
	})

	it("produces no success toast on a successful zip (the transfer row is the signal)", async () => {
		downloadItemsToZip.mockImplementation(async (_items: AnyItemWithContext[], _id: string, writer: WritableStream<Uint8Array>) => {
			await writer.getWriter().close()
		})

		await startZipDownload([dirItem()])

		expect(toastSuccess).not.toHaveBeenCalled()
		expect(toastError).not.toHaveBeenCalled()
	})

	it("toasts a failure summary when the zip errors", async () => {
		downloadItemsToZip.mockRejectedValue(sdkDto("Timeout"))

		await startZipDownload([dirItem()])

		expect(toastError).toHaveBeenCalledTimes(1)
		expect(toastSuccess).not.toHaveBeenCalled()
	})

	it("produces no toast when the user cancels the save picker", async () => {
		saveDownloadMock.mockRejectedValue(new Error("aborted"))
		isPickerCancelledMock.mockReturnValue(true)

		await startZipDownload([dirItem()])

		expect(toastSuccess).not.toHaveBeenCalled()
		expect(toastError).not.toHaveBeenCalled()
	})

	it("says a single directory's zip started, by the zip's name, on the File System Access path", async () => {
		downloadItemsToZip.mockImplementation(async (_items: AnyItemWithContext[], _id: string, writer: WritableStream<Uint8Array>) => {
			await writer.getWriter().close()
		})

		await startZipDownload([dirItem({ name: "Documents" })])

		expect(toastTransferStarted).toHaveBeenCalledExactlyOnceWith({
			direction: "download",
			name: "Documents.zip",
			count: 1,
			noun: "items"
		})
	})

	it("says a multi-item zip started, with its item count, on the service-worker path", async () => {
		saveDownloadMock.mockResolvedValue({ kind: "sw", id: "id-1", url: "/sw/download/id-1", name: "Filen.zip" } satisfies SwSaveTarget)
		triggerSwZipDownloadMock.mockResolvedValue(undefined)

		await startZipDownload([fileItem({ name: "a.txt" }), fileItem({ name: "b.txt" }), dirItem()])

		expect(toastTransferStarted).toHaveBeenCalledExactlyOnceWith({ direction: "download", name: "Filen.zip", count: 3, noun: "items" })
	})

	it("says nothing when the save picker is cancelled — nothing started", async () => {
		saveDownloadMock.mockRejectedValue(new Error("aborted"))
		isPickerCancelledMock.mockReturnValue(true)

		await startZipDownload([dirItem()])

		expect(toastTransferStarted).not.toHaveBeenCalled()
	})

	it("registers one done transfer in the real transfers store for a successful zip", async () => {
		downloadItemsToZip.mockImplementation(async (_items: AnyItemWithContext[], _id: string, writer: WritableStream<Uint8Array>) => {
			await writer.getWriter().close()
		})

		await startZipDownload([dirItem({ name: "Documents" })])

		const transfers = useTransfersStore.getState().transfers
		expect(transfers).toHaveLength(1)
		expect(transfers[0]).toMatchObject({ direction: "download", status: "done", name: "Documents.zip" })
	})
})
