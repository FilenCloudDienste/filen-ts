// @vitest-environment jsdom
// A retried row leaves the list only once its new run was accepted: through the real runners, with the worker, the
// conflict prompt and the save dialog faked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { onlineManager } from "@tanstack/react-query"
import type { UploadName } from "@filen/shared"
import type { Dir, File as SdkFile, NormalDirsAndFiles, UserInfo, UuidStr } from "@filen/sdk-rs"
import type { ConflictAnswer, NameConflict } from "@/features/drive/lib/nameConflicts"

const {
	uploadFile,
	listDirectory,
	createDirectory,
	getUserInfo,
	uploadNames,
	downloadFileToWriter,
	ask,
	native,
	bridgeDownload,
	convertsHeic,
	transform,
	started,
	toast
} = vi.hoisted(() => ({
	uploadFile: vi.fn<(parentUuid: string | null, transferId: string, file: File, runId?: string) => Promise<SdkFile>>(),
	listDirectory: vi.fn<(target: unknown) => Promise<NormalDirsAndFiles>>(),
	createDirectory: vi.fn<(parentUuid: string | null, name: string) => Promise<Dir>>(),
	getUserInfo: vi.fn<() => Promise<UserInfo>>(),
	uploadNames: vi.fn<(names: string[]) => Promise<UploadName[]>>(),
	downloadFileToWriter: vi.fn(() => new Promise<void>(() => undefined)),
	ask: vi.fn<(args: { conflicts: readonly NameConflict[] }) => Promise<ConflictAnswer | null>>(),
	native: vi.fn(() => false),
	bridgeDownload: vi.fn<() => Promise<unknown>>(),
	convertsHeic: vi.fn(() => false),
	transform: vi.fn(() => Promise.resolve(new Blob(["converted"]))),
	started: vi.fn(),
	toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() }
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		uploadFile,
		listDirectory,
		createDirectory,
		getUserInfo,
		uploadNames,
		downloadFileToWriter,
		cancelTransfer: vi.fn(),
		setProgressSink: vi.fn(),
		openTransferRun: vi.fn(),
		releaseJob: vi.fn()
	}
}))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("sonner", () => ({ toast }))
vi.mock("@/features/transfers/lib/transferStartToast", () => ({ toastTransferStarted: started }))
vi.mock("@/features/drive/lib/nameConflictAsk", () => ({ askNameConflicts: ask }))
vi.mock("@/features/drive/lib/heicUpload", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/heicUpload")>()),
	defaultHeicUploadDeps: { convert: { transform }, readPreference: () => Promise.resolve(convertsHeic()) },
	heicUploadConversionEnabled: () => Promise.resolve(convertsHeic())
}))
vi.mock("@/lib/desktop", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/desktop")>()),
	desktopBridge: () => ({
		session: { markVerified: () => undefined },
		transfers: { onEvents: () => () => undefined, download: bridgeDownload }
	})
}))
vi.mock("@/features/transfers/lib/nativeHost", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/transfers/lib/nativeHost")>()),
	nativeTransfersAvailable: native
}))

import "@/lib/i18n"
import { narrowItem } from "@/features/drive/lib/item"
import { startUploads } from "@/features/drive/lib/upload"
import { startDirectoryUpload } from "@/features/drive/lib/uploadDirectory"
import { discardUploadClaims } from "@/features/drive/lib/uploadClaims"
import { discardListingPatches } from "@/features/drive/queries/drive"
import { startableRows } from "@/features/transfers/lib/retry"
import { retryTransfers } from "@/features/transfers/lib/retryActions"
import { useTransfersStore, type Transfer } from "@/features/transfers/store/useTransfersStore"
import { useReminderStore } from "@/features/shell/store/useReminderStore"
import { plainErrorDTO } from "@/lib/sdk/errors"
import { queryClient } from "@/queries/client"
import { ACCOUNT_QUERY_KEY } from "@/queries/account"
import { makeTransfer } from "@/tests/fixtures/transfers"
import { fakeUploadNames } from "@/tests/support/uploadNames"
import { testUserInfo } from "@/tests/support/userInfo"
import { testUuid } from "@/tests/support/uuid"

let dirCounter = 0
let PARENT: UuidStr

function sdkFile(name: string): SdkFile {
	return {
		uuid: testUuid(`file-${name}-${PARENT}`),
		stableUUID: undefined,
		parent: PARENT,
		size: 4n,
		favorited: false,
		region: "",
		bucket: "",
		timestamp: 1n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name, mime: "text/plain", modified: 1n, size: 4n, key: "k", version: 2 } }
	}
}

