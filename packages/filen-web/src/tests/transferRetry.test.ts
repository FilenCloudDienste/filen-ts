// @vitest-environment jsdom
// A failed transfer runs again from what its row kept: only the failed rows, each into the directory it went to (or as
// the download it was), its old row replaced by the new run's.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import type { ExternalToast } from "sonner"
import { onlineManager } from "@tanstack/react-query"
import type { File as SdkFile, UuidStr } from "@filen/sdk-rs"
import { narrowItem } from "@/features/drive/lib/item"
import { plainErrorDTO } from "@/lib/sdk/errors"
import { makeTransfer } from "@/tests/fixtures/transfers"
import type { VideoExportRequest } from "@/features/preview/videoEdit/types"
import { identityVideoRecipe } from "@/features/preview/videoEdit/lib/recipe"
import { FAKE_INFO } from "@/tests/support/fakeVideoEditClient"
import "@/lib/i18n"

// Each runner takes what it is given at once, as the real ones do when nothing stops the new run.
const { startUploads, startUploadsInto, startDownloads, retryDirectoryUploads, retryVideoExport, nativeAvailable, toast } = vi.hoisted(
	() => ({
		retryVideoExport: vi.fn(),
		retryDirectoryUploads: vi.fn((_directories: unknown, _origin?: unknown, onStart?: () => void) => {
			onStart?.()

			return Promise.resolve()
		}),
		startUploads: vi.fn((_files: File[], _parentUuid: string | null, settle?: RetrySettle) => {
			settle?.(true)

			return Promise.resolve()
		}),
		startUploadsInto: vi.fn((_uploads: UploadTarget[], _origin?: unknown, settle?: RetrySettle) => {
			settle?.(true)

			return Promise.resolve()
		}),
		startDownloads: vi.fn((_items: unknown, _origin?: unknown, onStart?: () => void) => {
			onStart?.()

			return Promise.resolve()
		}),
		nativeAvailable: vi.fn(() => false),
		toast: { success: vi.fn(), error: vi.fn<(title: string, options?: ExternalToast) => void>() }
	})
)

vi.mock("sonner", () => ({ toast }))
vi.mock("@/features/drive/lib/upload", () => ({ startUploads, startUploadsInto }))
// The real nativeTransfers loads this; its module scope reads the upload module's deps, which the mock above leaves out.
vi.mock("@/features/drive/lib/uploadDirectory", () => ({ startDirectoryUpload: vi.fn(), retryDirectoryUploads }))
vi.mock("@/features/drive/lib/download", () => ({ startDownloads }))
vi.mock("@/features/preview/videoEdit/keptExport", () => ({ retryVideoExport }))
vi.mock("@/features/transfers/lib/nativeHost", () => ({ nativeTransfersAvailable: nativeAvailable }))

import { useTransfersStore, type FailedDirectory, type Transfer } from "@/features/transfers/store/useTransfersStore"
import {
	canRetry,
	canUploadAgain,
	retryFailedRuns,
	runRetry,
	startableRows,
	type RetrySettle,
	type UploadTarget
} from "@/features/transfers/lib/retry"
import { retryTransfers, uploadAgain } from "@/features/transfers/lib/retryActions"
import { settleTransferFailure } from "@/features/transfers/lib/settle"
import { toastSummary } from "@/lib/actions/bulkToast"

const PARENT = "parent-0000-0000-0000-000000000000"
const OTHER = "other-0000-0000-0000-000000000000"
const RUN = { id: "run-a", parentUuid: PARENT }

const ITEM = narrowItem({
	uuid: "item-0000-0000-0000-000000000000" as UuidStr,
	stableUUID: undefined,
	parent: PARENT as UuidStr,
	size: 1n,
	favorited: false,
	region: "de-1",
	bucket: "filen-1",
	timestamp: 0n,
	chunks: 1n,
	canMakeThumbnail: false,
	meta: { type: "decoded", data: { name: "a.txt", mime: "text/plain", modified: 0n, size: 1n, key: "k", version: 2 } }
} satisfies SdkFile)

function file(name: string): File {
	return new File(["x"], name)
}

function failedUpload(id: string, parentUuid: string | null, handle: File | undefined, batch = RUN): Transfer {
	return makeTransfer({
		id,
		status: "error",
		parentUuid,
		batch,
		error: plainErrorDTO("nope"),
		...(handle === undefined ? {} : { retry: { kind: "upload", file: handle } })
	})
}

