// @vitest-environment jsdom

// Every entry point that starts a transfer refuses offline at once, with one toast and nothing started; a file the
// preview already holds whole still saves, since that needs no network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, onlineManager } from "@tanstack/react-query"
import type { AnyFile, AnyLinkedDirWithContext, DirPublicLink, File as SdkFile, UuidStr } from "@filen/sdk-rs"
import "@/lib/i18n"

const mocks = vi.hoisted(() => ({
	sdkCall: vi.fn((..._args: unknown[]) => Promise.resolve()),
	toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn(), warning: vi.fn() }),
	getPreviewBytes: vi.fn<(scope: string | null, uuid: string) => Uint8Array | undefined>(),
	joinPreviewBytes: vi.fn<(scope: string | null, uuid: string) => Promise<Uint8Array | undefined>>(() => Promise.resolve(undefined)),
	saveDownload: vi.fn(),
	saveBlob: vi.fn(),
	pickFsaFile: vi.fn(),
	startZipDownload: vi.fn(() => Promise.resolve()),
	startNativeDownloads: vi.fn(() => Promise.resolve()),
	pickUpload: vi.fn(),
	toastTransferStarted: vi.fn(),
	downloadBlob: vi.fn<(name: string, blob: Blob) => void>(),
	docxConvert: { convert: vi.fn() }
}))

// Any SDK call at all is one spy: a refused action makes none.
vi.mock("@/lib/sdk/client", () => ({
	sdkApi: new Proxy(
		{},
		{
			get:
				(_target, key) =>
				(...args: unknown[]) =>
					mocks.sdkCall(key, ...args)
		}
	)
}))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/features/transfers/lib/transferStartToast", () => ({ toastTransferStarted: mocks.toastTransferStarted }))
vi.mock("@/features/preview/lib/previewCache", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/preview/lib/previewCache")>()),
	getPreviewBytes: mocks.getPreviewBytes,
	joinPreviewBytes: mocks.joinPreviewBytes
}))
vi.mock("@/features/drive/lib/saveDownload", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/saveDownload")>()),
	saveDownload: mocks.saveDownload,
	saveBlob: mocks.saveBlob,
	pickFsaFile: mocks.pickFsaFile,
	isFsaAvailable: () => true
}))
vi.mock("@/features/drive/lib/downloadZip", () => ({ startZipDownload: mocks.startZipDownload }))
vi.mock("@/features/transfers/lib/nativeHost", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/transfers/lib/nativeHost")>()),
	nativeTransfersAvailable: () => false,
	startNativeDownloads: mocks.startNativeDownloads
}))
vi.mock("@/lib/downloadBlob", () => ({ downloadBlob: mocks.downloadBlob }))
// The document worker, as downloadAs.test.ts fakes it: a conversion answers at once.
vi.mock("@/features/preview/lib/docxEngine", () => ({
	docxProtection: { open: vi.fn() },
	docxLegacy: { open: vi.fn() },
	docxRtf: { open: vi.fn() },
	docxConvert: mocks.docxConvert,
	DOCX_FONT_URLS: {}
}))
vi.mock("@/lib/desktop", () => ({ desktopBridge: () => ({ transfers: { pickUpload: mocks.pickUpload } }) }))

import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { startDownloads } from "@/features/drive/lib/download"
import { startDownloadAs } from "@/features/drive/lib/downloadAs"
import { startUploads } from "@/features/drive/lib/upload"
import { startDirectoryUpload } from "@/features/drive/lib/uploadDirectory"
import { pickNativeUpload, startNativeDrop, startNativeUploads } from "@/features/transfers/lib/nativeTransfers"
import { startAnonDirZipDownload, startAnonFileDownload, startAnonItemsZipDownload } from "@/features/publicLinks/lib/download"
import { useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import { runEntryDownload } from "@/features/archive/lib/entryDownload"

const OFFLINE = "Unavailable while offline"

function file(name: string, uuid: UuidStr): DriveItem {
	return narrowItem({
		uuid,
		stableUUID: undefined,
		parent: "22222222-2222-2222-2222-222222222222" as UuidStr,
		size: 4n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name, mime: "text/plain", modified: 0n, size: 4n, key: "key", version: 2 } }
	} satisfies SdkFile)
}