function failedUpload(name: string, parentUuid = PARENT): Transfer {
	return makeTransfer({
		id: name,
		name,
		status: "error",
		parentUuid,
		error: plainErrorDTO("nope"),
		retry: { kind: "upload", file: new File(["1234"], name) }
	})
}

function failedDownload(items = [narrowItem(sdkFile("a.txt"))]): Transfer {
	return makeTransfer({
		id: "dl",
		direction: "download",
		status: "error",
		error: plainErrorDTO("nope"),
		retry: { kind: "download", items }
	})
}

function rows(): Transfer[] {
	return useTransfersStore.getState().transfers
}

function failedIds(): string[] {
	return rows()
		.filter(row => row.status === "error")
		.map(row => row.id)
}

function setStorage(free: bigint): void {
	const account = testUserInfo({ storageUsed: 0n, maxStorage: free })

	queryClient.setQueryData(ACCOUNT_QUERY_KEY, account)
	getUserInfo.mockResolvedValue(account)
}

async function released(kept: readonly Transfer[]): Promise<void> {
	await vi.waitFor(() => {
		expect(startableRows(kept)).toHaveLength(kept.length)
	})
}

beforeEach(() => {
	vi.clearAllMocks()
	PARENT = testUuid(`retry-refused${String(++dirCounter)}`)
	queryClient.clear()
	discardListingPatches()
	discardUploadClaims()
	onlineManager.setOnline(true)
	native.mockReturnValue(false)
	convertsHeic.mockReturnValue(false)
	useTransfersStore.setState({ transfers: [], uploadBatches: {} })
	useReminderStore.getState().closeStorageFull()
	setStorage(1n << 40n)
	listDirectory.mockResolvedValue({ dirs: [], files: [] })
	uploadNames.mockImplementation(fakeUploadNames)
	uploadFile.mockImplementation((_parent, _id, file) => Promise.resolve(sdkFile(file.name)))
})

afterEach(() => {
	Reflect.deleteProperty(window, "showSaveFilePicker")
})

describe("a retried upload", () => {
	it("keeps its rows and their files when they still do not fit, reading the account once", async () => {
		const failed = [failedUpload("a.txt"), failedUpload("b.txt")]

		useTransfersStore.setState({ transfers: failed })
		setStorage(5n)
		retryTransfers(failed)
		await vi.waitFor(() => {
			expect(useReminderStore.getState().storageFullRequested).toBe(true)
		})
		await released(failed)

		expect(rows()).toEqual(failed)
		expect(getUserInfo).toHaveBeenCalledOnce()
		expect(uploadFile).not.toHaveBeenCalled()
	})

	it("swaps the old rows for the new ones in one tick", async () => {
		const failed = [failedUpload("a.txt"), failedUpload("b.txt")]
		const counts: number[] = []

		useTransfersStore.setState({ transfers: failed })

		const unsubscribe = useTransfersStore.subscribe(() => {
			queueMicrotask(() => {
				counts.push(rows().length)
			})
		})

		uploadFile.mockReturnValue(new Promise(() => undefined))
		retryTransfers(failed)
		await vi.waitFor(() => {
			expect(uploadFile).toHaveBeenCalledTimes(2)
		})
		unsubscribe()

		expect(new Set(counts)).toEqual(new Set([2]))
		expect(rows().map(row => row.status)).toEqual(["uploading", "uploading"])
	})

	it("drops the clean rows and keeps those whose conflict prompt is dismissed", async () => {
		const failed = [failedUpload("a.txt"), failedUpload("b.txt")]
		const answer = Promise.withResolvers<ConflictAnswer | null>()

		listDirectory.mockResolvedValue({ dirs: [], files: [sdkFile("a.txt")] })
		ask.mockReturnValue(answer.promise)
		useTransfersStore.setState({ transfers: failed })
		retryTransfers(failed)
		await vi.waitFor(() => {
			expect(rows().find(row => row.name === "b.txt")?.status).toBe("done")
		})

		expect(failedIds()).toEqual(["a.txt"])
		// The prompt still stands for it.
		expect(startableRows(rows())).toEqual([])

		answer.resolve(null)
		await released(failed)

		expect(failedIds()).toEqual(["a.txt"])
	})

	it("drops the row of a file its user skipped, and of junk nothing uploads", async () => {
		const failed = [failedUpload("Icon\r"), failedUpload("a.txt"), failedUpload("b.txt")]

		listDirectory.mockResolvedValue({ dirs: [], files: [sdkFile("a.txt"), sdkFile("b.txt")] })
		ask.mockResolvedValue({ choices: ["skip", "keepBoth"], nested: "replace" })
		useTransfersStore.setState({ transfers: failed })
		retryTransfers(failed)
		await vi.waitFor(() => {
			expect(rows().map(row => [row.name, row.status])).toEqual([["b (1).txt", "done"]])
		})
	})

	it("keeps only the conflicting rows when the clean ones used up the storage", async () => {
		const failed = [failedUpload("a.txt"), failedUpload("b.txt")]

		listDirectory.mockResolvedValue({ dirs: [], files: [sdkFile("a.txt")] })
		ask.mockImplementation(async () => {
			await vi.waitFor(() => {
				expect(uploadFile).toHaveBeenCalledOnce()
			})
			setStorage(1n)

			return { choices: ["replace"], nested: "replace" }
		})
		useTransfersStore.setState({ transfers: failed })
		retryTransfers(failed)
		await vi.waitFor(() => {
			expect(useReminderStore.getState().storageFullRequested).toBe(true)
		})
		await released(failed)

		expect(failedIds()).toEqual(["a.txt"])
		expect(uploadFile).toHaveBeenCalledOnce()
	})

	it("offers its failures again after a refused Retry failed", async () => {
		uploadFile.mockRejectedValue(new Error("nope"))
		await startUploads([new File(["1234"], "a.txt")], PARENT)

		const kept = rows()

		setStorage(1n)
		retryTransfers(kept)
		await released(kept)

		expect(rows()).toEqual(kept)

		setStorage(1n << 40n)
		uploadFile.mockImplementation((_parent, _id, file) => Promise.resolve(sdkFile(file.name)))
		retryTransfers(kept)
		await vi.waitFor(() => {
			expect(rows().map(row => row.status)).toEqual(["done"])
		})
	})
})