function failedDirectory(name: string): FailedDirectory {
	return { parentUuid: PARENT, name, nested: "keepBoth", remoteNames: new Map(), dirs: [], files: [] }
}

function failedDirectoryRow(id: string, directories: FailedDirectory[]): Transfer {
	return makeTransfer({ id, status: "error", parentUuid: PARENT, batch: RUN, retry: { kind: "directory", directories } })
}

const EXPORT: VideoExportRequest = {
	item: ITEM,
	name: "clip.mp4",
	recipe: identityVideoRecipe(10),
	info: FAKE_INFO,
	target: "inPlace"
}

function failedExport(id: string): Transfer {
	return makeTransfer({ id, status: "error", parentUuid: PARENT, retry: { kind: "videoExport", request: EXPORT } })
}

function ids(): string[] {
	return useTransfersStore.getState().transfers.map(transfer => transfer.id)
}

let inputClick: MockInstance<() => void>

beforeEach(() => {
	vi.clearAllMocks()
	nativeAvailable.mockReturnValue(false)
	onlineManager.setOnline(true)
	useTransfersStore.setState({ transfers: [] })
	inputClick = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined)
})

afterEach(() => {
	inputClick.mockRestore()
	document.body.replaceChildren()
})

describe("retryTransfers", () => {
	it("re-runs only the failed rows that hold their source, in one upload into the directory of each, and drops their rows", () => {
		const a = file("a")
		const b = file("b")
		const c = file("c")
		const rows = [
			failedUpload("a", PARENT, a),
			failedUpload("b", OTHER, b),
			failedUpload("c", PARENT, c),
			failedUpload("gone", PARENT, undefined),
			makeTransfer({ id: "done", status: "done", retry: { kind: "upload", file: file("d") } })
		]
		useTransfersStore.setState({ transfers: rows })

		retryTransfers(rows)

		expect(startUploadsInto).toHaveBeenCalledExactlyOnceWith(
			[
				{ file: a, parentUuid: PARENT },
				{ file: b, parentUuid: OTHER },
				{ file: c, parentUuid: PARENT }
			],
			undefined,
			expect.any(Function)
		)
		expect(ids()).toEqual(["gone", "done"])
	})

	it("re-runs a failed download as it was asked for", () => {
		const row = makeTransfer({ id: "dl", direction: "download", status: "error", retry: { kind: "download", items: [ITEM] } })
		useTransfersStore.setState({ transfers: [row] })

		retryTransfers([row])

		expect(startDownloads).toHaveBeenCalledExactlyOnceWith([ITEM], undefined, expect.any(Function))
		expect(startUploadsInto).not.toHaveBeenCalled()
		expect(ids()).toEqual([])
	})

	it("re-runs a failed video export from its kept request, never as a file upload", () => {
		const a = file("a")
		const rows = [failedUpload("a", PARENT, a), failedExport("export")]
		useTransfersStore.setState({ transfers: rows })

		retryTransfers(rows)

		expect(startUploadsInto.mock.calls.map(([uploads]) => uploads)).toEqual([[{ file: a, parentUuid: PARENT }]])
		expect(retryVideoExport).toHaveBeenCalledExactlyOnceWith(EXPORT, "export")
	})

	it("passes the restart origin through to the upload and download runners", () => {
		const a = file("a")
		const rows = [
			failedUpload("a", PARENT, a),
			makeTransfer({ id: "dl", direction: "download", status: "error", retry: { kind: "download", items: [ITEM] } })
		]
		useTransfersStore.setState({ transfers: rows })

		retryTransfers(rows, { autoRestarted: true })

		expect(startUploadsInto).toHaveBeenCalledExactlyOnceWith(
			[{ file: a, parentUuid: PARENT }],
			{ autoRestarted: true },
			expect.any(Function)
		)
		expect(startDownloads).toHaveBeenCalledExactlyOnceWith([ITEM], { autoRestarted: true }, expect.any(Function))
	})

	it("re-runs every failed directory in one start, its origin with it, beside the failed files", () => {
		const a = file("a")
		const [x, y, z] = [failedDirectory("x"), failedDirectory("y"), failedDirectory("z")]
		const rows = [failedDirectoryRow("d1", [x]), failedUpload("a", PARENT, a), failedDirectoryRow("d2", [y, z])]
		useTransfersStore.setState({ transfers: rows })

		expect(rows.every(canRetry)).toBe(true)
		expect(rows.some(canUploadAgain)).toBe(false)

		retryTransfers(rows, { autoRestarted: true })

		expect(retryDirectoryUploads).toHaveBeenCalledExactlyOnceWith([x, y, z], { autoRestarted: true }, expect.any(Function))
		expect(startUploadsInto).toHaveBeenCalledExactlyOnceWith(
			[{ file: a, parentUuid: PARENT }],
			{ autoRestarted: true },
			expect.any(Function)
		)
		expect(ids()).toEqual([])
	})

	it("retries a failed upload on desktop through the page's own upload, carrying the auto-restart origin", () => {
		nativeAvailable.mockReturnValue(true)
		const a = file("a.txt")
		useTransfersStore.setState({ transfers: [failedUpload("a", PARENT, a)] })

		retryTransfers(useTransfersStore.getState().transfers, { autoRestarted: true })

		expect(startUploadsInto).toHaveBeenCalledExactlyOnceWith(
			[{ file: a, parentUuid: PARENT }],
			{ autoRestarted: true },
			expect.any(Function)
		)
	})
})