const A = file("a.docx", "11111111-1111-1111-1111-111111111111")
const B = file("b.docx", "33333333-3333-3333-3333-333333333333")
// A zip's header: a .docx as far as the export's content check goes.
const HELD = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0])

function expectRefused(): void {
	expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(OFFLINE)
	expect(mocks.sdkCall).not.toHaveBeenCalled()
	expect(useTransfersStore.getState().transfers).toEqual([])
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.getPreviewBytes.mockReturnValue(undefined)
	mocks.saveDownload.mockImplementation((name: string) => Promise.resolve({ kind: "sw", name }))
	useTransfersStore.setState({ transfers: [] })
	onlineManager.setOnline(false)
})

afterEach(() => {
	onlineManager.setOnline(true)
})

describe("downloads offline", () => {
	it("startDownloads refuses offline and starts nothing", async () => {
		await startDownloads([A])
		await startDownloads([A, B])

		expect(mocks.toast.error.mock.calls).toEqual([[OFFLINE], [OFFLINE]])
		expect(mocks.saveDownload).not.toHaveBeenCalled()
		expect(mocks.startZipDownload).not.toHaveBeenCalled()
		expect(mocks.startNativeDownloads).not.toHaveBeenCalled()
		expect(useTransfersStore.getState().transfers).toEqual([])
	})

	it("a lone file the preview holds whole still saves offline", async () => {
		mocks.getPreviewBytes.mockReturnValue(HELD)

		await startDownloads([A])

		expect(mocks.toast.error).not.toHaveBeenCalled()
		expect(mocks.saveBlob).toHaveBeenCalledOnce()
		expect(useTransfersStore.getState().transfers).toMatchObject([{ direction: "download", name: "a.docx", status: "done" }])
		expect(mocks.sdkCall).not.toHaveBeenCalled()
	})

	it("startDownloadAs refuses offline unless every item's bytes are held", async () => {
		const context = { accessMode: "authed", cacheScope: "authed" } as const

		mocks.getPreviewBytes.mockImplementation((_scope, uuid) => (uuid === A.data.uuid ? HELD : undefined))
		await startDownloadAs([A, B], "pdf", context)

		expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(OFFLINE)
		expect(mocks.toast.loading).not.toHaveBeenCalled()
		expect(mocks.joinPreviewBytes).not.toHaveBeenCalled()

		vi.clearAllMocks()
		mocks.getPreviewBytes.mockReturnValue(HELD)
		mocks.joinPreviewBytes.mockImplementation(() => Promise.resolve(HELD))
		mocks.docxConvert.convert.mockResolvedValue({ kind: "converted", bytes: new TextEncoder().encode("odt"), lossy: [] })
		await startDownloadAs([A], "odt", context)

		expect(mocks.toast.error).not.toHaveBeenCalled()
		expect(mocks.downloadBlob).toHaveBeenCalledExactlyOnceWith("a.odt", expect.any(Blob))
		expect(mocks.sdkCall).not.toHaveBeenCalled()
	})

	it("startDownloadAs lets an editor's open session export offline, reading nothing", async () => {
		const live = vi.fn((_format: "xlsx" | "ods", _signal: AbortSignal) =>
			Promise.resolve({ ok: true as const, bytes: new TextEncoder().encode("ods"), lossy: [] })
		)

		await startDownloadAs([file("book.xlsx", "44444444-4444-4444-4444-444444444444")], "ods", {
			accessMode: "authed",
			cacheScope: "authed",
			live
		})

		expect(mocks.toast.error).not.toHaveBeenCalled()
		expect(live).toHaveBeenCalledWith("ods", expect.any(AbortSignal))
		expect(mocks.downloadBlob).toHaveBeenCalledExactlyOnceWith("book.ods", expect.any(Blob))
		expect(mocks.joinPreviewBytes).not.toHaveBeenCalled()
		expect(mocks.sdkCall).not.toHaveBeenCalled()
	})

	it("an open document with no edit whose bytes are not held gets the offline toast, reading nothing", async () => {
		const liveFile = vi.fn((_target: "docx" | "odt", _signal: AbortSignal) => Promise.resolve({ kind: "saved" as const }))

		await startDownloadAs([A], "odt", { accessMode: "authed", cacheScope: "authed", liveFile })

		expect(liveFile).toHaveBeenCalledWith("odt", expect.any(AbortSignal))
		expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(OFFLINE)
		expect(mocks.joinPreviewBytes).not.toHaveBeenCalled()
		expect(mocks.downloadBlob).not.toHaveBeenCalled()
		expect(mocks.sdkCall).not.toHaveBeenCalled()
	})

	it("an open document with no edit whose bytes are held still exports offline", async () => {
		const liveFile = vi.fn((_target: "docx" | "odt", _signal: AbortSignal) => Promise.resolve({ kind: "saved" as const }))

		mocks.getPreviewBytes.mockReturnValue(HELD)
		mocks.joinPreviewBytes.mockImplementation(() => Promise.resolve(HELD))
		mocks.docxConvert.convert.mockResolvedValue({ kind: "converted", bytes: new TextEncoder().encode("odt"), lossy: [] })
		await startDownloadAs([A], "odt", { accessMode: "authed", cacheScope: "authed", liveFile })

		expect(mocks.toast.error).not.toHaveBeenCalled()
		expect(mocks.downloadBlob).toHaveBeenCalledExactlyOnceWith("a.odt", expect.any(Blob))
		expect(mocks.sdkCall).not.toHaveBeenCalled()
	})

	it("an archive entry's download refuses offline before its picker, adding no row", async () => {
		const store = { add: vi.fn(), setProgress: vi.fn(), setWaitingForSlot: vi.fn(), settle: vi.fn(), remove: vi.fn() }
		const download = vi.fn()
		const request = {} as Parameters<typeof runEntryDownload>[1]["request"]

		await expect(runEntryDownload({ download, store }, { request, password: undefined })).resolves.toEqual({ status: "success" })

		expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(OFFLINE)
		expect(store.add).not.toHaveBeenCalled()
		expect(download).not.toHaveBeenCalled()
		expect(mocks.sdkCall).not.toHaveBeenCalled()
	})
})