describe("failures of many directories retried together", () => {
	function failedInOwnDirectories(count: number): Transfer[] {
		return Array.from({ length: count }, (_, index) => failedUpload(`f${String(index)}.txt`, testUuid(`own${String(index)}-${PARENT}`)))
	}

	it("are one run: one account read, one toast at its start and one at its end", async () => {
		const failed = failedInOwnDirectories(300)

		useTransfersStore.setState({ transfers: failed })
		uploadFile.mockImplementation((_parent, _id, file) =>
			file.name === "f7.txt" ? Promise.reject(new Error("nope")) : Promise.resolve(sdkFile(file.name))
		)
		retryTransfers(failed)
		await vi.waitFor(() => {
			expect(toast.error).toHaveBeenCalled()
		})

		expect(getUserInfo.mock.calls.length).toBeLessThanOrEqual(1)
		expect(started).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ count: 300 }))
		expect(toast.error).toHaveBeenCalledExactlyOnceWith("299 files uploaded, 1 failed", expect.anything())
		expect(toast.success).not.toHaveBeenCalled()
		expect(uploadNames).toHaveBeenCalledOnce()
		expect(new Map(uploadFile.mock.calls.map(([parentUuid, , file]) => [file.name, parentUuid]))).toEqual(
			new Map(failed.map(row => [row.name, row.parentUuid]))
		)
		expect(rows().filter(row => row.status === "error")).toMatchObject([{ name: "f7.txt", parentUuid: failed[7]?.parentUuid }])
		expect(useTransfersStore.getState().uploadBatches).toEqual({})
	})

	it("are all kept when they do not fit together, with one account read", async () => {
		const failed = failedInOwnDirectories(300)

		useTransfersStore.setState({ transfers: failed })
		// Room for any one of them, not for all.
		setStorage(100n)
		retryTransfers(failed)
		await vi.waitFor(() => {
			expect(useReminderStore.getState().storageFullRequested).toBe(true)
		})
		await released(failed)

		expect(getUserInfo).toHaveBeenCalledOnce()
		expect(rows()).toEqual(failed)
		expect(uploadFile).not.toHaveBeenCalled()
		expect(started).not.toHaveBeenCalled()
	})

	it("start those whose conflicts were answered as one run too", async () => {
		const failed = failedInOwnDirectories(3)

		useTransfersStore.setState({ transfers: failed })
		listDirectory.mockResolvedValue({ dirs: [], files: [sdkFile("f0.txt"), sdkFile("f1.txt"), sdkFile("f2.txt")] })
		ask.mockResolvedValueOnce({ choices: ["replace"], nested: "replace" })
		ask.mockResolvedValueOnce(null)
		ask.mockResolvedValueOnce({ choices: ["keepBoth"], nested: "replace" })
		retryTransfers(failed)
		await vi.waitFor(() => {
			expect(toast.success).toHaveBeenCalled()
		})

		expect(started).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ count: 2 }))
		expect(toast.success).toHaveBeenCalledExactlyOnceWith("2 files uploaded")
		expect(uploadFile.mock.calls.map(([parentUuid, , file]) => [parentUuid, file.name])).toEqual([
			[failed[0]?.parentUuid, "f0.txt"],
			[failed[2]?.parentUuid, "f2 (1).txt"]
		])
		expect(failedIds()).toEqual(["f1.txt"])
	})
})