// Until its new run took it, a row stays: the run may still be refused.
describe("a retry that is still being decided", () => {
	it("drops only the rows its run took, by their place in what it was given", async () => {
		const run = Promise.withResolvers<undefined>()
		let settle: RetrySettle = () => undefined

		startUploadsInto.mockImplementationOnce((_uploads, _origin, given) => {
			settle = given ?? settle

			return run.promise
		})

		const same = file("same.txt")
		const last = file("c")
		const rows = [failedUpload("a", PARENT, same), failedUpload("b", PARENT, same), failedUpload("c", PARENT, last)]
		useTransfersStore.setState({ transfers: rows })

		retryTransfers(rows)
		expect(ids()).toEqual(["a", "b", "c"])

		settle(true, [1])
		expect(ids()).toEqual(["a", "c"])

		// Refused: it can be retried at once, while the run still goes on with the others.
		settle(false, [2])
		retryTransfers(useTransfersStore.getState().transfers)

		expect(startUploadsInto.mock.lastCall?.[0]).toEqual([{ file: last, parentUuid: PARENT }])
		expect(startUploadsInto).toHaveBeenCalledTimes(2)
		expect(ids()).toEqual(["a"])

		run.resolve(undefined)
		await run.promise
	})

	it("starts a row once, however it is retried, until the run ends without having taken it", async () => {
		const run = Promise.withResolvers<undefined>()

		startUploadsInto.mockReturnValueOnce(run.promise)
		useTransfersStore.setState({ transfers: [failedUpload("a", PARENT, file("a"))] })

		const rows = useTransfersStore.getState().transfers
		const start = vi.fn(() => Promise.resolve())

		retryTransfers(rows)
		retryTransfers(rows)
		retryTransfers(rows, { autoRestarted: true })
		retryFailedRuns(new Set([RUN.id]), start)?.()

		expect(startUploadsInto).toHaveBeenCalledOnce()
		expect(start).not.toHaveBeenCalled()

		run.resolve(undefined)
		await vi.waitFor(() => {
			retryTransfers(rows)

			expect(startUploadsInto).toHaveBeenCalledTimes(2)
		})
		expect(ids()).toEqual([])
	})

	it("can be retried again after its run threw", async () => {
		const run = Promise.withResolvers<undefined>()
		const start = vi.fn(() => run.promise)
		const row = failedUpload("a", PARENT, file("a"))
		const failure = new Error("broke")
		const ended = runRetry([row], start)

		expect(startableRows([row])).toEqual([])

		run.reject(failure)

		await expect(ended).rejects.toBe(failure)
		expect(startableRows([row])).toEqual([row])
	})

	it("starts a download at once, within the click, and keeps its row when nothing started", async () => {
		const row = makeTransfer({ id: "dl", direction: "download", status: "error", retry: { kind: "download", items: [ITEM] } })

		startDownloads.mockImplementationOnce(() => Promise.resolve())
		useTransfersStore.setState({ transfers: [row] })
		retryTransfers([row])

		expect(startDownloads).toHaveBeenCalledOnce()

		await vi.waitFor(() => {
			expect(startableRows([row])).toEqual([row])
		})
		expect(useTransfersStore.getState().transfers).toEqual([row])
	})

	it("restarts a refused row by itself only once", () => {
		startUploadsInto.mockImplementationOnce(() => Promise.resolve())

		const row = { ...failedUpload("a", PARENT, file("a")), networkFailedAt: 1 }
		useTransfersStore.setState({ transfers: [row] })

		retryTransfers([row], { autoRestarted: true })

		expect(ids()).toEqual(["a"])
		expect(useTransfersStore.getState().transfers[0]?.networkFailedAt).toBeUndefined()
		expect(useTransfersStore.getState().transfers[0]?.retry).toBe(row.retry)
	})

	it("keeps the directories that failed onto a row after it was retried", () => {
		const [x, late] = [failedDirectory("x"), { ...failedDirectory("late"), files: [{ file: file("f"), relPath: "f" }] }]
		const row = failedDirectoryRow("d", [x])

		retryDirectoryUploads.mockImplementationOnce((_directories, _origin, onStart) => {
			useTransfersStore.setState({ transfers: [{ ...row, retry: { kind: "directory", directories: [x, late] } }] })
			onStart?.()

			return Promise.resolve()
		})
		useTransfersStore.setState({ transfers: [row] })
		retryTransfers([row])

		expect(useTransfersStore.getState().transfers).toMatchObject([{ id: "d", size: 1, retry: { directories: [late] } }])
	})
})