describe("uploads and public-link downloads offline", () => {
	it("startUploads, startDirectoryUpload, pickNativeUpload and the public-link downloads refuse offline", async () => {
		const picked = new File(["x"], "a.txt")

		await startUploads([picked], null)
		expectRefused()

		vi.clearAllMocks()
		await startDirectoryUpload({ kind: "files", files: [picked] }, null)
		expectRefused()
		expect(mocks.toast.loading).not.toHaveBeenCalled()

		vi.clearAllMocks()
		await startNativeUploads([picked], null)
		expectRefused()

		vi.clearAllMocks()
		await startNativeDrop([picked], [], null)
		expectRefused()

		vi.clearAllMocks()
		expect(await pickNativeUpload("file", null)).toBe(false)
		expectRefused()
		expect(mocks.pickUpload).not.toHaveBeenCalled()

		const anonFile = {} as AnyFile
		const outcomes = []

		vi.clearAllMocks()
		outcomes.push(await startAnonFileDownload({ file: anonFile, name: "a.txt", size: 4n, linkScope: "link", onProgress: vi.fn() }))
		outcomes.push(await startAnonDirZipDownload({ dir: {} as AnyLinkedDirWithContext, name: "Photos", onProgress: vi.fn() }))
		outcomes.push(await startAnonItemsZipDownload({ items: [], link: {} as DirPublicLink, name: "Photos", onProgress: vi.fn() }))

		expect(outcomes).toEqual([{ status: "cancelled" }, { status: "cancelled" }, { status: "cancelled" }])
		expect(mocks.toast.error.mock.calls).toEqual([[OFFLINE], [OFFLINE], [OFFLINE]])
		expect(mocks.pickFsaFile).not.toHaveBeenCalled()
		expect(mocks.sdkCall).not.toHaveBeenCalled()
	})
})