describe("a failed upload of a converted HEIC", () => {
	function keptFile(): File | undefined {
		const retry = rows()[0]?.retry

		return retry?.kind === "upload" ? retry.file : undefined
	}

	beforeEach(() => {
		convertsHeic.mockReturnValue(true)
		uploadFile.mockRejectedValue(new Error("nope"))
	})

	it("keeps the picked file, not the converted one, and converts it again", async () => {
		const picked = new File(["1234"], "a.HEIC")

		await startUploads([picked], PARENT)

		expect(rows()).toMatchObject([{ name: "a.jpg", status: "error" }])
		expect(keptFile()).toBe(picked)

		uploadFile.mockImplementation((_parent, _id, file) => Promise.resolve(sdkFile(file.name)))
		retryTransfers(rows())
		await vi.waitFor(() => {
			expect(rows()).toMatchObject([{ name: "a.jpg", status: "done" }])
		})
		expect(transform).toHaveBeenCalledTimes(2)
	})

	it("uploads under the name its conflict gave it without asking again", async () => {
		listDirectory.mockResolvedValue({ dirs: [], files: [sdkFile("a.jpg")] })
		ask.mockResolvedValue({ choices: ["keepBoth"], nested: "replace" })
		await startUploads([new File(["1234"], "a.HEIC", { lastModified: 7 })], PARENT)

		expect(rows()).toMatchObject([{ name: "a (1).jpg", status: "error" }])
		expect(keptFile()).toMatchObject({ name: "a (1).HEIC", size: 4, lastModified: 7 })

		uploadFile.mockImplementation((_parent, _id, file) => Promise.resolve(sdkFile(file.name)))
		retryTransfers(rows())
		await vi.waitFor(() => {
			expect(rows()).toMatchObject([{ name: "a (1).jpg", status: "done" }])
		})
		expect(ask).toHaveBeenCalledOnce()
	})

	it("keeps it for a file of a directory too", async () => {
		const picked = Object.defineProperty(new File(["1234"], "a.HEIC"), "webkitRelativePath", { value: "dir/a.HEIC" })

		createDirectory.mockResolvedValue({
			uuid: testUuid(`dir-${PARENT}`),
			parent: PARENT,
			color: "default",
			timestamp: 1n,
			favorited: false,
			meta: { type: "decoded", data: { name: "dir" } }
		})
		await startDirectoryUpload({ kind: "files", files: [picked] }, PARENT)

		const row = rows().find(entry => entry.status === "error")

		expect(row).toMatchObject({ retry: { kind: "upload" } })
		expect(row?.retry?.kind === "upload" ? row.retry.file : undefined).toBe(picked)
	})
})

describe("a retried download", () => {
	function setPicker(picker: () => Promise<unknown>): void {
		Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: picker })
	}

	it.each([
		["dismissed", new DOMException("closed", "AbortError")],
		["failing", new Error("no access")]
	])("keeps its row after a %s save dialog, opened within the click", async (_name, error) => {
		for (const row of [failedDownload(), failedDownload([narrowItem(sdkFile("a.txt")), narrowItem(sdkFile("b.txt"))])]) {
			const picker = vi.fn(() => Promise.reject(error))

			setPicker(picker)
			useTransfersStore.setState({ transfers: [row] })
			retryTransfers([row])
			retryTransfers([row])

			expect(picker).toHaveBeenCalledOnce()

			await released([row])

			expect(rows()).toEqual([row])
		}
	})

	it("replaces its row once a place was picked", async () => {
		const row = failedDownload()

		setPicker(() => Promise.resolve({ createWritable: () => Promise.resolve(new WritableStream()) }))
		useTransfersStore.setState({ transfers: [row] })
		retryTransfers([row])
		await vi.waitFor(() => {
			expect(rows()).toMatchObject([{ name: "a.txt", status: "downloading" }])
		})
	})

	it("on desktop leaves only once the host took it", async () => {
		const row = failedDownload()

		native.mockReturnValue(true)
		useTransfersStore.setState({ transfers: [row] })

		for (const answer of [
			{ ok: true, value: { status: "canceled" } },
			{ ok: false, error: { code: "hostUnavailable" } }
		]) {
			bridgeDownload.mockResolvedValueOnce(answer)
			retryTransfers([row])
			await released([row])

			expect(rows()).toEqual([row])
		}

		bridgeDownload.mockResolvedValueOnce({ ok: true, value: { status: "started", ids: ["n1"] } })
		retryTransfers([row])
		await vi.waitFor(() => {
			expect(rows()).toEqual([])
		})
		expect(bridgeDownload).toHaveBeenCalledTimes(3)
	})
})