describe("uploadAgain", () => {
	it("Upload again on desktop opens the page's file input", () => {
		nativeAvailable.mockReturnValue(true)

		uploadAgain(failedUpload("a", PARENT, undefined))

		expect(inputClick).toHaveBeenCalledTimes(1)
	})

	it("replaces the row once the picked file's upload starts, never for one that was refused", () => {
		const row = failedUpload("a", PARENT, undefined)
		const picked = file("again.txt")

		function pick(): void {
			uploadAgain(row)

			const input = document.querySelector("input")

			Object.defineProperty(input, "files", { value: [picked] })
			input?.dispatchEvent(new Event("change"))
		}

		useTransfersStore.setState({ transfers: [row] })
		startUploads.mockImplementationOnce((_files, _parentUuid, settle) => {
			settle?.(false)

			return Promise.resolve()
		})

		pick()
		expect(ids()).toEqual(["a"])

		pick()
		expect(startUploads.mock.lastCall?.slice(0, 2)).toEqual([[picked], PARENT])
		expect(ids()).toEqual([])
	})
})

describe("retryFailedRuns", () => {
	it("retries the retryable failures of the named runs only, read when clicked", () => {
		const a = file("a")
		useTransfersStore.setState({
			transfers: [
				failedUpload("a", PARENT, a),
				failedUpload("other-run", PARENT, file("x"), { id: "run-b", parentUuid: PARENT }),
				failedUpload("removed", PARENT, file("y"))
			]
		})

		const start = vi.fn((_uploads: UploadTarget[], settle: RetrySettle) => {
			settle(true)

			return Promise.resolve()
		})
		const retry = retryFailedRuns(new Set([RUN.id]), start)

		useTransfersStore.getState().remove("removed")
		retry?.()

		expect(start).toHaveBeenCalledExactlyOnceWith([{ file: a, parentUuid: PARENT }], expect.any(Function))
		expect(ids()).toEqual(["other-run"])
	})

	it("offers the retry when only directories failed", () => {
		const x = failedDirectory("x")
		useTransfersStore.setState({ transfers: [failedDirectoryRow("d", [x])] })

		const start = vi.fn()
		const startDirectories = vi.fn((_directories: FailedDirectory[], settle: RetrySettle) => {
			settle(true)

			return Promise.resolve()
		})

		retryFailedRuns(new Set([RUN.id]), start, startDirectories)?.()

		expect(startDirectories).toHaveBeenCalledExactlyOnceWith([x], expect.any(Function))
		expect(start).not.toHaveBeenCalled()
		expect(ids()).toEqual([])
	})

	it("offers nothing when no failed row can be retried", () => {
		useTransfersStore.setState({ transfers: [failedUpload("gone", PARENT, undefined)] })

		expect(retryFailedRuns(new Set([RUN.id]), vi.fn())).toBeUndefined()
	})
})

describe("what a row offers", () => {
	it("Retry with a source, Upload again for a native upload without one, nothing for a directory run's row", () => {
		expect(canRetry(failedUpload("a", PARENT, file("a")))).toBe(true)
		expect(canUploadAgain({ ...failedUpload("a", PARENT, undefined), native: true })).toBe(true)
		expect(canUploadAgain({ ...failedUpload("run-a", PARENT, undefined), native: true })).toBe(false)
		expect(canRetry(makeTransfer({ status: "done", retry: { kind: "upload", file: file("a") } }))).toBe(false)
	})

	it("no Upload again for an upload the page made itself, a chat attachment or a video export", () => {
		expect(canUploadAgain(failedUpload("a", PARENT, undefined))).toBe(false)
		expect(canUploadAgain(failedExport("a"))).toBe(false)
		expect(canRetry(failedExport("a"))).toBe(true)
	})
})

describe("keeping the source on the failed row", () => {
	it("keeps it on an error, never on a cancel (its row goes) or on a row that did not fail", () => {
		const store = useTransfersStore.getState()
		const handle = file("a")
		store.addMany([makeTransfer({ id: "err" }), makeTransfer({ id: "cancel" }), makeTransfer({ id: "running" })])

		settleTransferFailure(store, "err", plainErrorDTO("nope"), { kind: "upload", file: handle })
		settleTransferFailure(store, "cancel", { ...plainErrorDTO("stop"), kind: "Cancelled" }, { kind: "upload", file: handle })
		store.setRetry("running", { kind: "upload", file: handle })

		const rows = useTransfersStore.getState().transfers

		expect(rows.find(row => row.id === "err")?.retry).toEqual({ kind: "upload", file: handle })
		expect(rows.find(row => row.id === "cancel")).toBeUndefined()
		expect(rows.find(row => row.id === "running")?.retry).toBeUndefined()
	})

	it("keeps a directory run's failed file on the row its failure adds", () => {
		const store = useTransfersStore.getState()
		const handle = file("a")
		store.startUploadBatch({ id: "dir-run", parentUuid: PARENT, directoryName: "dir" }, { files: 1, bytes: 1 })
		store.startRunFile({ id: "f", batchId: "dir-run", size: 1 })
		store.settleRunFile("f", "error", plainErrorDTO("nope"), { name: "dir/a", parentUuid: OTHER, file: handle })

		const row = useTransfersStore.getState().transfers.find(transfer => transfer.id === "f")

		expect(row).toMatchObject({ parentUuid: OTHER, retry: { kind: "upload", file: handle } })
	})
})

describe("the summary toast", () => {
	it("offers Retry failed alongside a failure only", () => {
		const retry = vi.fn()
		const keys = {
			complete: "transfers:transfersUploadSummaryComplete",
			withFailures: "transfers:transfersUploadSummaryCompleteWithFailures"
		} as const

		toastSummary(3, 2, keys, { retry })

		const options = toast.error.mock.lastCall?.[1]

		expect(toast.error.mock.lastCall?.[0]).toBe("3 files uploaded, 2 failed")
		expect(options?.action).toMatchObject({ label: "Retry failed" })

		toastSummary(3, 0, keys, { retry })

		expect(toast.success).toHaveBeenCalledExactlyOnceWith("3 files uploaded")
	})
})

describe("offline", () => {
	it("Retry refuses offline with the offline toast and starts nothing, keeping the row", () => {
		const row = failedUpload("a", PARENT, file("a"))
		const download = makeTransfer({ id: "dl", direction: "download", status: "error", retry: { kind: "download", items: [ITEM] } })
		useTransfersStore.setState({ transfers: [row, download] })
		onlineManager.setOnline(false)

		retryTransfers([row, download])

		expect(toast.error).toHaveBeenCalledExactlyOnceWith("Unavailable while offline")
		expect(startUploadsInto).not.toHaveBeenCalled()
		expect(startDownloads).not.toHaveBeenCalled()
		expect(ids()).toEqual(["a", "dl"])
	})

	it("Upload again refuses offline before opening any picker", () => {
		const row = failedUpload("gone", PARENT, undefined)
		nativeAvailable.mockReturnValue(true)
		useTransfersStore.setState({ transfers: [row] })
		onlineManager.setOnline(false)

		uploadAgain(row)

		expect(toast.error).toHaveBeenCalledExactlyOnceWith("Unavailable while offline")
		expect(inputClick).not.toHaveBeenCalled()
		expect(ids()).toEqual(["gone"])
	})

	it("the summary toast's Retry failed refuses offline", () => {
		useTransfersStore.setState({ transfers: [failedUpload("a", PARENT, file("a"))] })

		const start = vi.fn()
		const retry = retryFailedRuns(new Set([RUN.id]), start)

		onlineManager.setOnline(false)
		retry?.()

		expect(retry).toBeDefined()
		expect(toast.error).toHaveBeenCalledExactlyOnceWith("Unavailable while offline")
		expect(start).not.toHaveBeenCalled()
		expect(ids()).toEqual(["a"])
	})
})
